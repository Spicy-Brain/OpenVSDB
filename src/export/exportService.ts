import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DatabaseClient, DatabaseSession } from '../db/client';
import { SqlDialect } from '../sql/identifier';
import { isReadOnlyStatement } from '../sql/statements';
import { RawQueryResult, RawValue, RowData, TableInfo } from '../types';
import { DumpOptions, ExportCancelledError, WriteText, dumpDatabase, tableDefinition, writeRows } from './databaseDump';
import { EXPORT_FORMATS, ExportFormatSpec, ExportTable, renderExport, rowFormatter, uniqueColumnNames } from './extractors';
import { sanitizeFileName, uniqueFileNames } from './fileNames';
import { writeFile } from './fileSink';
import { ExportTarget, describeActiveView, rawRows, streamTableView } from './tableSource';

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
  const format = scope && (await pickFormat());
  if (!format) {
    return undefined;
  }

  const produce = async (write: WriteText, options: DumpOptions): Promise<number> => {
    if (scope === 'table') {
      return exportWholeTable(client, target, format, write, options);
    }
    const { info, rows } =
      scope === 'page'
        ? await client.queryTableRows(target, target.objectType)
        : { info: await client.getTableInfo(target.schema, target.table, target.objectType), rows: selection };
    await write(renderExport(format.format, exportTable(info), rawRows(info, rows), client.dialect));
    return rows.length;
  };

  return deliver(format, `${target.schema}.${target.table}`, produce);
}

/**
 * Export one result of a query run. Returns a status message, or undefined if
 * the user cancelled.
 */
export async function promptAndExportQueryResult(
  dialect: SqlDialect,
  result: RawQueryResult,
  sql: string,
  runAgain: () => AsyncIterable<RawValue[]>,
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

  const format = await pickFormat('SQL INSERTs');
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

  return withExportProgress(`Exporting "${connectionName}" as CSV…`, async (options) => {
    const objects = await client.listObjects(schema);
    const fileNames = uniqueFileNames(objects.map((object) => `${schema}.${object.name}`));
    await withSession(client, async (session) => {
      for (const [index, object] of objects.entries()) {
        options.onProgress?.(object.name);
        const info = await client.getTableInfo(schema, object.name, object.type);
        const uri = vscode.Uri.joinPath(folder, `${fileNames[index]}.csv`);
        await writeFile(uri, (write) =>
          writeFormatted(EXPORT_FORMATS[0], session.dialect, exportTable(info), streamTableView(session, info, {}), write, options),
        );
      }
    });
    return `Exported ${count(objects.length, 'table')} as CSV to ${folder.fsPath}.`;
  });
}

async function exportWholeTable(
  client: DatabaseClient,
  target: ExportTarget,
  format: ExportFormatSpec,
  write: WriteText,
  options: DumpOptions,
): Promise<number> {
  const info = await client.getTableInfo(target.schema, target.table, target.objectType);
  return withSession(client, async (session) => {
    if (format.format !== 'sql') {
      return writeFormatted(format, client.dialect, exportTable(info), streamTableView(session, info, target), write, options);
    }
    if (target.objectType === 'view') {
      return writeRows(session, info, write, options, [], target);
    }
    const definition = await tableDefinition(session, target.schema, target.table);
    await write(`${definition.create};\n\n`);
    const written = await writeRows(session, info, write, options, [], target);
    // Triggers must not fire for the rows above.
    for (const statement of definition.afterData) {
      await write(`\n${statement};\n`);
    }
    return written;
  });
}

async function writeFormatted(
  format: ExportFormatSpec,
  dialect: SqlDialect,
  table: ExportTable,
  rows: AsyncIterable<RawValue[]>,
  write: WriteText,
  options: DumpOptions,
): Promise<number> {
  const formatter = rowFormatter(format.format, table, dialect);
  let index = 0;
  await write(formatter.header);
  for await (const row of rows) {
    if (options.isCancelled?.()) {
      throw new ExportCancelledError();
    }
    await write(formatter.row(row, index));
    index += 1;
    if (index % 1000 === 0) {
      options.onProgress?.(`${table.name}: ${index.toLocaleString()} rows`);
    }
  }
  await write(formatter.footer);
  return index;
}

function exportTable(info: TableInfo): ExportTable {
  return { name: info.name, columns: info.columns.map((column) => column.name) };
}

/** Ask where the export goes, then run it there. */
async function deliver(
  format: ExportFormatSpec,
  name: string,
  produce: (write: WriteText, options: DumpOptions) => Promise<number>,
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
  run: (options: DumpOptions) => Promise<string>,
): Promise<string | undefined> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    async (progress, token) => {
      try {
        return await run({
          onProgress: (message) => progress.report({ message }),
          isCancelled: () => token.isCancellationRequested,
        });
      } catch (error) {
        if (error instanceof ExportCancelledError) {
          return undefined;
        }
        throw error;
      }
    },
  );
}

async function withSession<T>(client: DatabaseClient, work: (session: DatabaseSession) => Promise<T>): Promise<T> {
  const session = await client.openSession({ readOnly: true });
  try {
    return await work(session);
  } finally {
    await session.dispose();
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
  return (await vscode.window.showQuickPick(items, { placeHolder: 'Export format' }))?.entry;
}

function suggestedUri(fileName: string): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  return folder ? vscode.Uri.joinPath(folder, fileName) : vscode.Uri.file(path.join(os.homedir(), fileName));
}

function count(amount: number, noun: string): string {
  return `${amount.toLocaleString()} ${noun}${amount === 1 ? '' : 's'}`;
}
