import { strict as assert } from 'assert';
import { compareNumbers, totalsOf } from '../media/numbers';

describe('compareNumbers', () => {
  const sorted = (values: Array<string | number>) => [...values].sort((a, b) => compareNumbers(a, b)!);

  it('orders very small and very large numbers by size', () => {
    assert.deepEqual(sorted([20, 0.5, 1e-7, '3e-9', '1.5E+3']), ['3e-9', 1e-7, 0.5, 20, '1.5E+3']);
  });

  it('tells integers apart that round to the same number', () => {
    assert.deepEqual(sorted(['-9007199254740993', '-9007199254740994', '9007199254740993', '9007199254740992']), [
      '-9007199254740994',
      '-9007199254740993',
      '9007199254740992',
      '9007199254740993',
    ]);
    assert.equal(compareNumbers('1.50', 1.5), 0);
  });

  it('takes text for text, also when it looks like a huge exponent', () => {
    assert.equal(compareNumbers('abc', 1), undefined);
    assert.equal(compareNumbers('', 1), undefined);
    assert.equal(compareNumbers('0e462097431906509019562988736854', '0e1'), undefined);
  });
});

describe('totalsOf', () => {
  it('keeps every digit of big integers', () => {
    assert.deepEqual(totalsOf(['9007199254740993']), {
      sum: '9007199254740993',
      average: '9007199254740993',
      min: '9007199254740993',
      max: '9007199254740993',
    });
    assert.equal(totalsOf(['18446744073709551615', 1])?.sum, '18446744073709551616');
  });

  it('keeps the decimals of the column', () => {
    assert.deepEqual(totalsOf(['0.0012', '10.5000', '-2.0000']), {
      sum: '8.5012',
      average: '2.8337',
      min: '-2.0000',
      max: '10.5000',
    });
  });

  it('gives averages of integers two decimals, unless they are whole', () => {
    assert.equal(totalsOf([1, 2])?.average, '1.50');
    assert.equal(totalsOf([1, 1, 3])?.average, '1.67');
    assert.equal(totalsOf([-1, -1, -3])?.average, '-1.67');
    assert.equal(totalsOf([1, 3])?.average, '2');
  });

  it('does not add digits a double never had', () => {
    assert.equal(totalsOf([0.1, 0.2])?.sum, '0.3');
    assert.deepEqual(totalsOf([1e-300, 2.5]), { sum: '2.5', average: '1.25', min: '1e-300', max: '2.5' });
  });

  it('leaves out what is not a number', () => {
    assert.equal(totalsOf([null, '', 'n/a']), undefined);
    assert.equal(totalsOf([null, 4, 'n/a'])?.sum, '4');
  });
});
