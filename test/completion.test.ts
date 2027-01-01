import { strict as assert } from 'assert';
import { completionContext } from '../src/sql/completion';
import { SqlDialect } from '../src/sql/identifier';

/** `|` marks the cursor. */
const at = (marked: string, dialect: SqlDialect = 'mysql') =>
  completionContext(marked.replace('|', ''), marked.indexOf('|'), dialect);

describe('completionContext', () => {
  it('knows where a table name belongs', () => {
    for (const sql of ['SELECT * FROM |', 'SELECT * FROM us|', 'SELECT * FROM a, |', 'INSERT INTO |', 'UPDATE |', 'DESC |']) {
      assert.equal(at(sql)?.expectsTable, true, sql);
    }
    for (const sql of ['SELECT |', 'SELECT a, | FROM t', 'SELECT * FROM t WHERE |', 'SELECT * FROM t ORDER BY a DESC|', 'SELECT f(a, |) FROM t', '|']) {
      assert.equal(at(sql)?.expectsTable, false, sql);
    }
  });

  it('finds tables on both sides of the cursor, with aliases', () => {
    assert.deepEqual(at('SELECT | FROM users u LEFT JOIN shop.orders AS o ON u.id = o.user_id, tags')?.tables, [
      { table: 'users', alias: 'u' },
      { schema: 'shop', table: 'orders', alias: 'o' },
    ]);
    assert.deepEqual(at('SELECT | FROM a, `b c` x WHERE 1')?.tables, [{ table: 'a' }, { table: 'b c', alias: 'x' }]);
    assert.deepEqual(at('UPDATE users SET |')?.tables, [{ table: 'users' }]);
  });

  it('reads the qualifier before the cursor', () => {
    assert.deepEqual(at('SELECT u.| FROM users u')?.qualifier, ['u']);
    assert.deepEqual(at('SELECT u.na| FROM users u')?.qualifier, ['u']);
    assert.deepEqual(at('SELECT * FROM shop.|')?.qualifier, ['shop']);
    assert.equal(at('SELECT * FROM shop.|')?.expectsTable, true);
    assert.deepEqual(at('SELECT shop.users.| FROM shop.users')?.qualifier, ['shop', 'users']);
  });

  it('looks only at the statement under the cursor', () => {
    assert.deepEqual(at('SELECT * FROM a; SELECT | FROM b; SELECT * FROM c')?.tables, [{ table: 'b' }]);
  });

  it('offers columns where UPDATE and FROM do not name a table', () => {
    for (const sql of [
      'INSERT INTO a (n) VALUES (1) ON DUPLICATE KEY UPDATE |',
      'SELECT EXTRACT(YEAR FROM |) FROM a',
      "SELECT TRIM(LEADING ' ' FROM |) FROM a",
      'SELECT SUBSTRING((name) FROM |) FROM a',
    ]) {
      const context = at(sql);
      assert.equal(context?.expectsTable, false, sql);
      assert.deepEqual(context?.tables, [{ table: 'a' }], sql);
    }
    assert.deepEqual(at('SELECT EXTRACT(YEAR FROM created), | FROM a')?.tables, [{ table: 'a' }]);
    assert.deepEqual(at('SELECT * FROM a FOR UPDATE; SELECT |')?.tables, []);
    assert.equal(at('SELECT EXTRACT(YEAR FROM (SELECT max(d) FROM |))')?.expectsTable, true);
  });

  it('follows the last USE above the cursor', () => {
    assert.equal(at('USE shop; SELECT * FROM |; USE other')?.database, 'shop');
    assert.equal(at('USE shop\nuse `my db`;\nSELECT * FROM |')?.database, 'my db');
    assert.equal(at('USE |')?.database, undefined);
    assert.equal(at('SELECT * FROM |')?.database, undefined);
    assert.equal(at('USE shop; SELECT * FROM |', 'sqlite')?.database, undefined);
  });

  it('stays quiet inside strings and comments', () => {
    assert.equal(at("SELECT 'a|b' FROM t"), undefined);
    assert.equal(at("SELECT 'a|"), undefined);
    assert.equal(at('SELECT 1 -- note|'), undefined);
    assert.equal(at('-- header|\nSELECT 1'), undefined);
    assert.equal(at('SELECT /* x| */ 1'), undefined);
    assert.notEqual(at("SELECT 'a', |"), undefined);
  });
});
