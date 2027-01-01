import { strict as assert } from 'assert';
import { allowedOnReadOnly, isReadOnlyStatement as check } from '../src/sql/statements';

const isReadOnlyStatement = (sql: string) => check(sql, 'mysql');

describe('isReadOnlyStatement', () => {
  it('accepts plain selects and clauses', () => {
    assert.equal(isReadOnlyStatement('SELECT * FROM users'), true);
    assert.equal(isReadOnlyStatement("select id from users where role = 'Admin' limit 5"), true);
  });

  it('accepts EXPLAIN / SHOW / DESCRIBE', () => {
    assert.equal(isReadOnlyStatement('EXPLAIN select * from users'), true);
    assert.equal(isReadOnlyStatement('SHOW TABLES'), true);
    assert.equal(isReadOnlyStatement('DESCRIBE users'), true);
  });

  it('accepts read-only CTEs', () => {
    assert.equal(isReadOnlyStatement('WITH top AS (SELECT * FROM users) SELECT * FROM top'), true);
  });

  it('rejects data-modifying statements', () => {
    assert.equal(isReadOnlyStatement('UPDATE users SET role = 1'), false);
    assert.equal(isReadOnlyStatement('DELETE FROM users'), false);
    assert.equal(isReadOnlyStatement('INSERT INTO users VALUES (1)'), false);
    assert.equal(isReadOnlyStatement('DROP TABLE users'), false);
    assert.equal(isReadOnlyStatement('CREATE TABLE t (id int)'), false);
  });

  it('accepts only PRAGMAs that report, and only on SQLite', () => {
    assert.equal(check('PRAGMA table_info(users)', 'sqlite'), true);
    assert.equal(check('PRAGMA main.index_list(users)', 'sqlite'), true);
    assert.equal(check('PRAGMA journal_mode = WAL', 'sqlite'), false);
    assert.equal(check('PRAGMA journal_mode(WAL)', 'sqlite'), false);
    assert.equal(check('PRAGMA writable_schema(1)', 'sqlite'), false);
    assert.equal(check('PRAGMA table_info(users)', 'mysql'), false);
  });

  it('rejects CTEs that smuggle DML', () => {
    assert.equal(isReadOnlyStatement('WITH t AS (SELECT 1) UPDATE users SET a = 1'), false);
    assert.equal(isReadOnlyStatement('WITH t AS (SELECT 1) INSERT INTO log SELECT * FROM t'), false);
    assert.equal(isReadOnlyStatement('WITH t AS (SELECT 1) DELETE FROM users'), false);
  });

  it('rejects SELECT INTO OUTFILE/DUMPFILE', () => {
    assert.equal(isReadOnlyStatement("SELECT * FROM users INTO OUTFILE '/tmp/x.csv'"), false);
    assert.equal(isReadOnlyStatement("SELECT * FROM users INTO DUMPFILE '/tmp/x'"), false);
  });

  it('rejects multi-statement scripts', () => {
    assert.equal(isReadOnlyStatement('SELECT 1; DROP TABLE users'), false);
  });

  // Each of these hid a second statement from the old scanner.
  it('is not fooled by comment and escape differences between dialects', () => {
    assert.equal(isReadOnlyStatement('SELECT 1--1; DELETE FROM users'), false);
    assert.equal(isReadOnlyStatement("SELECT '\\''; DELETE FROM users; -- '"), false);
    assert.equal(isReadOnlyStatement('SELECT 1 # comment; \n; DELETE FROM users'), false);
    assert.equal(isReadOnlyStatement('SELECT "a\\""; DELETE FROM users; -- "'), false);
    assert.equal(check('SELECT 1--1; DELETE FROM users', 'sqlite'), true, 'one statement: the rest is a comment');
    assert.equal(check("SELECT '\\'; DELETE FROM users; -- '", 'sqlite'), false);
  });

  it('rejects executable comments', () => {
    assert.equal(isReadOnlyStatement('SELECT 1 /*!50000 INTO OUTFILE "/tmp/x" */'), false);
    assert.equal(isReadOnlyStatement('/*! DELETE FROM users */'), false);
  });

  it('rejects EXPLAIN ANALYZE of a write, which runs it', () => {
    assert.equal(isReadOnlyStatement('EXPLAIN ANALYZE DELETE FROM users'), false);
    assert.equal(isReadOnlyStatement('EXPLAIN ANALYZE FORMAT=TREE SELECT * FROM users'), true);
    assert.equal(isReadOnlyStatement('EXPLAIN INSERT INTO users VALUES (1)'), true);
  });

  it('rejects locks and functions that act on the server', () => {
    assert.equal(isReadOnlyStatement('SELECT * FROM users FOR UPDATE'), false);
    assert.equal(isReadOnlyStatement('SELECT * FROM users LOCK IN SHARE MODE'), false);
    assert.equal(isReadOnlyStatement("SELECT LOAD_FILE('/etc/passwd')"), false);
    assert.equal(isReadOnlyStatement('SELECT sleep (100)'), false);
    assert.equal(isReadOnlyStatement('SELECT sleep FROM habits'), true, 'a column may share the name');
  });

  it('finds those functions however they are written', () => {
    for (const sql of [
      "SELECT `LOAD_FILE`('/etc/hostname')",
      'SELECT `sleep` (1)',
      'SELECT "GET_LOCK"(\'a\', 1)',
      'SELECT sleep/**/(1)',
      'SELECT mysql.sleep(1)',
      'SELECT sleep 1.5e(1)',
      'SELECT sleep .5e-(1)',
      'SHOW TABLES WHERE sleep(1) = 0',
      'EXPLAIN SELECT * FROM (SELECT sleep(1)) t',
      'DESC ANALYZE SELECT sleep(1)',
      'VALUES ROW(sleep(1))',
      'SELECT `benchmark`(1000000000, md5(1))',
      "SELECT `get_lock`('a', 1)",
      "SELECT wait_until_sql_thread_after_gtids('a:1')",
      "SELECT master_gtid_wait('0-1-1')",
      "SELECT asynchronous_connection_failover_add_source('ch', '10.0.0.1', 3306, '')",
      "SELECT audit_log_filter_remove_filter('a')",
      "SELECT group_replication_set_as_primary('a')",
      "SELECT innodb_redo_log_archive_start('a', 'b')",
      "SELECT keyring_key_remove('a')",
      "SELECT sys_exec('id')",
      "SELECT version_tokens_set('a=b')",
      'SELECT NEXT VALUE FOR orders',
    ]) {
      assert.equal(isReadOnlyStatement(sql), false, sql);
    }
    assert.equal(isReadOnlyStatement('SELECT `sleep` FROM habits WHERE `sleep` IN (1)'), true);
    assert.equal(isReadOnlyStatement('SELECT INNODB_LSN FROM a WHERE count(*) > 1'), true);
  });

  it('ends numbers where the server does', () => {
    assert.equal(isReadOnlyStatement("SELECT 1.INTO OUTFILE '/tmp/x'"), false);
    assert.equal(isReadOnlyStatement("SELECT 1.5INTO OUTFILE '/tmp/x'"), false);
    assert.equal(isReadOnlyStatement("SELECT 1e5INTO OUTFILE '/tmp/x'"), false);
    assert.equal(isReadOnlyStatement("SELECT .5e1INTO OUTFILE '/tmp/x'"), false);
    assert.equal(isReadOnlyStatement('SELECT 1e5, .5, 1.5e3, 0x1f, 1st FROM a'), true);
  });

  it('ends comments where the server does', () => {
    assert.equal(isReadOnlyStatement("SELECT 1 --\u007f'\nINTO OUTFILE '/tmp/x' -- '"), false);
    assert.equal(isReadOnlyStatement("/*! SELECT '*/' INTO OUTFILE '/tmp/x' */"), false);
    assert.equal(isReadOnlyStatement('SELECT 1 /*M! INTO OUTFILE "/tmp/x" */'), false);
  });

  it('accepts INTO when only variables follow', () => {
    assert.equal(isReadOnlyStatement('SELECT count(*), 1 FROM users INTO @n, @`m`'), true);
    assert.equal(isReadOnlyStatement('SELECT 1 INTO @n FROM users'), true);
    assert.equal(isReadOnlyStatement('SELECT 1 INTO @@global.max_connections'), false);
    assert.equal(isReadOnlyStatement("SELECT 1, 2 INTO @a, OUTFILE '/tmp/x'"), false);
  });

  it('looks into what EXPLAIN explains', () => {
    assert.equal(isReadOnlyStatement('DESC ANALYZE DELETE FROM users'), false);
    assert.equal(isReadOnlyStatement('EXPLAIN FORMAT=JSON INTO @plan SELECT 1'), true);
    assert.equal(isReadOnlyStatement("EXPLAIN SELECT 1 INTO OUTFILE '/tmp/x'"), false);
    assert.equal(isReadOnlyStatement('EXPLAIN FOR CONNECTION 5'), true);
    assert.equal(check('EXPLAIN QUERY PLAN DELETE FROM users', 'sqlite'), true);
    assert.equal(check('EXPLAIN PRAGMA journal_mode = DELETE', 'sqlite'), false, 'takes effect all the same');
    assert.equal(check('EXPLAIN PRAGMA user_version', 'sqlite'), true);
  });

  it('accepts a PRAGMA that asks for a setting', () => {
    for (const sql of ['PRAGMA user_version', 'PRAGMA main.foreign_keys', 'pragma page_count;', 'PRAGMA "journal_mode"']) {
      assert.equal(check(sql, 'sqlite'), true, sql);
    }
    for (const sql of [
      'PRAGMA user_version = 5',
      'PRAGMA user_version(5)',
      'PRAGMA optimize',
      'PRAGMA wal_checkpoint',
      'PRAGMA incremental_vacuum',
      'SELECT * FROM pragma_optimize',
      "SELECT * FROM pragma_journal_mode('delete')",
      'SELECT * FROM "pragma_query_only" WHERE arg = 0',
      "SELECT * FROM 'pragma_foreign_keys'(0)",
      'SELECT optimize(notes) FROM notes',
    ]) {
      assert.equal(check(sql, 'sqlite'), false, sql);
    }
    assert.equal(check("SELECT * FROM pragma_table_info('users')", 'sqlite'), true);
  });

  it('tells a PRAGMA in the shape of a table from anything else with such a name', () => {
    for (const sql of [
      'SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()',
      'SELECT * FROM pragma_user_version',
      'SELECT journal_mode FROM main.pragma_journal_mode AS j WHERE journal_mode IN (SELECT v FROM modes)',
      "SELECT * FROM logs WHERE event = 'pragma_failed' OR event IN ('a', 'pragma_optimize')",
      "SELECT 'pragma_optimize', pragma_count FROM logs, json_each('[]', 'pragma_x') ORDER BY 1, pragma_count",
    ]) {
      assert.equal(check(sql, 'sqlite'), true, sql);
    }
    for (const sql of [
      'SELECT * FROM logs JOIN pragma_optimize',
      'SELECT * FROM logs, "pragma_optimize"',
      'SELECT * FROM logs JOIN users ON logs.a = users.a, pragma_optimize',
      "SELECT * FROM (logs, ('pragma_optimize'))",
      'SELECT 1 IN pragma_optimize',
      'SELECT 1 NOT IN main.[pragma_user_version](5)',
      'SELECT * FROM main.`pragma_optimize`',
      'SELECT * FROM pragma_user_version(5)',
      'SELECT * FROM (SELECT 5 AS "arg") JOIN pragma_user_version USING (arg)',
      'EXPLAIN SELECT * FROM pragma_optimize',
    ]) {
      assert.equal(check(sql, 'sqlite'), false, sql);
    }
  });

  it('knows a name that is not called, or only looks like a function of the server', () => {
    assert.equal(isReadOnlyStatement('WITH aws_costs (a) AS (SELECT 1) SELECT * FROM aws_costs'), true);
    assert.equal(isReadOnlyStatement('WITH sleep (a, b) AS (SELECT (1), 2) SELECT * FROM sleep'), true);
    assert.equal(isReadOnlyStatement('SELECT service_level(1) FROM users'), true);
    assert.equal(isReadOnlyStatement("SELECT service_get_write_locks('a', 'b', 0)"), false);
    assert.equal(isReadOnlyStatement('WITH a (a) AS (SELECT sleep(1)) SELECT * FROM a'), false);
  });
});

