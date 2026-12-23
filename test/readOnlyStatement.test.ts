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
