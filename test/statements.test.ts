import { strict as assert } from 'assert';
import { SqlDialect } from '../src/sql/identifier';
import {
  classifyStatement,
  lineAt,
  splitStatements,
  splitStatementsAsync,
  statementAt,
  toExplain,
} from '../src/sql/statements';

const split = (sql: string, dialect: SqlDialect = 'mysql') =>
  splitStatements(sql, dialect).map((statement) => statement.sql);

describe('splitStatements', () => {
  it('splits multiple statements and trims them', () => {
    assert.deepEqual(split('SELECT 1;  SELECT 2 ;'), ['SELECT 1', 'SELECT 2']);
    assert.deepEqual(split('SELECT 1'), ['SELECT 1']);
    assert.deepEqual(split(';;\n;'), []);
  });

  it('ignores semicolons inside strings, identifiers, and comments', () => {
    assert.deepEqual(split("SELECT ';' AS a; SELECT 2"), ["SELECT ';' AS a", 'SELECT 2']);
    assert.deepEqual(split("SELECT 'a''; b' AS x; SELECT 2"), ["SELECT 'a''; b' AS x", 'SELECT 2']);
    assert.deepEqual(split('SELECT "a;b" FROM t; SELECT 2'), ['SELECT "a;b" FROM t', 'SELECT 2']);
    assert.deepEqual(split('SELECT 1 /* ; ; */; SELECT 2'), ['SELECT 1 /* ; ; */', 'SELECT 2']);
    assert.deepEqual(split('SELECT 1 -- a;b\n; SELECT 2'), ['SELECT 1 -- a;b', 'SELECT 2']);
  });

  it('follows each dialect on `--` and backslashes', () => {
    assert.deepEqual(split('SELECT 1--1; SELECT 2'), ['SELECT 1--1', 'SELECT 2']);
    assert.deepEqual(split('SELECT 1--1; SELECT 2', 'sqlite'), ['SELECT 1--1; SELECT 2']);
    assert.deepEqual(split("SELECT '\\''; SELECT 2"), ["SELECT '\\''", 'SELECT 2']);
    assert.deepEqual(split("SELECT '\\'; SELECT 2", 'sqlite'), ["SELECT '\\'", 'SELECT 2']);
  });

  it('drops leading comments and comment-only chunks, keeping offsets', () => {
    const script = '-- users\nSELECT 1;\n/* done */;\n-- end';
    const statements = splitStatements(script, 'mysql');
    assert.deepEqual(statements.map((statement) => statement.sql), ['SELECT 1']);
    assert.equal(script.slice(statements[0].start, statements[0].end), 'SELECT 1');
    assert.equal(lineAt(script, statements[0].start), 2);
  });

  it('keeps trigger and procedure bodies together', () => {
    const trigger = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
      INSERT INTO log VALUES (CASE WHEN NEW.x THEN 1 ELSE 2 END);
      UPDATE a SET n = n + 1;
    END`;
    assert.deepEqual(split(`${trigger}; SELECT 1`, 'sqlite'), [trigger, 'SELECT 1']);

    const procedure = `CREATE DEFINER=\`root\`@\`%\` PROCEDURE p()
    BEGIN
      IF 1 THEN SELECT 1; END IF;
      w: WHILE 0 DO SELECT 2; END WHILE;
      CASE 1 WHEN 1 THEN SELECT 3; END CASE;
      BEGIN SELECT 4; END;
    END`;
    assert.deepEqual(split(`${procedure}; SELECT 1`), [procedure, 'SELECT 1']);
  });

  it('does not mistake a table called "trigger" columns for a body', () => {
    assert.deepEqual(split('CREATE TABLE a (`begin` int); SELECT 1'), ['CREATE TABLE a (`begin` int)', 'SELECT 1']);
    assert.deepEqual(split('BEGIN; SELECT 1; END;', 'sqlite'), ['BEGIN', 'SELECT 1', 'END']);
  });

  it('honours DELIMITER', () => {
    assert.deepEqual(split('DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;\nSELECT 2;'), [
      'CREATE PROCEDURE p() BEGIN SELECT 1; END',
      'SELECT 2',
    ]);
    assert.deepEqual(split('delimiter //\nSELECT 1//\nSELECT 2//'), ['SELECT 1', 'SELECT 2']);
  });

  it('ends a statement at its delimiter only, whatever blocks it seems to open', () => {
    const procedure = 'CREATE PROCEDURE p() BEGIN SELECT begin, `end` FROM shifts; END';
    assert.deepEqual(split(`DELIMITER ;;\n${procedure};;\nDELIMITER ;\nSELECT 1; SELECT 2;`), [
      procedure,
      'SELECT 1',
      'SELECT 2',
    ]);
  });

  it('reads DELIMITER lines the way the mysql client does', () => {
    assert.deepEqual(split(`DELIMITER "//"\nSELECT 1; SELECT 2//\nDELIMITER ;\nSELECT 3;`), [
      'SELECT 1; SELECT 2',
      'SELECT 3',
    ]);
    assert.deepEqual(split('DELIMITER $$ -- for the routines\r\nSELECT 1$$\r\nSELECT 2$$'), ['SELECT 1', 'SELECT 2']);
    assert.deepEqual(split('DELIMITER go\nSELECT id FROM tango SELECT 5go'), ['SELECT id FROM tan', 'SELECT 5']);
    assert.deepEqual(split('DELIMITER go;\nSELECT 5go;SELECT 6go;'), ['SELECT 5', 'SELECT 6']);
  });

  it('ends a statement at \\G, and USE at the end of its line', () => {
    assert.deepEqual(split('SELECT 1\\G\nSELECT 2\\g SELECT 3'), ['SELECT 1', 'SELECT 2', 'SELECT 3']);
    assert.deepEqual(split('USE shop\nSELECT 1; use shop -- main\nSELECT 2; USE\nshop; SELECT 3'), [
      'USE shop',
      'SELECT 1',
      'use shop -- main',
      'SELECT 2',
      'USE\nshop',
      'SELECT 3',
    ]);
  });

  it('leaves a body in another language alone', () => {
    const body = "CREATE FUNCTION f() RETURNS INT LANGUAGE JAVASCRIPT AS $js$ const a = 'it'; return `;`; $js$";
    assert.deepEqual(split(`${body}; SELECT 1`), [body, 'SELECT 1']);
  });

  describe('bodies without a DELIMITER', () => {
    const keeps = (sql: string, dialect: SqlDialect = 'mysql') =>
      assert.deepEqual(split(`${sql}; SELECT 1;`, dialect), [sql, 'SELECT 1']);
    const routine = (body: string) => keeps(`CREATE PROCEDURE p() BEGIN ${body} END`);

    it('takes begin and end for columns where they are', () => {
      routine('SELECT begin FROM shifts; SELECT end, `begin`, s.end FROM shifts s;');
      routine('SET @end = 1; UPDATE shifts SET end = begin WHERE end > 1;');
      routine('SELECT CASE end WHEN begin THEN end ELSE end END AS end FROM shifts;');
      keeps('CREATE TRIGGER t BEFORE INSERT ON shifts FOR EACH ROW BEGIN SET NEW.end = NEW.begin; END');
      keeps('CREATE TRIGGER begin AFTER DELETE ON shifts FOR EACH ROW BEGIN DELETE FROM a WHERE a = OLD.end; END');
      keeps('CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO log VALUES (NEW.end); SELECT NEW.begin; END', 'sqlite');
      keeps('CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN SELECT "end", [begin], CASE WHEN 1 THEN 2 END; END', 'sqlite');
    });

    it('follows every kind of block', () => {
      routine('IF a THEN SELECT 1; ELSEIF CASE a WHEN 1 THEN 0 END THEN SELECT 2; ELSE BEGIN END; END IF;');
      routine('CASE a WHEN 1 THEN BEGIN END; ELSE SELECT IF(a, 1, 2); END CASE;');
      routine('l: LOOP REPEAT SET a = REPEAT("x", 2); UNTIL a END REPEAT; LEAVE l; END LOOP l;');
      routine('w: WHILE NOT a DO DO SLEEP(0); BEGIN SELECT 1; END; END WHILE w;');
      routine('WHILE do < 3 DO BEGIN SELECT 1; END; SELECT do; END WHILE;');
      routine('WHILE 3 > (SELECT do FROM a) DO IF a THEN SELECT 1; END IF; SELECT 2; END WHILE;');
      routine("DECLARE EXIT HANDLER FOR SQLSTATE '23000', NOT FOUND BEGIN SELECT 1; END; SELECT 2;");
      routine('DROP TABLE IF EXISTS a; DECLARE CONTINUE HANDLER FOR 1051 IF a THEN SELECT 1; END IF;');
      keeps("CREATE EVENT do ON SCHEDULE EVERY 1 DAY DO main: BEGIN SELECT 1; SELECT 2; END main");
      keeps('ALTER EVENT e DO BEGIN SELECT 1; SELECT 2; END');
      keeps('CREATE DEFINER = event@localhost FUNCTION f(end INT) RETURNS INT BEGIN SET @a = end; RETURN end; END');
    });

    it('knows a body that is a single block', () => {
      keeps('CREATE PROCEDURE p(a INT) CASE a WHEN 1 THEN SELECT 1; ELSE SELECT 2; END CASE');
      keeps('CREATE PROCEDURE IF NOT EXISTS p(a INT) IF a THEN SELECT 1; ELSE SELECT 2; END IF');
      keeps('CREATE PROCEDURE p() WHILE @a < 3 DO SET @a = @a + 1; SELECT @a; END WHILE');
      keeps('CREATE PROCEDURE p() l: LOOP SELECT 1; LEAVE l; END LOOP l');
      keeps('CREATE PROCEDURE p() REPEAT SELECT 1; SET @a = 1; UNTIL @a END REPEAT');
      keeps('CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW IF NEW.b THEN SET NEW.c = 1; SET NEW.d = 1; END IF');
    });

    it('does not see a body where there is none', () => {
      keeps('CREATE TABLE shifts (begin INT, end INT)');
      keeps('CREATE VIEW v AS SELECT begin, CASE WHEN end THEN 1 END FROM shifts');
      keeps('CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET NEW.begin = 1');
      keeps('CREATE FUNCTION f() RETURNS INT RETURN (SELECT begin FROM shifts)');
      keeps('CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO DELETE FROM shifts WHERE begin < 5');
      keeps('CREATE TABLE a (n INT DEFAULT 1, "begin" INT)', 'sqlite');
    });
  });
});

