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
  it('remembers files, and untitled documents that are still open', async () => {
    const state = memento();
    const bindings = new DocumentBindings(state, () => true);
    await bindings.set(uri('file:///a.sql'), 'c1');
    await bindings.set(uri('untitled:Untitled-1'), 'c1');
    await bindings.set(uri('untitled:Untitled-2'), 'c2');

    const restored = new DocumentBindings(state, (open) => open === 'untitled:Untitled-1');
    assert.equal(restored.get(uri('file:///a.sql')), 'c1');
    assert.equal(restored.get(uri('untitled:Untitled-1')), 'c1');
    assert.equal(restored.get(uri('untitled:Untitled-2')), undefined);
  });

  it('forgets a removed connection everywhere', async () => {
    const state = memento();
    const bindings = new DocumentBindings(state, () => true);
    await bindings.set(uri('file:///a.sql'), 'c1');
    await bindings.set(uri('file:///b.sql'), 'c2');
    await bindings.deleteConnection('c1');
    assert.equal(new DocumentBindings(state, () => true).get(uri('file:///a.sql')), undefined);
    assert.equal(new DocumentBindings(state, () => true).get(uri('file:///b.sql')), 'c2');
  });
});
