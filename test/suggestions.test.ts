import { strict as assert } from 'assert';
import { completionContext } from '../src/sql/completion';
import { needsQuotes } from '../src/sql/keywords';
import { Suggestion, suggest } from '../src/sql/suggestions';

const COLUMNS = {
  shop: [
    { table: 'users', column: 'id', dataType: 'int' },
    { table: 'users', column: 'order', dataType: 'int' },
    { table: 'orders', column: 'id', dataType: 'int' },
    { table: 'orders', column: 'user_id', dataType: 'int' },
    { table: 'odd name', column: 'x', dataType: 'int' },
  ],
  logs: [{ table: 'entries', column: 'message', dataType: 'text' }],
};

/** Suggestions with the cursor at `|`. */
async function at(sql: string): Promise<Suggestion[]> {
  const offset = sql.indexOf('|');
  const context = completionContext(sql.replace('|', ''), offset, 'mysql');
  assert.ok(context);
  return suggest(
    context,
    {
      defaultSchema: 'shop',
      schemas: async () => Object.keys(COLUMNS),
      columns: async (schema) => COLUMNS[schema as keyof typeof COLUMNS] ?? [],
    },
    'mysql',
  );
}

const labels = (suggestions: Suggestion[], kind: Suggestion['kind']) =>
  suggestions.filter((suggestion) => suggestion.kind === kind).map(({ label }) => label);

describe('suggest', () => {
  it('offers tables and schemas after FROM', async () => {
    const found = await at('SELECT * FROM |');
    assert.deepEqual(labels(found, 'table'), ['users', 'orders', 'odd name']);
    assert.deepEqual(labels(found, 'schema'), ['shop', 'logs']);
    assert.deepEqual(labels(found, 'keyword'), []);
  });

  it('offers the columns behind an alias', async () => {
    const found = await at('SELECT o.| FROM users u JOIN orders o ON o.user_id = u.id');
    assert.deepEqual(found.map(({ label }) => label), ['id', 'user_id']);
  });

  it('offers the tables of a schema and the columns of a qualified table', async () => {
    assert.deepEqual(labels(await at('SELECT * FROM logs.|'), 'table'), ['entries']);
    assert.deepEqual(labels(await at('SELECT logs.entries.| FROM logs.entries'), 'column'), ['message']);
  });

  it('puts columns of the tables in the statement first', async () => {
    const found = await at('SELECT | FROM orders');
    const first = found.filter(({ rank }) => rank === 0);
    assert.deepEqual(first.map(({ label }) => label), ['id', 'user_id']);
    assert.ok(labels(found, 'keyword').includes('WHERE'));
  });

  it('quotes names that need it', async () => {
    const insert = (found: Suggestion[], label: string) => found.find((item) => item.label === label)?.insert;
    assert.equal(insert(await at('SELECT | FROM users'), 'order'), '`order`');
    assert.equal(insert(await at('SELECT * FROM |'), 'odd name'), '`odd name`');
    assert.equal(needsQuotes('user_id'), false);
    assert.equal(needsQuotes('2fa'), true);
  });
});
