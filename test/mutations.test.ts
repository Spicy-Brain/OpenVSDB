import { strict as assert } from 'assert';
import { buildDelete, buildInsert, buildUpdate, rowIdAlias } from '../src/sql/mutations';
import { ColumnInfo, TableInfo, WritableKeyInfo } from '../src/types';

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
