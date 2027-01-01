import { strict as assert } from 'assert';
import { buildFilterClause, buildOrderByClause } from '../src/sql/queryFragments';
import { ColumnInfo, SortSpec, TableInfo, WritableKeyInfo } from '../src/types';

/** A table with these columns, all text unless given as `name: type`. */
const table = (names: string[], writableKey: WritableKeyInfo = { kind: 'none', columns: [] }): TableInfo => ({
  schema: 'shop',
  name: 'users',
  objectType: 'table',
  columns: names.map((text): ColumnInfo => {
    const [name, dataType = 'varchar(50)'] = text.split(': ');
    return {
      name,
      dataType,
      nullable: true,
      isPrimaryKey: false,
      isUniqueKey: false,
      isAutoIncrement: false,
      isGenerated: false,
      isBinary: dataType.startsWith('bit'),
      isEditable: dataType !== 'point',
    };
  }),
  writableKey,
  readOnly: false,
});

describe('query fragments', () => {
  it('builds where clause for contains operator', () => {
    const result = buildFilterClause(
      'mysql',
      { filters: [{ column: 'name', operator: 'contains', value: 'ali' }] },
      table(['name']),
    );

    assert.equal(result.sql, "WHERE `name` LIKE ? ESCAPE '|'");
    assert.deepEqual(result.params, ['%ali%']);
  });

  it('takes % and _ in the searched text literally', () => {
    const patternOf = (operator: 'contains' | 'startsWith' | 'endsWith', value: string) =>
      buildFilterClause('sqlite', { filters: [{ column: 'name', operator, value }] }, table(['name'])).params[0];

    assert.equal(patternOf('contains', 'a_b'), '%a|_b%');
    assert.equal(patternOf('startsWith', '100%'), '100|%%');
    assert.equal(patternOf('endsWith', 'x|y\\'), '%x||y\\');
  });

  it('builds where clause for null checks', () => {
    const result = buildFilterClause(
      'sqlite',
      { filters: [{ column: 'deleted_at', operator: 'isNull' }] },
      table(['deleted_at']),
    );

    assert.equal(result.sql, 'WHERE "users"."deleted_at" IS NULL');
    assert.deepEqual(result.params, []);
  });

  it('joins multiple filters with AND, keeping parameter order', () => {
    const result = buildFilterClause(
      'mysql',
      {
        filters: [
          { column: 'role', operator: 'eq', value: 'Owner' },
          { column: 'score', operator: 'gte', value: 10 },
          { column: 'email', operator: 'isNotNull' },
        ],
      },
      table(['role', 'score: int', 'email']),
    );

    assert.equal(result.sql, 'WHERE `role` = ? AND `score` >= ? AND `email` IS NOT NULL');
    assert.deepEqual(result.params, ['Owner', 10]);
  });

  it('compares each MySQL type in a way that finds the value shown', () => {
    const condition = (column: string, value: string | number, binary = false) => {
      const [name] = column.split(': ');
      const { sql, params } = buildFilterClause(
        'mysql',
        { filters: [{ column: name, operator: 'eq', value, binary }] },
        table([column]),
      );
      return [sql, ...params];
    };

    assert.deepEqual(condition('flag: bit(1)', '0x01', true), ['WHERE `flag` = CAST(? AS DECIMAL(20))', 1n]);
    assert.deepEqual(condition('flag: bit(1)', 0, true), ['WHERE `flag` = CAST(? AS DECIMAL(20))', 0n]);
    assert.deepEqual(condition('ratio: float', 1.1), ['WHERE `ratio` = ?', Math.fround(1.1)]);
    assert.deepEqual(condition('data: json', '[1]'), ['WHERE `data` = CAST(? AS JSON)', '[1]']);
    assert.deepEqual(condition('data: json', 'abc'), ['WHERE `data` = ?', 'abc']);
    assert.deepEqual(condition('made: year', 0), ['WHERE `made` = ?', '0000']);
    assert.throws(() => condition('flag: bit(1)', 'yes', true), /yes is not a BIT value/);
    assert.throws(() => condition('spot: point', '{"x":1,"y":2}'), /cannot be filtered by value/);
  });

  it('looks for numbers and text in SQLite columns without a type', () => {
    const condition = (column: string, operator: 'eq' | 'neq' | 'gt', value: string | number) => {
      const [name] = column.split(': ');
      const { sql, params } = buildFilterClause('sqlite', { filters: [{ column: name, operator, value }] }, table([column]));
      return [sql, ...params];
    };

    assert.deepEqual(condition('n: ', 'eq', '5'), ['WHERE "users"."n" IN (?, ?)', '5', 5]);
    assert.deepEqual(condition('n: BLOB', 'neq', '5'), ['WHERE "users"."n" NOT IN (?, ?)', '5', 5]);
    assert.deepEqual(condition('n: ANY', 'gt', '2'), ['WHERE "users"."n" > ?', 2]);
    assert.deepEqual(condition('n: ', 'eq', 5), ['WHERE "users"."n" = ?', 5]);
    assert.deepEqual(condition('n: ', 'eq', 'five'), ['WHERE "users"."n" = ?', 'five']);
    assert.deepEqual(condition('n: ', 'eq', '9007199254740993'), [
      'WHERE "users"."n" IN (?, ?)',
      '9007199254740993',
      9007199254740993n,
    ]);
    assert.deepEqual(condition('n: TEXT', 'eq', '5'), ['WHERE "users"."n" = ?', '5']);
    assert.deepEqual(condition('n: REAL', 'eq', '-Infinity'), ['WHERE "users"."n" = ?', -Infinity]);
  });

  it('builds order by clause', () => {
    const result = buildOrderByClause('sqlite', [{ column: 'created_at', direction: 'desc' }], table(['created_at']));

    assert.equal(result, 'ORDER BY "users"."created_at" DESC');
  });

  it('builds a multi-column order by clause', () => {
    const result = buildOrderByClause(
      'mysql',
      [
        { column: 'name', direction: 'asc' },
        { column: 'created_at', direction: 'desc' },
      ],
      table(['name', 'created_at']),
    );

    assert.equal(result, 'ORDER BY `name` ASC, `created_at` DESC');
  });

  it('puts rows that sort the same in the order of their key', () => {
    const keyed = table(['shop', 'nr', 'name'], { kind: 'primary', columns: ['shop', 'nr'] });
    assert.equal(
      buildOrderByClause('mysql', [{ column: 'name', direction: 'desc' }], keyed),
      'ORDER BY `name` DESC, `shop` DESC, `nr` DESC',
    );
    assert.equal(
      buildOrderByClause('mysql', [{ column: 'nr', direction: 'asc' }], keyed),
      'ORDER BY `nr` ASC, `shop` ASC',
    );
    assert.equal(buildOrderByClause('mysql', [], keyed), '');
    assert.equal(
      buildOrderByClause('sqlite', [{ column: 'name', direction: 'desc' }], keyed),
      'ORDER BY "users"."name" DESC',
      'SQLite keeps them in one order by itself',
    );
  });

  it('lets an index deliver the rows', () => {
    const asc = (...columns: string[]) => columns.map((column) => ({ column, direction: 'asc' as const }));
    const desc = (column: string) => ({ column, direction: 'desc' as const });
    const indexed = {
      ...table(['id', 'shop: int', 'day', 'state', 'code'], { kind: 'primary', columns: ['id'] }),
      indexes: [asc('shop', 'day', 'code'), asc('shop', 'day'), [...asc('state'), desc('day'), ...asc('shop')]],
    };
    const order = (sort: SortSpec[], view = {}) =>
      buildOrderByClause('mysql', sort, indexed, view).replaceAll('`', '').replaceAll(' ASC', '');

    assert.equal(order(asc('shop')), 'ORDER BY shop, day, id', 'the index that adds the least');
    assert.equal(order([desc('shop')]), 'ORDER BY shop DESC, day DESC, id DESC');
    assert.equal(order(asc('shop', 'day')), 'ORDER BY shop, day, id');
    assert.equal(order([...asc('shop'), desc('day')]), 'ORDER BY shop, day DESC, id DESC', 'no index is in this order');
    assert.equal(order(asc('state')), 'ORDER BY state, day DESC, shop, id');
    assert.equal(order([desc('state')]), 'ORDER BY state DESC, day, shop DESC, id DESC');
    assert.equal(order(asc('day')), 'ORDER BY day, id');
    const open = { filters: [{ column: 'state', operator: 'eq' as const, value: 'open' }] };
    assert.equal(order(asc('day'), open), 'ORDER BY day, shop DESC, id DESC', 'all of them have the same state');
    assert.equal(order(asc('day'), { where: "note <> 'x' AND `State` = 'open'" }), 'ORDER BY day, shop DESC, id DESC');
    assert.equal(order(asc('day'), { where: "state > 'open'" }), 'ORDER BY day, id');

    assert.equal(order([]), '', 'however the server finds them');
    assert.equal(order([], open), 'ORDER BY day DESC, shop, id');
    assert.equal(order([], { where: 'shop BETWEEN 1 AND 5' }), 'ORDER BY shop, day, id');
    assert.equal(order([], { filters: [{ column: 'state', operator: 'contains', value: 'p' }] }), 'ORDER BY id');
    assert.equal(order([], { where: 'length(code) > 5' }), 'ORDER BY id');
    assert.equal(order([...asc('state', 'shop')], open), 'ORDER BY state, shop, day, id', 'the state is the same anyway');
    assert.equal(order(asc('code'), { filters: [{ column: 'code', operator: 'eq', value: 'x' }] }), 'ORDER BY code, id');
    assert.equal(buildOrderByClause('sqlite', [], indexed, open), '');
  });

  it('does not take an index that cannot find the rows', () => {
    const asc = (column: string) => [{ column, direction: 'asc' as const }];
    const indexed = {
      ...table(['id', 'shop: int', 'state'], { kind: 'primary', columns: ['id'] }),
      indexes: [asc('shop'), asc('state')],
    };
    const order = (view: object) => buildOrderByClause('mysql', [], indexed, view).replaceAll('`', '').replaceAll(' ASC', '');
    const startsWith = (column: string) => ({ filters: [{ column, operator: 'startsWith', value: '1' }] });
    assert.equal(order(startsWith('state')), 'ORDER BY state, id');
    assert.equal(order(startsWith('shop')), 'ORDER BY id', 'LIKE has to read every number');
    assert.equal(order({ where: 'shop > 1 AND state NOT IN (1) AND id IS NOT NULL' }), 'ORDER BY shop, id');
    for (const where of ['shop > 1 OR id = 1', 'NOT shop = 1', 'id IN (SELECT id FROM b WHERE shop > 1)']) {
      assert.equal(order({ where }), 'ORDER BY id', where);
    }
  });

  it('takes nothing but a direction for a direction', () => {
    const sort = [{ column: 'name', direction: 'asc; DROP TABLE users' as 'asc' }];
    assert.equal(buildOrderByClause('mysql', sort, table(['name'])), 'ORDER BY `name` ASC');
  });

  it('uses a raw where clause verbatim', () => {
    const result = buildFilterClause('mysql', { where: "status = 'active'" }, table(['status']));

    assert.equal(result.sql, "WHERE (status = 'active')");
    assert.deepEqual(result.params, []);
  });

  it('uses the structured filters when no raw where is given', () => {
    const result = buildFilterClause(
      'sqlite',
      { filters: [{ column: 'name', operator: 'eq', value: 'x' }] },
      table(['name']),
    );

    assert.equal(result.sql, 'WHERE "users"."name" = ?');
    assert.deepEqual(result.params, ['x']);
  });

  it('combines structured filters with a raw where clause', () => {
    const result = buildFilterClause(
      'sqlite',
      {
        filters: [
          { column: 'role', operator: 'eq', value: 'Owner' },
          { column: 'name', operator: 'contains', value: 'ada' },
        ],
        where: 'events_count = 1',
      },
      table(['role', 'name']),
    );

    assert.equal(
      result.sql,
      `WHERE "users"."role" = ? AND "users"."name" LIKE ? ESCAPE '|' AND (events_count = 1)`,
    );
    assert.deepEqual(result.params, ['Owner', '%ada%']);
  });

  it('returns an empty clause when nothing filters', () => {
    const result = buildFilterClause('mysql', {}, table(['name']));

    assert.equal(result.sql, '');
    assert.deepEqual(result.params, []);
  });

  it('rejects unknown columns', () => {
    const filters = [{ column: 'unsafe', operator: 'eq' as const, value: 'x' }];
    assert.throws(() => buildFilterClause('mysql', { filters }, table(['safe'])), /Unknown column/);
    assert.throws(
      () => buildOrderByClause('mysql', [{ column: 'unsafe', direction: 'asc' }], table(['safe'])),
      /Unknown column/,
    );
  });
});
