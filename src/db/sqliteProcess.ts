import { ChildProcess, fork } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RawValue } from '../types';
import type { HostReply, HostRequest, HostResult } from './sqliteHost';

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;

interface Pending {
  resolve(result: HostResult): void;
  reject(error: Error): void;
}

/** Client side of {@link file://./sqliteHost.ts}: one SQLite connection. */
export class SqliteProcess {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closedReason: Error | undefined;
  private inTransaction = false;
  private markClosed!: () => void;
  /** Resolves when the process is gone. */
  readonly closed = new Promise<void>((resolve) => {
    this.markClosed = resolve;
  });

  private constructor(private readonly child: ChildProcess) {
    child.on('message', (reply: HostReply) => this.settle(reply));
    child.on('error', (error) => this.close(error));
    child.on('exit', () => this.close(new Error('The SQLite process ended unexpectedly.')));
  }

  static async open(filePath: string, readOnly: boolean): Promise<SqliteProcess> {
    // SQLite creates missing files; a mistyped path should be an error instead
    // of a new, empty database.
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error(filePath ? `SQLite database file not found: ${filePath}` : 'SQLite database file is required.');
    }

    const host = new SqliteProcess(startHost());
    try {
      await host.call({ op: 'open', filePath, readOnly });
      return host;
    } catch (error) {
      host.close(error as Error);
      throw error;
    }
  }

  get transactionOpen(): boolean {
    return this.inTransaction;
  }

  isAlive(): boolean {
    return this.closedReason === undefined;
  }

  call(request: HostRequest): Promise<HostResult> {
    if (this.closedReason) {
      return Promise.reject(this.closedReason);
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.send({ id, request }, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  async rows(sql: string, params?: RawValue[]): Promise<RawValue[][]> {
    return (await this.call({ op: 'run', sql, params })).rows;
  }

  /** Stop at once. Running calls reject with `reason`; open work rolls back. */
  close(reason: Error): void {
    if (this.closedReason) {
      return;
    }
    this.closedReason = reason;
    this.inTransaction = false;
    this.child.kill('SIGKILL');
    for (const { reject } of this.pending.values()) {
      reject(reason);
    }
    this.pending.clear();
    this.markClosed();
  }

  private settle(reply: HostReply): void {
    const pending = this.pending.get(reply.id);
    this.pending.delete(reply.id);
    if (this.closedReason) {
      return;
    }
    this.inTransaction = reply.ok ? reply.result.transactionOpen : reply.transactionOpen;
    if (reply.ok) {
      pending?.resolve(reply.result);
    } else {
      pending?.reject(toError(reply));
    }
  }
}

function toError(reply: HostReply & { ok: false }): Error {
  const code = (reply.errcode ?? 0) & 0xff;
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) {
    return new Error(
      'The SQLite database is locked by another connection. Finish the open transaction (it may be in another query tab) and try again.',
    );
  }
  if (code === SQLITE_READONLY) {
    return new Error(`${capitalize(reply.message)}. This connection is read-only.`);
  }
  return new Error(reply.message);
}

function startHost(): ChildProcess {
  const bundled = path.join(__dirname, 'sqliteHost.js');
  // Unbundled (tests), the host is still TypeScript.
  const isBundled = fs.existsSync(bundled);
  const { NODE_OPTIONS: _ignored, ...env } = process.env;
  return fork(isBundled ? bundled : path.join(__dirname, 'sqliteHost.ts'), [], {
    execArgv: isBundled ? [] : ['--require', require.resolve('tsx/cjs')],
    // In VS Code the executable is Electron; this makes it behave as Node.
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
