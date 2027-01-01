import { strict as assert } from 'assert';
import type { ExtensionContext } from 'vscode';
import { losesPassword, passwordHint, sshSecretHint } from '../media/secretHints';
import { testConnection } from '../src/db/testConnection';
import { normalizeConnectionInput } from '../src/state/connectionInput';
import { ConnectionStore, applyMove, applyOrder } from '../src/state/connectionStore';
import { MySqlConnectionInput, MySqlConnectionMeta, SshTunnelOptions } from '../src/types';
import { TestSshServer, fakeTrust, startSshServer } from './helpers/sshServer';

interface Item {
  id: string;
  folderId?: string;
}

function items(...ids: string[]): Item[] {
  return ids.map((id) => ({ id }));
}

function ids(list: Item[]): string[] {
  return list.map((item) => item.id);
}

describe('applyOrder', () => {
  it('reorders items to match the requested id order', () => {
    const result = applyOrder(items('a', 'b', 'c'), ['c', 'a', 'b']);
    assert.deepEqual(ids(result), ['c', 'a', 'b']);
  });

  it('is a no-op when the order already matches', () => {
    const result = applyOrder(items('a', 'b', 'c'), ['a', 'b', 'c']);
    assert.deepEqual(ids(result), ['a', 'b', 'c']);
  });

  it('preserves the original object references', () => {
    const source = items('a', 'b');
    const result = applyOrder(source, ['b', 'a']);
    assert.equal(result[0], source[1]);
    assert.equal(result[1], source[0]);
  });

  it('ignores ids that are not present (e.g. removed in another window)', () => {
    const result = applyOrder(items('a', 'b'), ['b', 'ghost', 'a']);
    assert.deepEqual(ids(result), ['b', 'a']);
  });

  it('appends items missing from the order, keeping their relative order', () => {
    // Only 'c' was named; 'a' and 'b' were added elsewhere and must survive.
    const result = applyOrder(items('a', 'b', 'c'), ['c']);
    assert.deepEqual(ids(result), ['c', 'a', 'b']);
  });

  it('returns the original order when the requested order is empty', () => {
    const result = applyOrder(items('a', 'b', 'c'), []);
    assert.deepEqual(ids(result), ['a', 'b', 'c']);
  });

  it('handles an empty item list', () => {
    assert.deepEqual(applyOrder(items(), ['a']), []);
  });

  it('drops duplicate ids after the first occurrence', () => {
    const result = applyOrder(items('a', 'b'), ['a', 'a', 'b']);
    assert.deepEqual(ids(result), ['a', 'b']);
  });
});

describe('applyMove', () => {
  it('reorders and assigns the moved item to the folder', () => {
    const result = applyMove(items('a', 'b', 'c'), 'c', 'f1', ['c', 'a', 'b']);
    assert.deepEqual(ids(result), ['c', 'a', 'b']);
    assert.equal(result[0].folderId, 'f1');
    assert.equal(result[1].folderId, undefined);
  });

  it('moves an item back to the top level with null', () => {
    const source: Item[] = [
      { id: 'a', folderId: 'f1' },
      { id: 'b', folderId: 'f1' },
    ];
    const result = applyMove(source, 'a', null, ['b', 'a']);
    assert.deepEqual(ids(result), ['b', 'a']);
    assert.equal(result[1].folderId, undefined);
    assert.equal(result[0].folderId, 'f1');
  });

  it('leaves other items untouched (same references)', () => {
    const source = items('a', 'b');
    const result = applyMove(source, 'a', 'f1', ['a', 'b']);
    assert.equal(result[1], source[1]);
    assert.notEqual(result[0], source[0]);
  });
});

/** A store on state and secrets in memory; both are there to be looked at and changed. */
function memoryStore() {
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const context = {
    globalState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => void state.set(key, value),
      setKeysForSync: () => undefined,
    },
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
    },
  };
  return { store: new ConnectionStore(context as unknown as ExtensionContext), state, secrets };
}

