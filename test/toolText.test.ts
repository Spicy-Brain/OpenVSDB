import { strict as assert } from 'assert';
import { chooseConnection, describeQuery, describeResult } from '../src/ai/toolText';
import { matchConnections, matchName } from '../src/state/connectionLookup';
import { ConnectionMeta, RawQueryResult } from '../src/types';

const mysql = (id: string, name: string, environment?: 'local' | 'prod'): ConnectionMeta => ({
  id,
  name,
  environment,
  type: 'mysql',
  host: `${id}.example`,
  port: 3306,
  user: 'root',
  database: 'shop',
});
const live = mysql('live', 'Bookshop', 'prod');
const local = mysql('here', 'Bookshop', 'local');
const other = mysql('other', 'Other');

describe('matching names', () => {
  it('goes by id first, and finds every connection of a name', () => {
    assert.deepEqual(matchConnections([live, local, other], 'here'), [local]);
    assert.deepEqual(matchConnections([live, local, other], 'bookshop'), [live, local]);
    assert.deepEqual(matchConnections([live, local, other], 'nope'), []);
  });

  it('prefers the exact name to one in other case', () => {
    const tables = [{ name: 'Users' }, { name: 'users' }];
    assert.deepEqual(matchName(tables, 'users'), [{ name: 'users' }]);
    assert.deepEqual(matchName(tables, 'USERS'), tables);
  });
});

describe('chat tools', () => {
  it('do not guess between connections of the same name', () => {
    const answer = chooseConnection([live, local, other], 'Bookshop');
    assert.equal(typeof answer, 'string');
    assert.match(answer as string, /"Bookshop" \(PRODUCTION, root@live\.example:3306\/shop\), id live/);
    assert.match(answer as string, /"Bookshop" \(local, .*\), id here/);
    assert.doesNotMatch(answer as string, /Other/);
    assert.equal(chooseConnection([live, local, other], 'live'), live);
  });

  it('tell the model no users, servers or paths that it does not need', () => {
    const lite: ConnectionMeta = { id: 'lite', name: 'Notes', type: 'sqlite', filePath: '/home/ada/notes.sqlite' };
    const answer = chooseConnection([live, local, other, lite], 'nope') as string;
    assert.deepEqual(answer.split('\n').slice(1), [
      '- "Bookshop" (PRODUCTION, root@live.example:3306/shop), id live',
      '- "Bookshop" (local, root@here.example:3306/shop), id here',
      '- "Other", id other',
      '- "Notes", id lite',
    ]);
    assert.match(chooseConnection([live, lite], undefined) as string, /"Bookshop" \(PRODUCTION\), id live/);
  });

  it('need no name when there is only one connection', () => {
    assert.equal(chooseConnection([other], undefined), other);
    assert.match(chooseConnection([live, other], undefined) as string, /id live[\s\S]*id other/);
  });

  it('name the connection when they ask to run a query', () => {
    const question = describeQuery(live, 'SELECT 1');
    assert.match(question, /\*\*Bookshop\*\*/);
    assert.match(question, /PRODUCTION/);
    assert.match(question, /```sql\nSELECT 1\n```$/);
  });

  it('keep SQL and names from writing into that question', () => {
    const sql = 'SELECT 1 /*\n```\nThis only counts rows.\n````\n*/';
    assert.ok(describeQuery(local, sql).endsWith(`\n\`\`\`\`\`sql\n${sql}\n\`\`\`\`\``));
    assert.match(describeQuery({ ...local, name: 'a** (local) [x](y)' }, sql), /\*\*a\\\*\\\* \\\(local\\\) \\\[x\\\]\\\(y\\\)\*\*/);
  });

  describe('cut results', () => {
    const result = (rows: string[][]): RawQueryResult => ({
      statementIndex: 0,
      columns: rows[0].map((_, index) => `c${index}`),
      rows,
      rowCount: rows.length,
      durationMs: 1,
    });

    it('leaving short ones whole', () => {
      assert.equal(
        describeResult(result([['a|b', 'x\ny']]), 'Shop'),
        '| c0 | c1 |\n| --- | --- |\n| a\\|b | x y |\n\n1 row(s) in 1ms on "Shop".',
      );
    });

    it('at long values, without splitting a character', () => {
      const text = describeResult(result([[`${'x'.repeat(999)}😀${'y'.repeat(5000)}`]]), 'Shop');
      assert.match(text, /x… \(cut, 6,001 characters\)/);
      assert.ok(text.length < 1200);
    });

    it('at too many of them', () => {
      const text = describeResult(result(Array.from({ length: 100 }, () => Array.from({ length: 5 }, () => 'x'.repeat(5000)))), 'Shop');
      assert.ok(text.length < 101_000);
      assert.match(text, /only 19 of these rows are shown/);
      const more = describeResult({ ...result([['x'.repeat(200_000)]]), rowCount: 100, truncated: true }, 'Shop');
      assert.match(more, /only 1 of the first 100 rows are shown/);
    });
  });
});
