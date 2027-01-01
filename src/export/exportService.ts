import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DatabaseClient } from '../db/client';
import { SqlDialect, quoteQualifiedIdentifier } from '../sql/identifier';
import { isReadOnlyStatement } from '../sql/statements';
import { RawQueryResult, RawValue, RowData, TableInfo } from '../types';
import { toUserError } from '../userError';
import { dumpDatabase, dumpTable } from './databaseDump';
import { ExportCancelledError, ExportOptions, WriteText, checkCancelled, exec, withExportSession } from './dumpScript';
import { EXPORT_FORMATS, ExportFormatSpec, ExportTable, renderExport, rowFormatter, uniqueColumnNames } from './extractors';
import { namesInUse, sanitizeFileName, uniqueFileNames } from './fileNames';
import { writeFile } from './fileSink';
import { ExportTarget, describeActiveView, insertableRows, rawRows, streamTableView } from './tableSource';

export type { ExportTarget } from './tableSource';

type ExportScope = 'selection' | 'page' | 'table';

/**
 * Drive the export QuickPick flow (scope → format → destination) for a table
 * panel. Returns a status message for the webview, or undefined if the user
 * cancelled a step.
 */
export async function promptAndExportTable(
  client: DatabaseClient,
  target: ExportTarget,
  selection: RowData[],
): Promise<string | undefined> {
  const scope = await pickScope(selection.length, describeActiveView(target));
  const definesTable = scope === 'table' && target.objectType === 'table';
  const format = scope && (await pickFormat(definesTable ? 'SQL (CREATE + INSERTs)' : undefined));
  if (!format) {
    return undefined;
  }

  const produce = async (write: WriteText, options: ExportOptions): Promise<number> => {
    if (scope === 'table') {
      return exportWholeTable(client, target, format, write, options);
    }
    const { info, rows } =
      scope === 'page'
        ? await client.queryTableRows(target, target.objectType, options.signal)
        : { info: await client.getTableInfo(target.schema, target.table, target.objectType), rows: selection };
    const data =
      format.format === 'sql' ? insertableRows(info, rows) : { columns: columnNames(info), rows: rawRows(info, rows) };
    const table = { name: info.name, columns: data.columns };
    await write(renderExport(format.format, table, data.rows, client.dialect));
    return rows.length;
  };

  return deliver(format, `${target.schema}.${target.table}`, produce);
}

/**
 * Export one result of a query run. Returns a status message, or undefined if
 * the user cancelled. `cancel` stops the query that `runAgain` started.
 */
export async function promptAndExportQueryResult(
  dialect: SqlDialect,
  result: RawQueryResult,
  sql: string,
  runAgain: () => AsyncIterable<RawValue[]>,
  cancel?: () => unknown,
): Promise<string | undefined> {
  // The console stops at its row limit, but an export usually wants everything.
  let everything = false;
  if (result.truncated && isReadOnlyStatement(sql, dialect)) {
    const scope = await vscode.window.showQuickPick(
      [
        { label: `The ${count(result.rowCount, 'row')} shown`, everything: false },
        { label: 'All rows', description: 'runs the query again', everything: true },
      ],
      { placeHolder: 'What should be exported?' },
    );
    if (!scope) {
      return undefined;
    }
    everything = scope.everything;
  }

  const format = await pickFormat();
  if (!format) {
    return undefined;
  }

  let name = 'query_result';
  if (format.format === 'sql') {
    const input = await vscode.window.showInputBox({
      prompt: 'Table name for the INSERT statements',
      value: name,
    });
    if (input === undefined) {
      return undefined;
    }
    name = input.trim() || name;
  }

  const table = { name, columns: uniqueColumnNames(result.columns) };
  return deliver(format, 'query-result', async (write, options) => {
    if (everything) {
      options.signal?.addEventListener('abort', () => void cancel?.());
      return writeFormatted(format, dialect, table, runAgain(), write, options);
    }
    await write(renderExport(format.format, table, result.rows, dialect));
    return result.rows.length;
  });
}

/**
 * Whole-database export: a single SQL dump file, or a folder of per-table CSV
 * files. Returns a status message, or undefined if the user cancelled.
 */