describe('allowedOnReadOnly', () => {
  it('lets reads, transactions, and session state through', () => {
    for (const sql of ['SELECT 1', 'BEGIN', 'COMMIT', 'ROLLBACK', 'USE shop', 'SET NAMES utf8mb4', 'SET @a = 1']) {
      assert.equal(allowedOnReadOnly(sql, 'mysql'), true, sql);
    }
  });

  it('looks at every assignment of a SET', () => {
    for (const sql of [
      'SET @a = 1',
      'SET @a := (SELECT max(id) FROM t), @b = 2',
      'SET @old = @@foreign_key_checks',
      'SET NAMES utf8mb4',
      "SET NAMES utf8mb4 COLLATE 'utf8mb4_bin'",
    ]) {
      assert.equal(allowedOnReadOnly(sql, 'mysql'), true, sql);
    }
    for (const sql of [
      'SET @a = 1, GLOBAL max_connections = 77',
      'SET @a = 1, transaction_read_only = 0',
      'SET @a = 1, @@session.transaction_read_only = 0',
      'SET @a = (1), SESSION TRANSACTION READ WRITE',
      'SET NAMES utf8mb4, GLOBAL max_connections = 77',
      'SET NAMES utf8mb4 COLLATE utf8mb4_bin, transaction_read_only = 0',
      'SET @a = 1 /*!, transaction_read_only = 0 */',
      'SET @@transaction_read_only = 0',
      'START TRANSACTION /*!80000 READ WRITE */',
      'USE shop /*! ; DROP TABLE t */',
    ]) {
      assert.equal(allowedOnReadOnly(sql, 'mysql'), false, sql);
    }
  });

  it('lets session settings through that only affect the results', () => {
    for (const sql of [
      "SET time_zone = '+00:00'",
      'SET SESSION group_concat_max_len = 100000, sql_select_limit = DEFAULT',
      "SET @@session.lc_time_names := 'nl_NL', @a = 1, @@max_execution_time = 1000",
    ]) {
      assert.equal(allowedOnReadOnly(sql, 'mysql'), true, sql);
    }
    for (const sql of [
      'SET GLOBAL group_concat_max_len = 100000',
      "SET @@global.time_zone = '+00:00'",
      "SET PERSIST time_zone = '+00:00'",
      "SET time_zone = '+00:00', sql_mode = 'NO_BACKSLASH_ESCAPES'",
      "SET sql_mode = ''",
      'SET SESSION foreign_key_checks = 0',
      'SET character_set_client = gbk',
      'SET autocommit = 0',
      'SET @a = sleep(5)',
      "SET @a = (SELECT 1 FROM users FOR UPDATE)",
    ]) {
      assert.equal(allowedOnReadOnly(sql, 'mysql'), false, sql);
    }
  });

  it('keeps to character sets in which a letter cannot become a quote', () => {
    assert.equal(allowedOnReadOnly('SET NAMES utf8', 'mysql'), true);
    for (const charset of ['binary', 'sjis', 'gbk', 'latin1', 'DEFAULT', "'big5'"]) {
      assert.equal(allowedOnReadOnly(`SET NAMES ${charset}`, 'mysql'), false, charset);
    }
  });

  it('blocks writes and anything that could lift the restriction', () => {
    for (const sql of [
      'DELETE FROM users',
      'CALL purge()',
      'START TRANSACTION READ WRITE',
      'SET SESSION TRANSACTION READ WRITE',
      'SET @@session.transaction_read_only = 0',
      'SET @a = 1, @@session.transaction_read_only = 0',
      'SET GLOBAL read_only = 0',
      'KILL 5',
      '',
    ]) {
      assert.equal(allowedOnReadOnly(sql, 'mysql'), false, sql);
    }
    assert.equal(allowedOnReadOnly("ATTACH 'other.db' AS other", 'sqlite'), false);
  });
});