describe('splitStatementsAsync', () => {
  it('splits like the synchronous form', async () => {
    const script = 'SELECT 1; CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; -- done\nSELECT 2';
    assert.deepEqual(await splitStatementsAsync(script, 'sqlite'), splitStatements(script, 'sqlite'));
  });

  it('lets other work run, and stops when told to', async () => {
    const script = "INSERT INTO a VALUES (1, 'x');\n".repeat(200_000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1);
    await assert.rejects(splitStatementsAsync(script, 'mysql', { signal: stop.signal }), { name: 'AbortError' });
  });
});

describe('statementAt', () => {
  const script = 'SELECT 1;\n\nSELECT 2;\nSELECT 3';
  const at = (offset: number) => statementAt(splitStatements(script, 'mysql'), offset)?.sql;

  it('finds the statement under the cursor', () => {
    assert.equal(at(0), 'SELECT 1');
    assert.equal(at(script.indexOf('2')), 'SELECT 2');
    assert.equal(at(script.length), 'SELECT 3');
  });

  it('prefers the statement that just ended', () => {
    assert.equal(at('SELECT 1;'.length), 'SELECT 1');
    assert.equal(at('SELECT 1;\n'.length), 'SELECT 1');
  });

  it('knows two statements on one line apart', () => {
    const statements = splitStatements('SELECT 1;SELECT 2', 'mysql');
    assert.equal(statementAt(statements, 8)?.sql, 'SELECT 1');
    assert.equal(statementAt(statements, 9)?.sql, 'SELECT 2');
  });

  it('counts the comments above a statement as part of it', () => {
    const commented = '-- first\nSELECT 1; -- done\n\n-- second\n/* really */\nSELECT 2;';
    const statements = splitStatements(commented, 'mysql');
    const inComment = (text: string) => statementAt(statements, commented.indexOf(text) + 2)?.sql;
    assert.equal(inComment('first'), 'SELECT 1');
    assert.equal(inComment('done'), 'SELECT 1', 'on the line where it ended');
    assert.equal(inComment('second'), 'SELECT 2');
    assert.equal(inComment('really'), 'SELECT 2');
  });
});

