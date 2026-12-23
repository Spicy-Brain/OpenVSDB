import { SchemaColumn } from '../state/schemaCache';
import { CompletionContext, TableReference } from './completion';
import { SqlDialect, quoteIdentifier } from './identifier';
import { COMMON_FUNCTIONS, COMMON_KEYWORDS, needsQuotes } from './keywords';

export interface Suggestion {
  label: string;
  insert: string;
  kind: 'column' | 'table' | 'schema' | 'alias' | 'keyword' | 'function';
  detail?: string;
  /** Lower comes first. */
  rank: number;
}

/** Where names come from. Unknown schemas yield no columns. */
export interface NameSource {
  defaultSchema: string;
  schemas(): Promise<string[]>;
  columns(schema: string): Promise<SchemaColumn[]>;
}

export async function suggest(
  context: CompletionContext,
  names: NameSource,
  dialect: SqlDialect,
): Promise<Suggestion[]> {
  const name = (value: string) => (needsQuotes(value) ? quoteIdentifier(dialect, value) : value);
  const columnsOf = async (reference: TableReference): Promise<SchemaColumn[]> =>
    (await names.columns(reference.schema ?? names.defaultSchema)).filter((column) =>
      same(column.table, reference.table),
    );
  const columns = (found: SchemaColumn[], rank: number): Suggestion[] =>
    found.map(({ table, column, dataType }) => ({
      label: column,
      insert: name(column),
      kind: 'column',
      detail: `${dataType} · ${table}`,
      rank,
    }));
  const tables = async (schema: string, rank: number): Promise<Suggestion[]> => {
    const all = new Set((await names.columns(schema)).map((column) => column.table));
    return [...all].map((table) => ({ label: table, insert: name(table), kind: 'table', detail: schema, rank }));
  };

  const { qualifier } = context;
  if (qualifier.length > 0) {
    const last = qualifier[qualifier.length - 1];
    if (qualifier.length > 1) {
      return columns(await columnsOf({ schema: qualifier[qualifier.length - 2], table: last }), 0);
    }
    const reference =
      context.tables.find((table) => table.alias !== undefined && same(table.alias, last)) ??
      context.tables.find((table) => same(table.table, last));
    if (reference && !context.expectsTable) {
      return columns(await columnsOf(reference), 0);
    }
    const schema = (await names.schemas()).find((candidate) => same(candidate, last));
    return schema === undefined ? columns(await columnsOf({ table: last }), 0) : tables(schema, 0);
  }

  const schemas = (await names.schemas()).map(
    (schema): Suggestion => ({ label: schema, insert: name(schema), kind: 'schema', rank: 4 }),
  );
  if (context.expectsTable) {
    return [...(await tables(names.defaultSchema, 0)), ...schemas];
  }

  const mentioned = (await Promise.all(context.tables.map(columnsOf))).flat();
  return dedupe([
    ...columns(mentioned, 0),
    ...context.tables.map((table): Suggestion => {
      const label = table.alias ?? table.table;
      return { label, insert: name(label), kind: 'alias', detail: table.alias ? table.table : undefined, rank: 1 };
    }),
    ...COMMON_KEYWORDS.map((word): Suggestion => ({ label: word, insert: word, kind: 'keyword', rank: 2 })),
    ...COMMON_FUNCTIONS.map((word): Suggestion => ({ label: word, insert: word, kind: 'function', rank: 3 })),
    ...(await tables(names.defaultSchema, 4)),
    ...schemas,
  ]);
}

/** The same column of two joined tables, or a table and its alias, once each. */
function dedupe(suggestions: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return suggestions.filter((suggestion) => {
    const key = `${suggestion.kind}\0${suggestion.label}\0${suggestion.detail ?? ''}`;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
