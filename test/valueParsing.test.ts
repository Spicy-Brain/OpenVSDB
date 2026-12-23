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
    assert.equal(
      parseInputToScalar('12345678901234567890.123456789', column('decimal(40,9)')),
      '12345678901234567890.123456789',
    );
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

  it('clears a number or date to NULL when the column allows it', () => {
    assert.equal(parseInputToScalar('', column('int')), null);
    assert.equal(parseInputToScalar(' ', column('datetime')), null);
    assert.equal(parseInputToScalar('', column('int', { nullable: false })), '');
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
    assert.match(String(parseInputToScalar('now()', column('timestamp'))), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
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
