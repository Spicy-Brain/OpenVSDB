import { strict as assert } from 'assert';
import { indentJson, restoreLineBreaks } from '../media/text';

describe('restoreLineBreaks', () => {
  it('leaves the line breaks of unchanged lines as they were', () => {
    assert.equal(restoreLineBreaks('a\r\nb\nc', 'a\nb\nc!'), 'a\r\nb\nc!');
    assert.equal(restoreLineBreaks('a\rb', 'a\nb!'), 'a\rb!');
    assert.equal(restoreLineBreaks('a\r\nb\nc\r\nd', 'a\nX\nc\nd'), 'a\r\nX\nc\r\nd');
  });

  it('uses the kind the text began with for new ones', () => {
    assert.equal(restoreLineBreaks('a\r\nb', 'a\nx\nb'), 'a\r\nx\r\nb');
    assert.equal(restoreLineBreaks('one line', 'two\nlines'), 'two\nlines');
  });

  it('can remove line breaks', () => {
    assert.equal(restoreLineBreaks('a\r\n\r\nb', 'a\nb'), 'a\r\nb');
    assert.equal(restoreLineBreaks('a\r\nb', 'ab'), 'ab');
    assert.equal(restoreLineBreaks('a\r\nb', ''), '');
  });
});

describe('indentJson', () => {
  it('changes nothing but the space between the parts', () => {
    assert.equal(
      indentJson('{"price": 10.00, "rate":1e400,"a":1, "a":2}'),
      '{\n  "price": 10.00,\n  "rate": 1e400,\n  "a": 1,\n  "a": 2\n}',
    );
  });

  it('leaves text alone, whatever is in it', () => {
    assert.equal(indentJson('["a, {b}: \\"c\\\\", ""]'), '[\n  "a, {b}: \\"c\\\\",\n  ""\n]');
  });

  it('matches JSON.stringify for plain values', () => {
    const value = { list: [1, [true, null], {}], empty: [], nested: { deep: { x: 'y' } } };
    assert.equal(indentJson(JSON.stringify(value)), JSON.stringify(value, null, 2));
    assert.equal(indentJson(' { "a" : [ ] } '), '{\n  "a": []\n}');
  });
});
