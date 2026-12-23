import { strict as assert } from 'assert';
import { SqlDialect } from '../src/sql/identifier';
import { classifyStatement, lineAt, splitStatements, statementAt, toExplain } from '../src/sql/statements';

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
