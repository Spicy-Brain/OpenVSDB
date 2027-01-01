import { strict as assert } from 'assert';
import './helpers/vscode';
import { toResultView } from '../src/console/resultsPanel';
import { RawQueryResult } from '../src/types';

describe('toResultView', () => {
  const numericOf = (given: Pick<RawQueryResult, 'columns' | 'rows' | 'numeric'>) => {
    const result = { statementIndex: 0, rowCount: given.rows.length, durationMs: 1, ...given };
    return toResultView({ sql: 'SELECT 1', result }).numeric;
  };

  it('takes the word of the driver for which columns hold numbers', () => {
    assert.deepEqual(
      numericOf({ columns: ['total', 'year'], rows: [['12.50', 2026]], numeric: [true, false] }),
      [true, false],
    );
  });

  it('goes by the values when the driver cannot tell', () => {
    assert.deepEqual(
      numericOf({
        columns: ['count', 'big', 'average', 'name', 'mixed', 'nothing'],
        rows: [
          [1, 2n, null, 'a', 1, null],
          [2, 3n, 0.5, 'b', 'one', null],
        ],
      }),
      [true, true, true, false, false, false],
    );
    assert.deepEqual(numericOf({ columns: ['count'], rows: [] }), [false]);
  });
});
