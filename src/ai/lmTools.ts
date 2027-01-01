import * as vscode from 'vscode';
import { DatabaseClient } from '../db/client';
import { DbClientManager } from '../db/clientManager';
import { isReadOnlyStatement, splitStatements } from '../sql/statements';
import { matchName } from '../state/connectionLookup';
import { ConnectionStore } from '../state/connectionStore';
import { ConnectionMeta } from '../types';
import { toUserError } from '../userError';
import { chooseConnection, describeQuery, describeResult } from './toolText';

const QUERY_ROW_CAP = 100;
const QUERY_TIMEOUT_MS = 30_000;

/**
 * Language-model tools: Copilot/Claude chat in VS Code can list schemas,
 * describe tables, and run read-only queries against the user's connections.
 * Tool metadata (descriptions, input schemas) lives in package.json under
 * `contributes.languageModelTools`.
 */
export function registerLanguageModelTools(
  context: vscode.ExtensionContext,
  connectionStore: ConnectionStore,
  clientManager: DbClientManager,
): void {
  // Older hosts without the LM tools API just skip registration.
  if (!('lm' in vscode) || typeof vscode.lm.registerTool !== 'function') {
    return;
  }

  const resolve = async (nameOrId: string | undefined) =>
    chooseConnection(await connectionStore.listConnections(), nameOrId);

  /** The client, unless the user cancels first: a server that is away takes long to give up on. */
  const open = async ({ id }: ConnectionMeta, token: vscode.CancellationToken): Promise<DatabaseClient> => {
    let listening: vscode.Disposable | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      listening = token.onCancellationRequested(() => reject(new vscode.CancellationError()));
    });
    try {
      return await Promise.race([clientManager.getClient(id), cancelled]);
    } catch (error) {
      throw error instanceof vscode.CancellationError ? error : new Error(toUserError(error).message, { cause: error });
    } finally {
      listening?.dispose();
    }
  };

  context.subscriptions.push(
    vscode.lm.registerTool<{ connection?: string }>('openvsdb_listSchemas', {
      async invoke(options, token) {
        const resolved = await resolve(options.input.connection);
        if (typeof resolved === 'string') {
          return textResult(resolved);
        }

        const client = await open(resolved, token);
        const lines: string[] = [`Connection "${resolved.name}" (${resolved.type}):`];
        for (const schema of await client.listSchemas()) {
          const objects = await client.listObjects(schema);
          const tables = objects.filter((object) => object.type === 'table').map((object) => object.name);
          const views = objects.filter((object) => object.type === 'view').map((object) => object.name);
          lines.push(`- schema ${schema}: tables [${tables.join(', ')}]` + (views.length ? `, views [${views.join(', ')}]` : ''));
        }
        return textResult(lines.join('\n'));
      },
    }),

    vscode.lm.registerTool<{ connection?: string; schema?: string; table: string }>(
      'openvsdb_describeTable',
      {
        async invoke(options, token) {
          const resolved = await resolve(options.input.connection);
          if (typeof resolved === 'string') {
            return textResult(resolved);
          }

          const client = await open(resolved, token);
          const schema = options.input.schema ?? defaultSchema(resolved);
          const [object] = matchName(await client.listObjects(schema), options.input.table);
          if (!object) {
            return textResult(`No table or view named "${options.input.table}" in ${schema}.`);
          }
          const info = await client.getTableInfo(schema, object.name, object.type);

          const lines = [
            `${info.schema}.${info.name} (${info.objectType}) on "${resolved.name}":`,
            ...info.columns.map((column) => {
              const flags = [
                column.isPrimaryKey ? 'PK' : undefined,
                column.isUniqueKey && !column.isPrimaryKey ? 'UNIQUE' : undefined,
                column.isAutoIncrement ? 'AUTO_INCREMENT' : undefined,
                column.nullable ? 'NULL' : 'NOT NULL',
              ].filter(Boolean);
              return `- ${column.name}: ${column.dataType} ${flags.join(' ')}`;
            }),
          ];

          try {
            lines.push('', 'DDL:', await client.getDdl(info.schema, info.name, info.objectType));
          } catch {
            // DDL is best-effort; the column list already answers most questions.
          }

          return textResult(lines.join('\n'));
        },
      },
    ),

    vscode.lm.registerTool<{ connection?: string; sql: string }>('openvsdb_query', {
      async prepareInvocation(options) {
        const { connection, sql } = options.input;
        return {
          invocationMessage: 'Running read-only SQL query',
          confirmationMessages: {
            title: 'Run read-only query',
            message: new vscode.MarkdownString(describeQuery(await resolve(connection), sql)),
          },
        };
      },
      async invoke(options, token) {
        const resolved = await resolve(options.input.connection);
        if (typeof resolved === 'string') {
          return textResult(resolved);
        }

        const client = await open(resolved, token);
        const [statement] = splitStatements(options.input.sql, client.dialect);
        if (!statement || !isReadOnlyStatement(options.input.sql, client.dialect)) {
          return textResult(
            'Rejected: only a single read-only statement (SELECT / WITH…SELECT / EXPLAIN / SHOW / DESCRIBE) is allowed here.',
          );
        }

        // The check above can be wrong about SQL it has never seen, so the
        // database enforces the same rule on this session.
        const session = await client.openSession({ readOnly: true });
        const cancel = () => void session.cancel();
        const timer = setTimeout(cancel, QUERY_TIMEOUT_MS);
        const cancellation = token.onCancellationRequested(cancel);
        try {
          const [result] = await session.run(statement.sql, { maxRows: QUERY_ROW_CAP });
          return textResult(describeResult(result, resolved.name));
        } finally {
          clearTimeout(timer);
          cancellation.dispose();
          await session.dispose();
        }
      },
    }),
  );
}

function defaultSchema(connection: ConnectionMeta): string {
  return connection.type === 'mysql' ? connection.database : 'main';
}

function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}
