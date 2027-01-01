import { strict as assert } from 'assert';
import { buildDelete, buildInsert, buildUpdate, rowIdAlias } from '../src/sql/mutations';
import { ColumnInfo, Scalar, TableInfo, WritableKeyInfo } from '../src/types';

const column = (name: string, overrides: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  dataType: 'varchar(50)',
  nullable: true,
  isPrimaryKey: false,
  isUniqueKey: false,
  isAutoIncrement: false,
  isGenerated: false,
  isBinary: false,
  isEditable: true,
  ...overrides,
});

const table = (columns: ColumnInfo[], writableKey: WritableKeyInfo): TableInfo => ({
  schema: 'shop',
  name: 'users',
  objectType: 'table',
  columns,
  writableKey,
  readOnly: false,
});

const users = table(
  [
    column('id', { isAutoIncrement: true, isPrimaryKey: true }),
    column('name'),
    column('token', { isBinary: true }),
    column('slug', { isGenerated: true }),
    column('spot', { isEditable: false }),
  ],
  { kind: 'primary', columns: ['id'] },
);
const key = { kind: 'primary' as const, values: { id: 7 } };

describe('row mutations', () => {
  it('previews exactly what it binds', () => {
    const update = buildUpdate('mysql', users, {
      key,
      changes: { name: "O'Neil?", token: '0xdead' },
      original: { name: 'x', token: null },
    })!;
    assert.equal(update.sql, 'UPDATE `shop`.`users` SET `name` = ?, `token` = ? WHERE `id` = ?');
    assert.deepEqual(update.params, ["O'Neil?", new Uint8Array([0xde, 0xad]), 7]);
    assert.equal(
      update.toLiteralSql('mysql'),
      "UPDATE `shop`.`users` SET `name` = 'O''Neil?', `token` = 0xdead WHERE `id` = 7",
    );
  });

  it('writes each type the way its column reads it', () => {
    const assigned = (dialect: 'mysql' | 'sqlite', dataType: string, value: Scalar, original: Scalar = null) => {
      const info = table([column('id'), column('v', { dataType, isBinary: /^(bit|blob)/i.test(dataType) })], users.writableKey);
      const update = buildUpdate(dialect, info, { key, changes: { v: value }, original: { v: original } })!;
      return update.toLiteralSql(dialect).match(/SET .v. = (.*) WHERE/)![1];
    };

    // Numbers and text both have to reach a BIT as bytes.
    assert.equal(assigned('mysql', 'bit(1)', 1), '0x01');
    assert.equal(assigned('mysql', 'bit(1)', false), '0x00');
    assert.equal(assigned('mysql', 'bit(8)', '49'), '0x31');
    assert.equal(assigned('mysql', 'bit(16)', '0x0131'), '0x0131');
    assert.equal(assigned('mysql', 'bit(64)', '18446744073709551615'), '0xffffffffffffffff');
    assert.equal(assigned('mysql', 'bit(1)', null), 'NULL');
    assert.throws(() => assigned('mysql', 'bit(1)', ''), /not a BIT value/);
    assert.equal(assigned('mysql', 'year', 0), "'0000'");

    assert.equal(assigned('mysql', 'timestamp', 'now()'), 'CURRENT_TIMESTAMP');
    assert.equal(assigned('sqlite', 'TIMESTAMP', 'now()'), "datetime('now', 'localtime')");
    assert.equal(assigned('mysql', 'varchar(9)', 'now()'), "'now()'");

    assert.equal(assigned('sqlite', '', '2.50', 5), '2.5');
    assert.equal(assigned('sqlite', '', '9007199254740993', 5), '9007199254740993');
    assert.equal(assigned('sqlite', '', '5', '4'), "'5'");
    assert.equal(assigned('sqlite', 'REAL', 'Infinity'), '9e999');
  });

  it('refuses hex that is not whole bytes instead of storing its characters', () => {
    const edit = (token: string) => buildUpdate('mysql', users, { key, changes: { token }, original: { token: null } });
    assert.throws(() => edit('0xabc'), /0xabc is not complete/);
    assert.throws(() => edit('0xzz'), /0xzz is not complete/);
    assert.deepEqual(edit('0x')?.params[0], new Uint8Array());
    assert.equal(edit('hello')?.params[0], 'hello');
  });

  it('is not misled by names every object has', () => {
    const info = table([column('id'), column('constructor'), column('name')], users.writableKey);
    assert.equal(
      buildUpdate('mysql', info, { key, changes: { name: 'x' }, original: { name: 'y' } })?.sql,
      'UPDATE `shop`.`users` SET `name` = ? WHERE `id` = ?',
    );
    assert.equal(
      buildInsert('mysql', info, { schema: 'shop', table: 'users', values: { name: 'x' } }).sql,
      'INSERT INTO `shop`.`users` (`name`) VALUES (?)',
    );
  });

  it('leaves out columns the database fills in', () => {
    const insert = buildInsert('mysql', users, {
      schema: 'shop',
      table: 'users',
      values: { id: 1, name: 'Ada', slug: 'ada', spot: '{}' },
    });
    assert.equal(insert.sql, 'INSERT INTO `shop`.`users` (`name`) VALUES (?)');
    assert.equal(buildUpdate('mysql', users, { key, changes: { slug: 'x' }, original: {} }), undefined);
  });

  it('inserts a row of defaults when nothing is given', () => {
    const request = { schema: 'shop', table: 'users', values: {} };
    assert.equal(buildInsert('mysql', users, request).sql, 'INSERT INTO `shop`.`users` () VALUES ()');
    assert.equal(buildInsert('sqlite', users, request).sql, 'INSERT INTO "shop"."users" DEFAULT VALUES');
  });

  it("only ever addresses rows by the table's own key", () => {
    const composite = table([column('a'), column('b')], { kind: 'unique', columns: ['a', 'b'] });
    assert.throws(() => buildDelete('mysql', composite, { kind: 'unique', values: { a: 1 } }), /"b" has no value/);
    assert.throws(
      () => buildDelete('mysql', composite, { kind: 'unique', values: { a: 1, b: null } }),
      /"b" has no value/,
    );
    assert.throws(() => buildDelete('mysql', composite, { kind: 'primary', values: { a: 1, b: 2 } }), /row key/);
    assert.equal(
      buildDelete('mysql', composite, { kind: 'unique', values: { a: 1, b: 2, c: 3 } }).sql,
      'DELETE FROM `shop`.`users` WHERE `a` = ? AND `b` = ?',
    );
  });

  it('finds a row id alias no column shadows', () => {
    assert.equal(rowIdAlias(['id']), 'rowid');
    assert.equal(rowIdAlias(['RowID']), '_rowid_');
    assert.equal(rowIdAlias(['rowid', '_rowid_', 'oid']), undefined);
  });
});