const tunnel = (changes: Partial<SshTunnelOptions> = {}): SshTunnelOptions => ({
  enabled: true,
  host: 'bastion',
  port: 22,
  user: 'deploy',
  authMethod: 'password',
  ...changes,
});
const input = (sshTunnel: SshTunnelOptions | undefined, changes: Partial<MySqlConnectionInput> = {}): MySqlConnectionInput => ({
  type: 'mysql',
  name: 'Shop',
  host: 'db',
  port: 3306,
  user: 'root',
  database: 'shop',
  sshTunnel,
  ...changes,
});

describe('MySQL passwords', () => {
  const server = (changes: Partial<MySqlConnectionInput> = {}) => input(undefined, changes);
  /** Save with a password, change the server with the field left empty, and see what is still there. */
  const kept = async (before: MySqlConnectionInput, after: MySqlConnectionInput) => {
    const { store } = memoryStore();
    const { id } = await store.upsertConnection({ ...before, password: 'secret' });
    await store.upsertConnection({ ...after, id });
    return store.getMySqlPassword(id, after);
  };
  const off = tunnel({ enabled: false });

  it('are kept for the same server', async () => {
    assert.equal(await kept(server(), server()), 'secret');
    const renamed = server({ host: 'DB', name: 'Other', user: 'app', database: 'other' });
    assert.equal(await kept(server(), renamed), 'secret');
    assert.equal(await kept(server(), { ...server(), sshTunnel: off }), 'secret', 'the tunnel is off');
    assert.equal(await kept(input(tunnel()), input(tunnel({ user: 'root' }))), 'secret');
  });

  it('never go to a server they were not entered for', async () => {
    assert.equal(await kept(server(), server({ host: 'other' })), undefined);
    assert.equal(await kept(server(), server({ port: 3307 })), undefined);
    assert.equal(await kept(server(), input(tunnel())), undefined, 'its host is another one behind a tunnel');
    assert.equal(await kept(input(tunnel()), input(tunnel({ host: 'other' }))), undefined);
    assert.equal(await kept(server(), server({ clearPassword: true })), undefined);
  });

  it('are announced as kept in the form only when they are', async () => {
    const settings = [
      server(),
      server({ host: 'DB' }),
      server({ host: 'other' }),
      server({ port: 3307 }),
      input(tunnel()),
      input(off),
      input(tunnel({ host: 'other' })),
      input(tunnel({ port: 2222 })),
    ];
    for (const before of settings) {
      for (const after of settings) {
        const isKept = (await kept(before, after)) !== undefined;
        const hint = isKept ? 'Unchanged' : 'Enter it again for this server';
        assert.equal(passwordHint(before, after), hint, JSON.stringify([before, after]));
        assert.equal(losesPassword(before, after), !isKept);
      }
    }
    assert.equal(passwordHint(undefined, server()), '');
    assert.equal(losesPassword(undefined, server()), false);
  });

  it('are replaced by one that is entered', async () => {
    const { store } = memoryStore();
    const { id } = await store.upsertConnection(server({ password: 'secret' }));
    await store.upsertConnection(server({ id, host: 'other', password: 'new' }));
    assert.equal(await store.getMySqlPassword(id, server({ host: 'other' })), 'new');
    assert.equal(await store.getMySqlPassword(id, server()), undefined);
  });

  it('do not follow a connection that Settings Sync changed', async () => {
    const { store, state } = memoryStore();
    const saved = await store.upsertConnection(server({ password: 'secret' }));
    const moved = { ...saved, host: 'other' } as MySqlConnectionMeta;
    state.set('dbExplorer.connections', [moved]);
    assert.equal(await store.getMySqlPassword(saved.id, moved), undefined);
  });

  it('from version 0.2 work, and belong to the server they were saved with', async () => {
    const old = async () => {
      const memory = memoryStore();
      const { id } = await memory.store.upsertConnection(server());
      memory.secrets.set(`dbExplorer.mysql.password.${id}`, 'openvsdb:["a');
      return { ...memory, id };
    };
    const edited = await old();
    await edited.store.upsertConnection(server({ id: edited.id, host: 'other' }));
    assert.equal(await edited.store.getMySqlPassword(edited.id, server({ host: 'other' })), undefined);

    const used = await old();
    assert.equal(await used.store.getMySqlPassword(used.id, server({ host: 'other' })), undefined);
    assert.equal(await used.store.getMySqlPassword(used.id, server()), 'openvsdb:["a');
    used.state.set('dbExplorer.connections', [server({ id: used.id, host: 'other' })]);
    assert.equal(await used.store.getMySqlPassword(used.id, server({ host: 'other' })), undefined);

    const renamed = await old();
    await renamed.store.upsertConnection(server({ id: renamed.id, name: 'Other' }));
    assert.equal(await renamed.store.getMySqlPassword(renamed.id, server()), 'openvsdb:["a');
  });
});

