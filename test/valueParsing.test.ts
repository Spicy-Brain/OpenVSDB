import { strict as assert } from 'assert';
import { TypedColumn, isNumericColumn, isTextColumn, parseInputToScalar, scalarEquals } from '../media/valueParsing';

const column = (dataType: string, options: Partial<TypedColumn> = {}): TypedColumn => ({
  dataType,
  nullable: true,
  ...options,
});

describe('parseInputToScalar', () => {
  it('keeps text exactly as typed', () => {
    assert.equal(parseInputToScalar('  padded ', column('varchar(255)')), '  padded ');
    assert.equal(parseInputToScalar('', column('text')), '');
    assert.equal(parseInputToScalar('007', column('char(3)')), '007');
    assert.equal(parseInputToScalar('now()', column('text')), 'now()');
  });

  it('takes only an exact NULL for no value', () => {
    assert.equal(parseInputToScalar('NULL', column('text')), null);
    assert.equal(parseInputToScalar('Null', column('text')), 'Null');
    assert.equal(parseInputToScalar('null', column('json')), 'null');
  });

  it('turns numbers into numbers when nothing is lost by it', () => {
    assert.equal(parseInputToScalar(' 42 ', column('int unsigned')), 42);
    assert.equal(parseInputToScalar('-1.5', column('double')), -1.5);
    assert.equal(parseInputToScalar('9007199254740993', column('bigint')), '9007199254740993');
    assert.equal(parseInputToScalar('0.10', column('decimal(10,2)')), '0.10');
    assert.equal(parseInputToScalar('9007199254740991', column('bigint')), 9007199254740991);
    assert.equal(
      parseInputToScalar('12345678901234567890.123456789', column('decimal(40,9)')),
      '12345678901234567890.123456789',
    );
  });

  it('keeps the digits of numbers JavaScript prints the same but holds as another one', () => {
    for (const digits of ['175928847299117060', '1234567890123456800', '-9007199254740992']) {
      assert.equal(parseInputToScalar(digits, column('bigint')), digits);
    }
  });

  it('leaves it to the database what NaN and Infinity mean', () => {
    assert.equal(parseInputToScalar('NaN', column('double')), 'NaN');
    assert.equal(parseInputToScalar('-Infinity', column('double')), '-Infinity');
  });

  it('keeps a number a number in a column without a type', () => {
    assert.equal(parseInputToScalar('6', column(''), 5), 6);
    assert.equal(parseInputToScalar('6', column(''), '5'), '6');
    assert.equal(parseInputToScalar('6', column('')), '6');
    assert.equal(parseInputToScalar('six', column('ANY'), 5), 'six');
    assert.equal(parseInputToScalar('6', column('BLOB', { isBinary: true }), 5), 6);
    assert.equal(parseInputToScalar('0x06', column('BLOB', { isBinary: true }), '0x05'), '0x06');
  });

  it('goes by the type, not by letters in its name', () => {
    assert.equal(isNumericColumn(column('point')), false);
    assert.equal(isNumericColumn(column('interval')), false);
    assert.equal(isNumericColumn(column("enum('int','float')")), false);
    assert.equal(isNumericColumn(column('INTEGER')), true);
    assert.equal(isNumericColumn(column('int8')), true);
    assert.equal(isTextColumn(column("enum('int')")), true);
    assert.equal(isTextColumn(column('')), true);
  });

  it('clears a number or date to NULL, which the database refuses where it is not allowed', () => {
    assert.equal(parseInputToScalar('', column('int')), null);
    assert.equal(parseInputToScalar(' ', column('datetime')), null);
    assert.equal(parseInputToScalar('', column('int', { nullable: false })), null);
    assert.equal(parseInputToScalar('', column('bit(1)', { nullable: false, isBinary: true })), null);
    assert.equal(parseInputToScalar('', column('blob', { nullable: false, isBinary: true })), '');
  });

  it('writes booleans and bits as numbers', () => {
    assert.equal(parseInputToScalar('true', column('tinyint(1)')), 1);
    assert.equal(parseInputToScalar('False', column('BOOLEAN')), 0);
    assert.equal(parseInputToScalar('1', column('bit(1)', { isBinary: true })), 1);
    assert.equal(parseInputToScalar('0x01', column('bit(1)', { isBinary: true })), '0x01');
  });

  it('expands now() to the part the column stores', () => {
    assert.match(String(parseInputToScalar('now()', column('date'))), /^\d{4}-\d\d-\d\d$/);
    assert.match(String(parseInputToScalar('NOW()', column('time(3)'))), /^\d\d:\d\d:\d\d$/);
    assert.match(String(parseInputToScalar('now()', column('datetime'))), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  });

  it('leaves now() in a TIMESTAMP to the database', () => {
    assert.equal(parseInputToScalar(' NOW() ', column('timestamp(6)')), 'now()');
  });
});

describe('scalarEquals', () => {
  it('compares by what is shown, but tells NULL from the text', () => {
    assert.equal(scalarEquals(5, '5'), true);
    assert.equal(scalarEquals(null, undefined), true);
    assert.equal(scalarEquals(null, 'null'), false);
    assert.equal(scalarEquals('', null), false);
  });
});
