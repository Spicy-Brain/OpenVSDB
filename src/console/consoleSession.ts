import { DatabaseClient, DatabaseSession, QueryCancelledError } from '../db/client';
import { buildUpdate } from '../sql/mutations';
import { ScriptError, runStatements } from '../sql/scriptRunner';
import { SqlStatement, classifyStatement } from '../sql/statements';
import { RawQueryResult, RawValue } from '../types';
import { EditableResult, ResultEdit, applyStored, findEditableResult, toRowUpdates } from './resultEditing';

export interface ConsoleResult {
  result: RawQueryResult;
  /** The statement that produced it. */
  sql: string;
  editable?: EditableResult;
  /** The `USE` in effect when it ran. */
  useStatement?: string;
}

export interface ConsoleRun {
  /** Tells the results of one run from those of the next. */
  id: number;
  results: ConsoleResult[];
  error?: ScriptError;
}

/**
 * The database side of one SQL console: a dedicated session that keeps its
 * transaction, current schema, and variables between runs, plus the results of
 * the last run. Knows nothing about VS Code.
 */
export class ConsoleSession {
  private session: DatabaseSession | undefined;
  private connecting: Promise<DatabaseSession> | undefined;
  /** What is going on right now, if anything is. */
  private work: Work | undefined;
  private disposed = false;
  private lastRun: ConsoleRun = { id: 0, results: [] };
  /** The last `USE`, repeated on a new connection so scripts keep their target. */
  private useStatement: string | undefined;
  /** A transaction was open when the connection went away. */
  private lostTransaction = false;

  constructor(
    private readonly getClient: () => Promise<DatabaseClient>,
    private readonly onChange: () => void,
  ) {}

  get running(): boolean {
    return this.work !== undefined;
  }

  get transactionOpen(): boolean {
    return this.session?.transactionOpen ?? false;
  }

  /** A result of the last run; older ones are gone. */
  resultOf(runId: number, resultIndex: number): ConsoleResult {
    const entry = runId === this.lastRun.id ? this.lastRun.results[resultIndex] : undefined;
    if (!entry) {
      throw new Error('That result is no longer available. Run the query again.');
    }
    return entry;
  }

  /**
   * True once after a connection with uncommitted work was lost, so the user
   * can be told that work is gone.
   */
  takeLostTransaction(): boolean {
    const lost = this.lostTransaction;
    this.lostTransaction = false;
    return lost;
  }

  async run(statements: SqlStatement[], options: { maxRows: number }): Promise<ConsoleRun> {
    return this.exclusive(async (work) => {
      const session = await this.ensureSession(work);
      const usedBefore = this.useStatement;
      const { results, error } = await runStatements(session, statements, {
        maxRows: options.maxRows,
        isCancelled: () => work.cancelled || this.disposed,
      });
      const completed = statements.slice(0, error?.statementIndex);
      const lastUse = (upTo: SqlStatement[]) =>
        upTo.findLast(({ sql }) => classifyStatement(sql, session.dialect).verb === 'USE')?.sql ?? usedBefore;
      this.useStatement = lastUse(completed);
      const client = await this.getClient();
      this.lastRun = {
        id: this.lastRun.id + 1,
        error,
        results: await Promise.all(
          results.map(async (result) => {
            const { sql } = statements[result.statementIndex];
            const editable = await findEditableResult(result, sql, session.dialect, (schema, table) =>
              client.getTableInfo(schema, table, 'table'),
            );
            const useStatement = lastUse(completed.slice(0, result.statementIndex));
            return { result, sql, editable, useStatement };
          }),
        ),
      };
      return this.lastRun;
    });
  }

  /** The UPDATE statements {@link applyEdits} would run. */
  previewEdits(runId: number, resultIndex: number, edits: ResultEdit[]): string[] {
    const { result, editable } = this.editableOf(runId, resultIndex);
    const dialect = this.session?.dialect ?? 'mysql';
    return toRowUpdates(result, editable, edits).flatMap((update) => {
      const statement = buildUpdate(dialect, editable.info, update);
      return statement ? [`${statement.toLiteralSql(dialect)};`] : [];
    });
  }

  /** Returns the edited cells as the database stored them. */
  async applyEdits(runId: number, resultIndex: number, edits: ResultEdit[]): Promise<ResultEdit[]> {
    return this.exclusive(async (work) => {
      const { result, editable } = this.editableOf(runId, resultIndex);
      const session = await this.ensureSession(work);
      const stored = await session.applyUpdates(editable.info, toRowUpdates(result, editable, edits));
      return applyStored(result, editable, edits, stored);
    });
  }