describe('SSH secrets', () => {
  /** Save a tunnel with a secret, change it with the field left empty, and see what is still there. */
  const kept = async (before: SshTunnelOptions, after: SshTunnelOptions | undefined, changes = {}) => {
    const { store } = memoryStore();
    const { id } = await store.upsertConnection(input(before, { sshPassword: 'secret' }));
    await store.upsertConnection(input(after, { id, ...changes }));
    return store.getSshSecret(id, after);
  };

  it('are kept while they are for the same login or key', async () => {
    assert.equal(await kept(tunnel(), tunnel()), 'secret');
    assert.equal(await kept(tunnel(), tunnel({ host: 'BASTION' })), 'secret');
    // A passphrase never leaves this machine, so only the key matters.
    const key = tunnel({ authMethod: 'key', keyPath: '~/.ssh/id' });
    assert.equal(await kept(key, { ...key, host: 'other' }), 'secret');
  });

  it('never go to a server they were not entered for', async () => {
    assert.equal(await kept(tunnel(), tunnel({ host: 'other' })), undefined);
    assert.equal(await kept(tunnel(), tunnel({ port: 2222 })), undefined);
    assert.equal(await kept(tunnel(), tunnel({ user: 'root' })), undefined);
    const key = tunnel({ authMethod: 'key', keyPath: '~/.ssh/id' });
    assert.equal(await kept(key, tunnel()), undefined, 'a passphrase is not a password');
    assert.equal(await kept(key, { ...key, keyPath: '~/.ssh/other' }), undefined);
    assert.equal(await kept(tunnel(), tunnel(), { clearSshPassword: true }), undefined);
  });

  it('are announced as kept in the form only when they are', async () => {
    const key = tunnel({ authMethod: 'key', keyPath: '~/.ssh/id' });
    const settings = [
      tunnel(),
      tunnel({ enabled: false }),
      tunnel({ host: 'BASTION' }),
      tunnel({ host: 'other' }),
      tunnel({ port: 2222 }),
      tunnel({ user: 'root' }),
      key,
      { ...key, host: 'other' },
      { ...key, keyPath: '~/.ssh/other' },
      tunnel({ authMethod: 'agent' }),
    ];
    for (const before of settings) {
      for (const after of settings) {
        const isKept = (await kept(before, after)) !== undefined;
        assert.equal(sshSecretHint(before, after) === 'Unchanged', isKept, JSON.stringify([before, after]));
      }
    }
    assert.equal(sshSecretHint(tunnel(), tunnel({ port: 2222 })), 'Enter it again for this server');
    assert.equal(sshSecretHint(tunnel(), key), 'Enter it if the key has one');
    assert.equal(sshSecretHint(tunnel({ host: '' }), tunnel()), '', 'there was no tunnel before');
    assert.equal(sshSecretHint(undefined, tunnel()), '');
  });

  it('survive switching the tunnel off, for that server only', async () => {
    const { store } = memoryStore();
    const { id } = await store.upsertConnection(input(tunnel(), { sshPassword: 'secret' }));
    await store.upsertConnection(input(tunnel({ enabled: false }), { id }));
    assert.equal(await store.getSshSecret(id, tunnel()), 'secret');
    await store.upsertConnection(input(tunnel({ host: 'other' }), { id }));
    assert.equal(await store.getSshSecret(id, tunnel({ host: 'other' })), undefined);
    assert.equal(await store.getSshSecret(id, tunnel()), undefined, 'not kept once it is of no use');
  });

  it('do not follow a connection that Settings Sync changed', async () => {
    const { store, state } = memoryStore();
    const saved = (await store.upsertConnection(input(tunnel(), { sshPassword: 'secret' }))) as MySqlConnectionMeta;
    state.set('dbExplorer.connections', [{ ...saved, sshTunnel: tunnel({ host: 'other' }) }]);
    assert.equal(await store.getSshSecret(saved.id, tunnel({ host: 'other' })), undefined);
  });

  it('from version 0.2 work, and belong to the tunnel they were saved with', async () => {
    const old = async () => {
      const memory = memoryStore();
      const { id } = await memory.store.upsertConnection(input(tunnel()));
      memory.secrets.set(`dbExplorer.ssh.secret.${id}`, 'secret');
      return { ...memory, id };
    };
    const edited = await old();
    await edited.store.upsertConnection(input(tunnel({ host: 'other' }), { id: edited.id }));
    assert.equal(await edited.store.getSshSecret(edited.id, tunnel({ host: 'other' })), undefined);

    const used = await old();
    assert.equal(await used.store.getSshSecret(used.id, tunnel({ host: 'other' })), undefined);
    assert.equal(await used.store.getSshSecret(used.id, tunnel()), 'secret');
    used.state.set('dbExplorer.connections', [{ ...input(tunnel({ host: 'other' })), id: used.id }]);
    assert.equal(await used.store.getSshSecret(used.id, tunnel({ host: 'other' })), undefined);
  });
});