export async function promptAndExportDatabase(
  client: DatabaseClient,
  connectionName: string,
  defaultSchema: string,
): Promise<string | undefined> {
  const layout = await vscode.window.showQuickPick(
    [
      { label: 'SQL dump', description: 'structure and data in a single .sql file', layout: 'sql' as const },
      { label: 'CSV', description: 'a folder with one .csv file per table', layout: 'csv' as const },
    ],
    { placeHolder: `Export "${connectionName}" as…` },
  );
  const schema = layout && (await pickSchema(client, defaultSchema));
  if (!schema) {
    return undefined;
  }

  if (layout.layout === 'csv') {
    return exportAsCsvFolder(client, connectionName, schema);
  }

  const name = schema === 'main' ? connectionName : schema;
  const uri = await vscode.window.showSaveDialog({
    defaultUri: suggestedUri(`${sanitizeFileName(name)}.sql`),
    saveLabel: 'Export database',
    filters: { SQL: ['sql'] },
  });
  if (!uri) {
    return undefined;
  }
  return withExportProgress(`Exporting ${name}…`, async (options) => {
    await writeFile(uri, (write) => dumpDatabase(client, schema, write, options));
    return `Exported ${name} to ${uri.fsPath}.`;
  });
}

async function exportAsCsvFolder(
  client: DatabaseClient,
  connectionName: string,
  schema: string,
): Promise<string | undefined> {
  const folders = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Export here',
    title: `Export "${connectionName}" tables as CSV`,
  });
  const folder = folders?.[0];
  if (!folder) {
    return undefined;
  }

  const objects = await client.listObjects(schema);
  const fileNames = uniqueFileNames(objects.map((object) => `${schema}.${object.name}`)).map((name) => `${name}.csv`);
  if (!(await confirmReplacing(folder, fileNames))) {
    return undefined;
  }

  return withExportProgress(`Exporting "${connectionName}" as CSV…`, (options) =>
    withExportSession(client, options, async (session) => {
      let exported = 0;
      for (const [index, object] of objects.entries()) {
        checkCancelled(options);
        options.onProgress?.(object.name);
        const uri = vscode.Uri.joinPath(folder, fileNames[index]);
        try {
          if (object.type === 'view') {
            // Says what is wrong with it, if anything is.
            await exec(session, `SELECT 1 FROM ${quoteQualifiedIdentifier(session.dialect, schema, object.name)} LIMIT 0`);
          }
          const info = await client.getTableInfo(schema, object.name, object.type);
          const table = { name: info.name, columns: columnNames(info) };
          await writeFile(uri, (write) =>
            writeFormatted(EXPORT_FORMATS[0], session.dialect, table, streamTableView(session, info, {}), write, options),
          );
          exported += 1;
        } catch (error) {
          // A view whose table is gone must not keep the others from being exported.
          if (object.type !== 'view' || options.signal?.aborted || !session.isAlive()) {
            throw error;
          }
          options.onWarning?.(`View "${object.name}" was not exported: ${toUserError(error).message}`);
        }
      }
      return `Exported ${count(exported, 'table')} as CSV to ${folder.fsPath}.`;
    }),
  );
}

async function confirmReplacing(folder: vscode.Uri, fileNames: string[]): Promise<boolean> {
  const existing = await vscode.workspace.fs.readDirectory(folder);
  const replaced = namesInUse(fileNames, existing.map(([name]) => name));
  if (replaced.length === 0) {
    return true;
  }
  const choice = await vscode.window.showWarningMessage(
    `Replace ${count(replaced.length, 'file')} in ${folder.fsPath}?`,
    { modal: true, detail: listOf(replaced) },
    'Replace',
  );
  return choice === 'Replace';
}

async function exportWholeTable(
  client: DatabaseClient,
  target: ExportTarget,
  format: ExportFormatSpec,
  write: WriteText,
  options: ExportOptions,
): Promise<number> {
  if (format.format === 'sql') {
    return dumpTable(client, target, write, options);
  }
  const info = await client.getTableInfo(target.schema, target.table, target.objectType);
  const table = { name: info.name, columns: columnNames(info) };
  return withExportSession(client, options, (session) =>
    writeFormatted(format, client.dialect, table, streamTableView(session, info, target), write, options),
  );
}

async function writeFormatted(
  format: ExportFormatSpec,
  dialect: SqlDialect,
  table: ExportTable,
  rows: AsyncIterable<RawValue[]>,
  write: WriteText,
  options: ExportOptions,
): Promise<number> {
  const formatter = rowFormatter(format.format, table, dialect);
  let index = 0;
  await write(formatter.header);
  for await (const row of rows) {
    checkCancelled(options);
    await write(formatter.row(row, index));
    index += 1;
    if (index % 1000 === 0) {
      options.onProgress?.(`${table.name}: ${index.toLocaleString()} rows`);
    }
  }
  await write(formatter.footer);
  return index;
}

function columnNames(info: TableInfo): string[] {
  return info.columns.map((column) => column.name);
}

