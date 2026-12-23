import { strict as assert } from 'assert';
import { toSshEndpoint } from '../src/api';
import type { MySqlConnectionMeta, SqliteConnectionMeta } from '../src/types';

describe('OpenVSDB SSH API mapping', () => {
  const mysql: MySqlConnectionMeta = {
    id: 'database-1',
    type: 'mysql',
    name: 'Production database',
    host: 'db.internal',
    port: 3306,
    user: 'db-user',
    database: 'app',
    environment: 'prod',
    sshTunnel: {
      enabled: true,
      host: 'bastion.example.com',
      port: 2222,
      user: 'deploy',
      authMethod: 'key',
      keyPath: '~/.ssh/id_deploy',
    },
  };

  it('returns only SSH metadata, never database credentials', () => {
    assert.deepEqual(toSshEndpoint(mysql), {
      id: 'database-1',
      name: 'Production database',
      host: 'bastion.example.com',
      port: 2222,
      user: 'deploy',
      authMethod: 'key',
      keyPath: '~/.ssh/id_deploy',
      environment: 'prod',
    });
  });

  it('skips connections without an enabled SSH tunnel', () => {
    assert.equal(toSshEndpoint({ ...mysql, sshTunnel: { ...mysql.sshTunnel!, enabled: false } }), undefined);
    const sqlite: SqliteConnectionMeta = { id: 'local', type: 'sqlite', name: 'SQLite', filePath: 'db.sqlite' };
    assert.equal(toSshEndpoint(sqlite), undefined);
  });

  it('normalizes a missing legacy SSH port to 22', () => {
    const connection = { ...mysql, sshTunnel: { ...mysql.sshTunnel!, port: 0 } };
    assert.equal(toSshEndpoint(connection)?.port, 22);
  });
});
