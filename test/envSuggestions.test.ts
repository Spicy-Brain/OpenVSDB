import { strict as assert } from 'assert';
import type { Memento } from 'vscode';
import { createFile } from './helpers/explorer';
import { EnvSuggestions } from '../src/laravel/envSuggestions';
import { ConnectionStore } from '../src/state/connectionStore';

describe('EnvSuggestions', () => {
  let suggestions: EnvSuggestions;

  beforeEach(() => {
    suggestions = new EnvSuggestions({} as Memento, {} as ConnectionStore);
  });
  afterEach(() => suggestions.dispose());

  // They can arrive in any order, and none is enough on its own.
  for (const file of ['.env', 'artisan', 'database/database.sqlite']) {
    it(`looks again when ${file} appears`, async () => {
      let looks = 0;
      const looked = new Promise<void>((resolve) => {
        suggestions.onDidChange(() => {
          looks += 1;
          resolve();
        });
      });
      createFile(`/project/${file}`);
      createFile(`/project/${file}`);
      await looked;
      assert.equal(looks, 1, 'files that arrive together are looked at once');
    });
  }
});