describe('classifyStatement', () => {
  const kind = (sql: string, dialect: SqlDialect = 'mysql') => classifyStatement(sql, dialect);

  it('tells reads, writes, and structure changes apart', () => {
    assert.equal(kind('SELECT 1').kind, 'read');
    assert.deepEqual(kind('DELETE FROM users'), { kind: 'write', verb: 'DELETE', unfiltered: true });
    assert.deepEqual(kind('/* x */ update users set a = 1 where id = 2'), {
      kind: 'write',
      verb: 'UPDATE',
      unfiltered: false,
    });
    assert.deepEqual(kind('DROP TABLE users'), { kind: 'ddl', verb: 'DROP TABLE', unfiltered: false });
    assert.equal(kind('CALL purge()').kind, 'ddl', 'unknown statements count as dangerous');
    assert.equal(kind('BEGIN').kind, 'transaction');
  });

  it('looks past a CTE at the real verb', () => {
    assert.equal(kind('WITH t AS (SELECT 1) DELETE FROM users').verb, 'DELETE');
    assert.equal(kind('WITH t AS (SELECT 1) DELETE FROM users').kind, 'write');
  });

  it('only counts a WHERE of the statement itself', () => {
    assert.equal(kind('UPDATE users SET plan = (SELECT id FROM plans WHERE name = 1)').unfiltered, true);
    assert.equal(kind('WITH old AS (SELECT 1 LIMIT 1) DELETE FROM users').unfiltered, true);
    assert.equal(kind('DELETE FROM users WHERE id IN (SELECT 1)').unfiltered, false);
  });

  it('does not let a second statement hide behind a harmless one', () => {
    assert.equal(kind('USE shop; DROP TABLE users').kind, 'ddl');
    assert.equal(kind('BEGIN NOT ATOMIC DROP TABLE users; END').kind, 'ddl');
  });

  it('does not read a long INSERT to the end', () => {
    const sql = `INSERT INTO a VALUES ${Array.from({ length: 50_000 }, (_, n) => `(${n}, 'some text')`).join(', ')}`;
    const started = performance.now();
    for (let i = 0; i < 100; i += 1) {
      assert.equal(kind(sql).kind, 'write');
    }
    assert.ok(performance.now() - started < 100);
  });
});

describe('toExplain', () => {
  it('prefixes one statement per dialect', () => {
    assert.equal(toExplain('SELECT 1', 'mysql'), 'EXPLAIN SELECT 1');
    assert.equal(toExplain('SELECT 1', 'sqlite'), 'EXPLAIN QUERY PLAN SELECT 1');
    assert.equal(toExplain('DELETE FROM a', 'mysql'), 'EXPLAIN DELETE FROM a');
  });

  it('refuses statements that would run instead', () => {
    assert.equal(toExplain('DROP TABLE a', 'mysql'), undefined);
    assert.equal(toExplain('EXPLAIN ANALYZE DELETE FROM a', 'mysql'), undefined);
  });
});
