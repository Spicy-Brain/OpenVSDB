import { ChildProcess, fork } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RawValue } from '../types';
import type { HostReply, HostRequest, HostResult } from './sqliteHost';

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const CLOSE_TIMEOUT_MS = 1000;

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
  /** Resolves when this connection can no longer be used. */
  readonly closed = new Promise<void>((resolve) => {
    this.markClosed = resolve;
  });
  private readonly exited: Promise<void>;

  private constructor(
    private readonly child: ChildProcess,
    private readonly filePath: string,
    private readonly readOnly: boolean,
    private readonly fileId: string,
  ) {
    this.exited = new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    child.on('message', (reply: HostReply) => this.settle(reply));
    child.on('error', (error) => void this.close(error));
    child.on('exit', () => void this.close(new Error('The SQLite process ended unexpectedly.')));
  }

  static async open(filePath: string, readOnly: boolean): Promise<SqliteProcess> {
    // SQLite creates missing files; a mistyped path should be an error instead
    // of a new, empty database.
    const fileId = filePath && identify(filePath);
    if (!fileId) {
      throw new Error(filePath ? `SQLite database file not found: ${filePath}` : 'SQLite database file is required.');
    }

    const host = new SqliteProcess(startHost(), filePath, readOnly, fileId);
    try {
      await host.call({ op: 'open', filePath, readOnly });
      return host;
    } catch (error) {
      void host.close(error as Error);
      throw error;
    }
  }

  get transactionOpen(): boolean {
    return this.inTransaction;
  }

  /**
   * Also false once another file took the place of the one that is open, as
   * after a restore or `git checkout`: this process would go on showing the old
   * one. An open transaction still belongs to the old file, so it is left alone.
   */
  isAlive(): boolean {
    if (!this.closedReason && !this.inTransaction && this.pending.size === 0 && this.wasReplaced()) {
      void this.close(new Error('The database file was replaced or removed.'));
    }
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

  /**
   * Stop at once. Running calls reject with `reason`; open work rolls back.
   * Resolves when the process is gone.
   */
  close(reason: Error): Promise<void> {
    if (this.closedReason) {
      return this.exited;
    }
    this.closedReason = reason;
    this.inTransaction = false;
    if (this.pending.size > 0 || !this.child.connected) {
      this.child.kill('SIGKILL');
    } else {
      // Nothing to interrupt, so let SQLite close its files properly.
      this.child.send({ id: 0, request: { op: 'close' } satisfies HostRequest }, () => undefined);
      const timer = setTimeout(() => this.child.kill('SIGKILL'), CLOSE_TIMEOUT_MS);
      void this.exited.then(() => clearTimeout(timer));
    }
    for (const { reject } of this.pending.values()) {
      reject(reason);
    }
    this.pending.clear();
    this.markClosed();
    return this.exited;
  }

  private wasReplaced(): boolean {
    try {
      return identify(this.filePath) !== this.fileId;
    } catch {
      // A drive that does not answer says nothing about the file.
      return false;
    }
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
      pending?.reject(toError(reply, this.readOnly));
    }
  }
}

/** What tells a file from another one that later gets its name. */
function identify(filePath: string): string | undefined {
  const stats = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stats && `${stats.dev}:${stats.ino}`;
}

function toError(reply: HostReply & { ok: false }, readOnly: boolean): Error {
  const code = (reply.errcode ?? 0) & 0xff;
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) {
    return new Error(
      'The SQLite database is locked by another connection. Finish the open transaction (it may be in another query tab) and try again.',
    );
  }
  if (code === SQLITE_READONLY) {
    const why = readOnly
      ? 'This connection is read-only.'
      : 'Check that the file and its folder can be written to and that the file was not replaced.';
    return new Error(`${capitalize(reply.message)}. ${why}`);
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
