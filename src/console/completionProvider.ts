import * as vscode from 'vscode';
import { completionContext } from '../sql/completion';
import { SqlDialect, quoteIdentifier } from '../sql/identifier';
import { Suggestion, suggest } from '../sql/suggestions';
import { SchemaCache } from '../state/schemaCache';
import { ConnectionMeta } from '../types';

/** Larger documents are dumps, not queries someone is typing. */
const MAX_LENGTH = 500_000;

const ITEM_KINDS: Record<Suggestion['kind'], vscode.CompletionItemKind> = {
  column: vscode.CompletionItemKind.Field,
  table: vscode.CompletionItemKind.Struct,
  schema: vscode.CompletionItemKind.Module,
  alias: vscode.CompletionItemKind.Variable,
  keyword: vscode.CompletionItemKind.Keyword,
  function: vscode.CompletionItemKind.Function,
};

/** Tables, columns, and keywords for SQL documents bound to a connection. */
export class SqlCompletionProvider implements vscode.CompletionItemProvider {
  static readonly triggerCharacters = ['.', '`'];

  constructor(
    private readonly schemaCache: SchemaCache,
    private readonly connectionOf: (document: vscode.TextDocument) => Promise<ConnectionMeta | undefined>,
    /** The database chosen by a `USE` that ran, if one did. */
    private readonly usedDatabaseOf: (document: vscode.TextDocument) => string | undefined,
  ) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.CompletionItem[] | undefined> {
    const connection = await this.connectionOf(document);
    const text = document.getText();
    if (!connection || text.length > MAX_LENGTH) {
      return undefined;
    }

    const { word, quote, range } = wordAt(document, position);
    // An opening quote would make the lexer read on to the next one.
    const start = document.offsetAt(range.start);
    const script = quote ? text.slice(0, start) + word + text.slice(document.offsetAt(range.end)) : text;
    const context = completionContext(script, start + word.length, connection.type);
    if (!context) {
      return undefined;
    }

    const suggestions = await suggest(
      context,
      {
        defaultSchema: context.database ?? this.usedDatabaseOf(document) ?? defaultSchemaOf(connection),
        schemas: () => this.schemaCache.schemas(connection.id),
        columns: (schema) => this.schemaCache.columns(connection.id, schema),
      },
      connection.type,
    );
    return suggestions
      .filter(({ kind }) => !quote || (kind !== 'keyword' && kind !== 'function'))
      .map((suggestion) => toItem(suggestion, range, quote, connection.type));
  }
}

export function defaultSchemaOf(connection: ConnectionMeta): string {
  return connection.type === 'mysql' ? connection.database : 'main';
}

function toItem(
  suggestion: Suggestion,
  range: vscode.Range,
  quote: string,
  dialect: SqlDialect,
): vscode.CompletionItem {
  const item = new vscode.CompletionItem(
    { label: suggestion.label, description: suggestion.detail },
    ITEM_KINDS[suggestion.kind],
  );
  item.range = range;
  item.insertText = quote ? quoteIdentifier(dialect, suggestion.label) : suggestion.insert;
  item.filterText = quote + suggestion.label;
  item.sortText = `${suggestion.rank}${suggestion.label.toLowerCase()}`;
  return item;
}

/** The name being typed, with its opening quote and an auto-closed one. */
function wordAt(document: vscode.TextDocument, position: vscode.Position) {
  const line = document.lineAt(position.line).text;
  const typed = /(`?)([\w$\u0080-\uffff]*)$/.exec(line.slice(0, position.character));
  const quote = typed?.[1] ?? '';
  const word = typed?.[2] ?? '';
  const closed = quote !== '' && line[position.character] === quote ? 1 : 0;
  return {
    quote,
    word,
    range: new vscode.Range(position.translate(0, -(quote.length + word.length)), position.translate(0, closed)),
  };
}
