import { toScalar } from '../db/valueCodec';
import { SqlDialect, quoteIdentifier } from '../sql/identifier';
import { sqlLiteral } from '../sql/literals';
import { RawValue } from '../types';

export type ExportFormat = 'csv' | 'tsv' | 'json' | 'sql' | 'markdown';

export interface ExportTable {
  /** Used by SQL inserts. Never schema-qualified, so a dump loads anywhere. */
  name: string;
  columns: string[];
}

export interface ExportFormatSpec {
  format: ExportFormat;
  label: string;
  extension: string;
}

export const EXPORT_FORMATS: ExportFormatSpec[] = [
  { format: 'csv', label: 'CSV', extension: 'csv' },
  { format: 'tsv', label: 'TSV', extension: 'tsv' },
  { format: 'json', label: 'JSON', extension: 'json' },
  { format: 'sql', label: 'SQL (CREATE + INSERTs)', extension: 'sql' },
  { format: 'markdown', label: 'Markdown table', extension: 'md' },
];

/** Text pieces of one exported dataset; concatenated they are the file. */
export interface RowFormatter {
  header: string;
  row(values: RawValue[], index: number): string;
  footer: string;
}

export function rowFormatter(format: ExportFormat, table: ExportTable, dialect: SqlDialect): RowFormatter {
  switch (format) {
    case 'csv':
      return delimited(table, ',');
    case 'tsv':
      return delimited(table, '\t');
    case 'json':
      return {
        header: '[',
        row: (values, index) => {
          const item = Object.fromEntries(table.columns.map((column, i) => [column, toScalar(values[i])]));
          return `${index === 0 ? '' : ','}\n  ${JSON.stringify(item, null, 2).replaceAll('\n', '\n  ')}`;
        },
        footer: '\n]\n',
      };
    case 'sql': {
      const head = insertHead(table, dialect);
      return { header: '', row: (values) => `${head}\n  ${tuple(values, dialect)};\n`, footer: '' };
    }
    case 'markdown': {
      const cell = (value: RawValue) => String(toScalar(value) ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      const line = (values: RawValue[]) => `| ${values.map(cell).join(' | ')} |\n`;
      return { header: line(table.columns) + line(table.columns.map(() => '---')), row: line, footer: '' };
    }
  }
}

/** The whole export as one string, for the clipboard and small results. */
export function renderExport(
  format: ExportFormat,
  table: ExportTable,
  rows: RawValue[][],
  dialect: SqlDialect,
): string {
  const formatter = rowFormatter(format, table, dialect);
  return formatter.header + rows.map((row, index) => formatter.row(row, index)).join('') + formatter.footer;
}

const MAX_BATCH_ROWS = 200;
const MAX_BATCH_LENGTH = 256 * 1024;

/** Multi-row INSERTs, sized to load fast yet stay below packet limits. */
export async function* batchedInserts(
  table: ExportTable,
  rows: AsyncIterable<RawValue[]>,
  dialect: SqlDialect,
  literal: (value: RawValue, column: number) => string = (value) => sqlLiteral(value, dialect),
): AsyncGenerator<{ sql: string; rows: number }> {
  const head = insertHead(table, dialect);
  let batch: string[] = [];
  let length = 0;
  const flush = () => {
    const chunk = { sql: `${head}\n  ${batch.join(',\n  ')};\n`, rows: batch.length };
    batch = [];
    length = 0;
    return chunk;
  };

  for await (const row of rows) {
    const values = `(${row.map(literal).join(', ')})`;
    if (batch.length > 0 && (batch.length >= MAX_BATCH_ROWS || length + values.length > MAX_BATCH_LENGTH)) {
      yield flush();
    }
    batch.push(values);
    length += values.length;
  }
  if (batch.length > 0) {
    yield flush();
  }
}

/** Joins repeat column names; suffix them so JSON keys cannot collide. */
export function uniqueColumnNames(names: string[]): string[] {
  const taken = new Set(names);
  const used = new Set<string>();
  return names.map((name) => {
    let unique = name;
    for (let n = 2; used.has(unique); n += 1) {
      const candidate = `${name}_${n}`;
      unique = taken.has(candidate) ? unique : candidate;
    }
    used.add(unique);
    return unique;
  });
}

function insertHead(table: ExportTable, dialect: SqlDialect): string {
  const columns = table.columns.map((column) => quoteIdentifier(dialect, column)).join(', ');
  return `INSERT INTO ${quoteIdentifier(dialect, table.name)} (${columns}) VALUES`;
}

function tuple(values: RawValue[], dialect: SqlDialect): string {
  return `(${values.map((value) => sqlLiteral(value, dialect)).join(', ')})`;
}

function delimited(table: ExportTable, delimiter: string): RowFormatter {
  const cell = (value: RawValue): string => {
    const text = String(toScalar(value) ?? '');
    return text.includes(delimiter) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const line = (values: RawValue[]) => `${values.map(cell).join(delimiter)}\n`;
  return { header: line(table.columns), row: line, footer: '' };
}