/** Ask where the export goes, then run it there. */
async function deliver(
  format: ExportFormatSpec,
  name: string,
  produce: (write: WriteText, options: ExportOptions) => Promise<number>,
): Promise<string | undefined> {
  const destination = await vscode.window.showQuickPick(
    [
      { label: '$(save) Save to file', destination: 'file' as const },
      { label: '$(clippy) Copy to clipboard', destination: 'clipboard' as const },
    ],
    { placeHolder: 'Export destination' },
  );
  if (!destination) {
    return undefined;
  }

  if (destination.destination === 'clipboard') {
    return withExportProgress(`Copying ${name}…`, async (options) => {
      const chunks: string[] = [];
      const rows = await produce(async (text) => {
        chunks.push(text);
      }, options);
      await vscode.env.clipboard.writeText(chunks.join(''));
      return `Copied ${count(rows, 'row')} to the clipboard as ${format.label}.`;
    });
  }

  const uri = await vscode.window.showSaveDialog({
    defaultUri: suggestedUri(`${sanitizeFileName(name)}.${format.extension}`),
    saveLabel: 'Export',
  });
  if (!uri) {
    return undefined;
  }
  return withExportProgress(`Exporting ${name}…`, async (options) => {
    const rows = await writeFile(uri, (write) => produce(write, options));
    return `Exported ${count(rows, 'row')} to ${uri.fsPath}.`;
  });
}

/** Resolves to undefined when the user cancels the running export. */
async function withExportProgress(
  title: string,
  run: (options: ExportOptions) => Promise<string>,
): Promise<string | undefined> {
  const warnings: string[] = [];
  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    async (progress, token) => {
      const controller = new AbortController();
      token.onCancellationRequested(() => controller.abort());
      try {
        return await run({
          onProgress: (message) => progress.report({ message }),
          onWarning: (message) => warnings.push(message),
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof ExportCancelledError || controller.signal.aborted) {
          return undefined;
        }
        throw error;
      }
    },
  );
  if (outcome !== undefined && warnings.length > 0) {
    void showWarnings(warnings);
  }
  return outcome;
}

async function showWarnings(warnings: string[]): Promise<void> {
  if (warnings.length === 1) {
    await vscode.window.showWarningMessage(warnings[0]);
    return;
  }
  const showAll = 'Show all';
  const summary = `The export finished with ${warnings.length} warnings. ${warnings[0]}`;
  if ((await vscode.window.showWarningMessage(summary, showAll)) === showAll) {
    await vscode.window.showWarningMessage(`The export finished with ${warnings.length} warnings.`, {
      modal: true,
      detail: listOf(warnings),
    });
  }
}

/** Exports cover one schema; a script mixing several could not be loaded back. */
async function pickSchema(client: DatabaseClient, defaultSchema: string): Promise<string | undefined> {
  const schemas = await client.listSchemas();
  if (schemas.length <= 1) {
    return schemas[0];
  }
  const ordered = [...schemas].sort(
    (a, b) => Number(b === defaultSchema) - Number(a === defaultSchema) || a.localeCompare(b),
  );
  return vscode.window.showQuickPick(ordered, { placeHolder: 'Which database should be exported?' });
}

async function pickScope(
  selectionCount: number,
  viewDescription: string | undefined,
): Promise<ExportScope | undefined> {
  const items: Array<vscode.QuickPickItem & { scope: ExportScope }> = [
    ...(selectionCount > 0 ? [{ label: `Selection (${count(selectionCount, 'row')})`, scope: 'selection' as const }] : []),
    { label: 'Current page', description: viewDescription, scope: 'page' },
    {
      label: 'Entire table',
      description: viewDescription ? `${viewDescription} applied` : 'no filters active',
      scope: 'table',
    },
  ];
  return (await vscode.window.showQuickPick(items, { placeHolder: 'What should be exported?' }))?.scope;
}

async function pickFormat(sqlLabel?: string): Promise<ExportFormatSpec | undefined> {
  const items = EXPORT_FORMATS.map((entry) => ({
    label: entry.format === 'sql' && sqlLabel ? sqlLabel : entry.label,
    entry,
  }));
  const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Export format' });
  return choice && { ...choice.entry, label: choice.label };
}

function suggestedUri(fileName: string): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  return folder ? vscode.Uri.joinPath(folder, fileName) : vscode.Uri.file(path.join(os.homedir(), fileName));
}

function count(amount: number, noun: string): string {
  return `${amount.toLocaleString()} ${noun}${amount === 1 ? '' : 's'}`;
}

/** One per line, as far as a dialog can show them. */
function listOf(lines: string[], limit = 15): string {
  const rest = lines.length - limit;
  return [...lines.slice(0, limit), ...(rest > 0 ? [`…and ${rest.toLocaleString()} more.`] : [])].join('\n');
}
