export type SqlDialect = 'mysql' | 'sqlite';

export function quoteIdentifier(dialect: SqlDialect, identifier: string): string {
  if (dialect === 'mysql') {
    // SQLite does allow blank names.
    if (identifier.trim() === '') {
      throw new Error('Identifier cannot be empty.');
    }
    return `\`${identifier.replace(/`/g, '``')}\``;
  }

  return `"${identifier.replace(/"/g, '""')}"`;
}

export function quoteQualifiedIdentifier(dialect: SqlDialect, ...parts: string[]): string {
  return parts.map((part) => quoteIdentifier(dialect, part)).join('.');
}
