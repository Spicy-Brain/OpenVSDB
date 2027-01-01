import { strict as assert } from 'assert';
import type { Memento, Uri } from 'vscode';
import { DocumentBindings } from '../src/console/documentBindings';

function memento(): Memento {
  const values = new Map<string, unknown>();
  return {
    keys: () => [...values.keys()],
    get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
    update: async (key: string, value: unknown) => void values.set(key, value),
  } as Memento;
}

const uri = (text: string) => ({ toString: () => text }) as Uri;

describe('DocumentBindings', () => {
  it('remembers files, and untitled documents that come back with the same text', async () => {
    const state = memento();
    const texts: Record<string, string> = {
      'untitled:Untitled-1': 'SELECT 1',
      'untitled:Untitled-2': 'DELETE FROM users',
      'untitled:Untitled-3': '',
    };
    const bindings = new DocumentBindings(state, (open) => texts[open]);
    await bindings.set(uri('file:///a.sql'), 'c1');
    await bindings.set(uri('untitled:Untitled-1'), 'c1');
    await bindings.set(uri('untitled:Untitled-2'), 'prod');
    await bindings.set(uri('untitled:Untitled-3'), 'prod');

    const restored = new DocumentBindings(state, (open) => texts[open]);
    assert.equal(restored.get(uri('file:///a.sql')), 'c1');
    assert.equal(restored.get(uri('untitled:Untitled-1')), undefined, 'not seen yet');
    // Something else is saved before every document was shown again.
    await restored.set(uri('file:///b.sql'), 'c2');
    restored.documentOpened(uri('untitled:Untitled-1'), 'SELECT 1');
    assert.equal(restored.get(uri('untitled:Untitled-1')), 'c1');
    // The names are used again, for something else.
    restored.documentOpened(uri('untitled:Untitled-2'), 'SELECT 2');
    restored.documentOpened(uri('untitled:Untitled-3'), '');
    assert.equal(restored.get(uri('untitled:Untitled-2')), undefined);
    assert.equal(restored.get(uri('untitled:Untitled-3')), undefined);

    const again = new DocumentBindings(state, (open) => texts[open]);
    again.documentOpened(uri('untitled:Untitled-1'), 'SELECT 1');
    assert.equal(again.get(uri('untitled:Untitled-1')), 'c1', 'survived a save from before it was shown');
  });

  it('knows an untitled document by its latest text', async () => {
    const state = memento();
    let text = 'SELECT';
    const bindings = new DocumentBindings(state, () => text);
    await bindings.set(uri('untitled:Untitled-1'), 'c1');
    text = 'SELECT 1';
    bindings.textChanged(uri('untitled:Untitled-1'));
    // Quitting right after typing: what is saved later is lost.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const restore = () => {
      const restored = new DocumentBindings(state, () => text);
      restored.documentOpened(uri('untitled:Untitled-1'), text);
      return restored.get(uri('untitled:Untitled-1'));
    };
    assert.equal(restore(), 'c1');

    text = 'SELECT 12';
    bindings.textChanged(uri('untitled:Untitled-1'));
    bindings.dispose();
    assert.equal(restore(), 'c1');
  });

  it('takes over what 0.2.0 saved of untitled documents that are open', async () => {
    const state = memento();
    await state.update('openvsdb.sqlDocumentConnections', {
      'file:///a.sql': 'c1',
      'untitled:Untitled-1': 'c1',
      'untitled:Untitled-2': 'c1',
      'untitled:Untitled-3': 'c1',
    });
    const texts: Record<string, string> = { 'untitled:Untitled-1': 'SELECT 1', 'untitled:Untitled-2': '' };
    const bindings = new DocumentBindings(state, (open) => texts[open]);
    bindings.documentOpened(uri('untitled:Untitled-1'), 'SELECT 1');
    bindings.documentOpened(uri('untitled:Untitled-3'), 'opened later');
    assert.deepEqual(bindings.uris(), ['file:///a.sql', 'untitled:Untitled-1']);
  });

  it('forgets a removed connection everywhere', async () => {
    const state = memento();
    const bindings = new DocumentBindings(state, () => undefined);
    await bindings.set(uri('file:///a.sql'), 'c1');
    await bindings.set(uri('file:///b.sql'), 'c2');
    await bindings.deleteConnection('c1');
    assert.equal(new DocumentBindings(state, () => undefined).get(uri('file:///a.sql')), undefined);
    assert.equal(new DocumentBindings(state, () => undefined).get(uri('file:///b.sql')), 'c2');
  });
});
