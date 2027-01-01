import { strict as assert } from 'assert';
import { baseType, describeRow, fromScalar, sameAsShown, shortestFloat, toScalar } from '../src/db/valueCodec';
import { sqlLiteral } from '../src/sql/literals';

describe('value codec', () => {
  it('never rounds big integers', () => {
    assert.equal(toScalar(42n), 42);
    assert.equal(toScalar(9007199254740993n), '9007199254740993');
    assert.equal(toScalar('9007199254740993'), '9007199254740993');
  });

  it('spells infinities out, which JSON cannot hold', () => {
    assert.equal(toScalar(Infinity), 'Infinity');
    assert.equal(toScalar(-Infinity), '-Infinity');
  });

  it('keeps columns whose name every object already has', () => {
    const names = ['constructor', '__proto__'];
    const { values, binary } = describeRow(names.map((name) => ({ name })), ['a', new Uint8Array([1])]);
    assert.deepEqual(Object.entries(values), [['constructor', 'a'], ['__proto__', '0x01']]);
    assert.deepEqual(binary, ['__proto__']);
  });

  it('round-trips bytes through hex', () => {
    const bytes = new Uint8Array([0, 0xde, 0xad]);
    assert.equal(toScalar(bytes), '0x00dead');
    assert.deepEqual(fromScalar('0x00dead', true), bytes);
    assert.equal(fromScalar('0x00dead', false), '0x00dead', 'text that looks like hex stays text');
    assert.equal(fromScalar('hello', true), 'hello');
    assert.equal(fromScalar(null, true), null);
  });

  it('undoes FLOAT widening', () => {
    assert.equal(shortestFloat(1.100000023841858), 1.1);
    assert.equal(shortestFloat(0), 0);
    assert.equal(shortestFloat(-123456.7890625), -123456.79);
  });

  it('reads the base type, ignoring enum members', () => {
    assert.equal(baseType('int(11) unsigned'), 'int');
    assert.equal(baseType("enum('int','point')"), 'enum');
    assert.equal(baseType('DOUBLE PRECISION'), 'double');
    assert.equal(baseType(''), '');
  });

  it('compares against what was shown, with NULL distinct from text', () => {
    assert.equal(sameAsShown(1n, 1), true);
    assert.equal(sameAsShown('1.10', '1.10'), true);
    assert.equal(sameAsShown(null, 'null'), false);
    assert.equal(sameAsShown('', null), false);
    assert.equal(sameAsShown(new Uint8Array([1]), '0x01'), true);
  });
});

describe('sqlLiteral', () => {
  it('writes values each dialect reads back unchanged', () => {
    assert.equal(sqlLiteral("O'Neil \\ x", 'mysql'), "'O''Neil \\\\ x'");
    assert.equal(sqlLiteral("O'Neil \\ x", 'sqlite'), "'O''Neil \\ x'");
    assert.equal(sqlLiteral(9007199254740993n, 'mysql'), '9007199254740993');
    assert.equal(sqlLiteral(new Uint8Array([0xde, 0xad]), 'mysql'), '0xdead');
    assert.equal(sqlLiteral(new Uint8Array([0xde, 0xad]), 'sqlite'), "X'dead'");
    assert.equal(sqlLiteral(new Uint8Array(), 'mysql'), "''");
    assert.equal(sqlLiteral(null, 'mysql'), 'NULL');
  });
});
