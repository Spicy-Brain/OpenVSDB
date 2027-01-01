import { strict as assert } from 'assert';
import { RunTarget, buildRunRequest } from '../src/console/runRequest';
import { SaveAsTracker } from '../src/console/saveAsTracker';
import { lineAt, splitStatements } from '../src/sql/statements';

describe('buildRunRequest', () => {
  const build = (script: string, what: 'document' | 'statement', target: RunTarget) =>
    buildRunRequest(script, splitStatements(script, 'mysql'), 'mysql', what, target).statements;
  const part = (script: string, text: string) => {
    const start = script.indexOf(text);
    return { start, end: start + text.length };
  };
  const script = 'SELECT 1;SELECT 2;\nSELECT 3;\nSELECT 4;';

  it('runs the statement of a lens, and no other', () => {
    const lens = (offset: number) => build(script, 'statement', { lens: offset }).map(({ sql }) => sql);
    assert.deepEqual(lens(0), ['SELECT 1']);
    assert.deepEqual(lens(9), ['SELECT 2'], 'right after the one before it');
    assert.deepEqual(lens(12), [], 'the text has changed since');
  });

  it('runs what is selected, wherever it is', () => {
    const selections = [part(script, 'SELECT 4'), part(script, 'SELECT 1;'), { start: 20, end: 20 }];
    for (const what of ['document', 'statement'] as const) {
      const statements = build(script, what, { selections, cursor: 20 });
      assert.deepEqual(statements.map(({ sql }) => sql), ['SELECT 1', 'SELECT 4']);
      assert.equal(lineAt(script, statements[1].start), 3, 'lines are those of the document');
    }
  });

  it('runs all of it, or the statement at the cursor', () => {
    const selections = [{ start: 20, end: 20 }];
    assert.equal(build(script, 'document', { selections, cursor: 20 }).length, 4);
    assert.deepEqual(build(script, 'statement', { selections, cursor: 20 }).map(({ sql }) => sql), ['SELECT 3']);
    assert.deepEqual(build('-- nothing', 'statement', { selections: [], cursor: 0 }), []);
  });

  it('runs nothing from a comment below the last statement', () => {
    const at = (text: string) => {
      const script = text.replace('|', '');
      return build(script, 'statement', { selections: [], cursor: text.indexOf('|') }).map(({ sql }) => sql.slice(0, 8));
    };
    for (const nothing of [
      'UPDATE a;\n\n-- SELECT * |FROM a;\n',
      'UPDATE a;\n\n/* SELECT *\n |FROM a; */',
      'UPDATE a;\n# one\n# two|',
      'UPDATE a\n-- SELECT |2',
      'UPDATE a;\n-- SELECT |2;\n;SELECT 3',
    ]) {
      assert.deepEqual(at(nothing), [], nothing);
    }
    for (const statement of [
      'UPDATE a; -- about |it',
      'UPDATE a;\n|',
      'UPDATE a;\n\n|\n-- SELECT 2;',
      'UPDATE a -- first |line\n  SET b = 1;',
      '-- about |it\nUPDATE a;',
      'SELECT 1;\n\n-- about |it\nUPDATE a;',
    ]) {
      assert.deepEqual(at(statement), ['UPDATE a'], statement);
    }
  });

  it('splits a selection with the delimiter that is in effect there', () => {
    const routines = 'SELECT 1;\nDELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 2; END$$\nDELIMITER ;\nSELECT 3;';
    const select = (text: string) =>
      build(routines, 'statement', { selections: [part(routines, text)], cursor: 0 }).map(({ sql }) => sql);
    assert.deepEqual(select('CREATE PROCEDURE p() BEGIN SELECT 2; END$$'), ['CREATE PROCEDURE p() BEGIN SELECT 2; END']);
    assert.deepEqual(select(routines), ['SELECT 1', 'CREATE PROCEDURE p() BEGIN SELECT 2; END', 'SELECT 3']);
    assert.deepEqual(select('DELIMITER ;\nSELECT 3;'), ['SELECT 3']);
  });
});

describe('SaveAsTracker', () => {
  const open = (texts: Record<string, string>) => Object.entries(texts).map(([uri, text]) => ({ uri, text }));

  it('follows a document that is saved under another name', () => {
    for (const text of ['SELECT 1', '']) {
      const tracker = new SaveAsTracker<string>();
      tracker.willSave('file:///new.sql', text, open({ 'untitled:Untitled-1': text, 'file:///other.sql': 'SELECT 2' }));
      tracker.didSave('file:///new.sql', `${text}\n`, open({ 'untitled:Untitled-1': '' }), 1000);
      assert.equal(tracker.targetOf('file:///other.sql', 1005), undefined);
      assert.equal(tracker.targetOf('untitled:Untitled-1', 1005), 'file:///new.sql');
      assert.equal(tracker.targetOf('untitled:Untitled-1', 1006), undefined, 'the name is free again');
    }
  });

  it('is not misled by a copy that happens to be open', () => {
    const tracker = new SaveAsTracker<string>();
    const texts = { 'file:///a.sql': 'SELECT 1', 'file:///twin.sql': 'SELECT 1' };
    assert.equal(tracker.targetOf('file:///a.sql', 0), undefined);
    tracker.willSave('file:///a.sql', 'SELECT 1', open(texts));
    tracker.didSave('file:///a.sql', 'SELECT 1', open(texts), 0);
    assert.equal(tracker.targetOf('file:///a.sql', 5), undefined, 'saved and closed under its own name');
    assert.equal(tracker.targetOf('file:///twin.sql', 60_000), undefined, 'closed much later');
  });
});