describe('testing a connection', () => {
  let ssh: TestSshServer;
  before(async () => {
    ssh = await startSshServer(0, 0, { refuse: true });
  });
  after(() => ssh.close());

  it('sends a stored SSH password only where saving would', async () => {
    const { store } = memoryStore();
    const trust = fakeTrust(true);
    const { id } = await store.upsertConnection(input(tunnel(), { sshPassword: 'for the bastion' }));
    await testConnection(input(ssh.options, { id }), trust, store);
    await store.upsertConnection(input(ssh.options, { id, sshPassword: 'for this one' }));
    const result = await testConnection(input(ssh.options, { id }), trust, store);
    await testConnection(input(ssh.options, { id, clearSshPassword: true }), trust, store);

    assert.deepEqual(ssh.passwords, ['for this one']);
    assert.match(result.message, /SSH server could not reach db:3306/);
  });

  it('does not use a stored password that is about to be cleared', async () => {
    const asked: string[] = [];
    const secrets = {
      getMySqlPassword: async (id: string) => void asked.push(id),
      getSshSecret: async () => undefined,
    } as unknown as ConnectionStore;
    const closed = { host: '127.0.0.1', port: 1 };
    await testConnection(input(undefined, { ...closed, id: 'cleared', clearPassword: true }), fakeTrust(false), secrets);
    await testConnection(input(undefined, { ...closed, id: 'kept' }), fakeTrust(false), secrets);
    assert.deepEqual(asked, ['kept']);
  });

  it('refuses what cannot be saved, except for a missing name', async () => {
    const attempt = async (changes: Partial<MySqlConnectionInput>) =>
      (await testConnection(input(undefined, { host: '127.0.0.1', port: 1, ...changes }), fakeTrust(false), memoryStore().store)).message;
    assert.equal(await attempt({ host: ' ' }), 'MySQL host is required.');
    assert.match(await attempt({ name: '' }), /refused the connection/);
  });
});

describe('normalizeConnectionInput', () => {
  it('keeps SSL and SSH settings that are switched off', () => {
    const ssl = { enabled: false, rejectUnauthorized: true, caPath: '/ca.pem' };
    const off = tunnel({ enabled: false, authMethod: 'key', keyPath: ' ~/.ssh/id ' });
    const normalized = normalizeConnectionInput(input(off, { ssl }), 'add') as MySqlConnectionInput;
    assert.deepEqual(normalized.ssl, ssl);
    assert.deepEqual(normalized.sshTunnel, { ...off, keyPath: '~/.ssh/id' });
  });

  it('checks SSH settings only while the tunnel is on', () => {
    const empty = tunnel({ host: '', user: '' });
    assert.throws(() => normalizeConnectionInput(input(empty), 'add'), /SSH host is required/);
    normalizeConnectionInput(input({ ...empty, enabled: false }), 'add');
  });
});
