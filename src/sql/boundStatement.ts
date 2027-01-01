import { RawValue } from '../types';
import { SqlDialect } from './identifier';
import { sqlLiteral } from './literals';

/**
 * A statement with its parameters still separate. `chunks` surround the
 * parameters, so the same object yields the bound SQL that is executed and the
 * literal SQL shown in the preview, and the two cannot drift apart.
 */
export class BoundStatement {
  constructor(
    readonly chunks: string[],
    readonly params: RawValue[],
  ) {}

  get sql(): string {
    return this.chunks.join('?');
  }

  toLiteralSql(dialect: SqlDialect): string {
    return this.chunks
      .map((chunk, index) => (index < this.params.length ? chunk + sqlLiteral(this.params[index], dialect) : chunk))
      .join('');
  }
}

export class StatementBuilder {
  private readonly chunks: string[] = [''];
  private readonly params: RawValue[] = [];

  text(value: string): this {
    this.chunks[this.chunks.length - 1] += value;
    return this;
  }

  param(value: RawValue): this {
    this.params.push(value);
    this.chunks.push('');
    return this;
  }

  append(part: BoundStatement): this {
    part.chunks.forEach((chunk, index) => {
      this.text(chunk);
      if (index < part.params.length) {
        this.param(part.params[index]);
      }
    });
    return this;
  }

  /** `a, b, c`, with `emit` appending each item. */
  list<T>(items: T[], separator: string, emit: (item: T) => void): this {
    items.forEach((item, index) => {
      if (index > 0) {
        this.text(separator);
      }
      emit(item);
    });
    return this;
  }

  build(): BoundStatement {
    return new BoundStatement(this.chunks, this.params);
  }
}