  /**
   * Every row of a result that stopped at the row limit, by running its query
   * again. In this session, because only here do its temporary tables,
   * variables, and uncommitted changes exist.
   */
  async *streamAgain(runId: number, resultIndex: number): AsyncIterable<RawValue[]> {
    const { sql, useStatement } = this.resultOf(runId, resultIndex);
    if (useStatement !== this.useStatement) {
      throw new Error('Another database was chosen after this query ran. Run it again to export all of its rows.');
    }
    const work = this.begin();
    try {
      const session = await this.ensureSession(work);
      yield* session.stream(sql);
    } finally {
      await this.end(work);
    }
  }

  async finishTransaction(action: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    await this.exclusive(async () => {
      if (this.session?.transactionOpen) {
        await this.session.run(action, { maxRows: 0 });
      }
    });
  }

  /** Stop what is running and wait until it has stopped. */
  async cancel(): Promise<void> {
    const work = this.work;
    if (work) {
      work.cancel();
      // Between two statements this does nothing; the flag stops the next one.
      work.cancelling = this.session?.cancel().catch(() => undefined);
      await work.settled;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const session = this.session;
    this.session = undefined;
    await session?.dispose();
  }

  private editableOf(runId: number, resultIndex: number): { result: RawQueryResult; editable: EditableResult } {
    const { result, editable } = this.resultOf(runId, resultIndex);
    if (!editable) {
      throw new Error('That result cannot be edited.');
    }
    return { result, editable };
  }

  private async ensureSession(work: Work): Promise<DatabaseSession> {
    if (this.session?.isAlive()) {
      return this.session;
    }
    // Connecting can take long and cannot be interrupted, but it can be left
    // alone: the next run picks up the connection if it comes through.
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    this.connecting.catch(() => undefined);
    return Promise.race([this.connecting, work.cancelRequested]);
  }

  private async connect(): Promise<DatabaseSession> {
    const client = await this.getClient();
    let hadTransaction = false;
    const session: DatabaseSession = await client.openSession({
      onClosed: () => {
        if (this.session === session) {
          this.lostTransaction = hadTransaction;
          this.session = undefined;
          this.onChange();
        }
      },
    });
    if (this.useStatement && !this.disposed) {
      await this.reuseDatabase(session, this.useStatement);
    }
    if (this.disposed) {
      await session.dispose();
      throw new Error('The SQL document was closed.');
    }
    // The session forgets its transaction as it closes, so remember it here.
    this.watchTransaction = () => {
      hadTransaction = session.transactionOpen;
    };
    this.session = session;
    return session;
  }

  /** Running on in the default database could change the wrong one. */
  private async reuseDatabase(session: DatabaseSession, useStatement: string): Promise<void> {
    try {
      await session.run(useStatement, { maxRows: 0 });
    } catch (error) {
      await session.dispose();
      this.useStatement = undefined;
      throw new Error(
        `Nothing was run: after reconnecting, "${useStatement}" failed (${error instanceof Error ? error.message : error}). ` +
          "The next run uses the connection's own database.",
      );
    }
  }

  private watchTransaction: () => void = () => undefined;

  private async exclusive<T>(run: (work: Work) => Promise<T>): Promise<T> {
    const work = this.begin();
    try {
      return await run(work);
    } finally {
      await this.end(work);
    }
  }

  private begin(): Work {
    if (this.work) {
      throw new Error('This console is still running a query.');
    }
    this.work = new Work();
    this.onChange();
    return this.work;
  }

  private async end(work: Work): Promise<void> {
    // A late cancel must not hit whatever runs next.
    await work.cancelling;
    this.work = undefined;
    if (this.session) {
      this.watchTransaction();
    }
    work.settle();
    this.onChange();
  }
}

/** One thing a console does, from start to finish. */
class Work {
  cancelled = false;
  cancelling: Promise<void> | undefined;
  /** Resolves when it is over, whatever came of it. */
  readonly settled: Promise<void>;
  /** Rejects when the user asks to stop. */
  readonly cancelRequested: Promise<never>;
  settle!: () => void;
  private reject!: (error: Error) => void;

  constructor() {
    this.settled = new Promise((resolve) => {
      this.settle = resolve;
    });
    this.cancelRequested = new Promise((_, reject) => {
      this.reject = reject;
    });
    this.cancelRequested.catch(() => undefined);
  }

  cancel(): void {
    this.cancelled = true;
    this.reject(new QueryCancelledError());
  }
}
