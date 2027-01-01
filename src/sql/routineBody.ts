import { SqlDialect } from './identifier';
import { Token, isWord } from './lexer';

/** Tells which semicolons belong to the body of a CREATE statement. */
export interface BodyScanner {
  /** Takes the statement's tokens in order, without comments. */
  read(token: Token): void;
  /** A semicolon right after what was read does not end the statement. */
  readonly open: boolean;
}

export function bodyScanner(dialect: SqlDialect): BodyScanner {
  return dialect === 'sqlite' ? new TriggerScanner() : new RoutineScanner();
}

/** As in `sqlite3_complete`: a trigger ends with a semicolon, END, and a semicolon. */
class TriggerScanner implements BodyScanner {
  open = false;
  private kind: 'unknown' | 'trigger' | 'other' = 'unknown';
  private afterSemicolon = false;

  read(token: Token): void {
    if (this.kind === 'unknown' && !isWord(token, 'CREATE', 'TEMP', 'TEMPORARY')) {
      this.kind = isWord(token, 'TRIGGER') ? 'trigger' : 'other';
    }
    this.open = this.kind === 'trigger' && !(this.afterSemicolon && isWord(token, 'END'));
    this.afterSemicolon = token.text === ';';
  }
}

const ROUTINES = ['TRIGGER', 'PROCEDURE', 'FUNCTION', 'EVENT'];
const OTHER_OBJECTS = ['TABLE', 'VIEW', 'INDEX', 'DATABASE', 'SCHEMA', 'USER', 'ROLE', 'SERVER', 'TABLESPACE'];
/** Statements a routine can consist of that may name columns. */
const SINGLE_STATEMENTS = [
  'CALL', 'DELETE', 'DO', 'INSERT', 'REPLACE', 'RETURN', 'SELECT', 'SET', 'TABLE', 'UPDATE', 'VALUES', 'WITH',
];
/** Words with a value after them, so that an `end` there is a column. */
const BEFORE_VALUE = [
  'AND', 'BETWEEN', 'BINARY', 'CASE', 'DISTINCT', 'DIV', 'ELSE', 'INTERVAL', 'LIKE', 'MOD', 'NOT', 'OR', 'REGEXP',
  'RLIKE', 'THEN', 'WHEN', 'WHILE', 'XOR',
];

const BLOCKS = ['BEGIN', 'IF', 'CASE', 'WHILE', 'LOOP', 'REPEAT'] as const;
type Block = (typeof BLOCKS)[number];

/**
 * Follows the blocks in a MySQL routine. BEGIN, END, CASE, IF and the names of
 * the loops mean something else, or are just names, wherever a statement
 * cannot begin, so this keeps track of where one can.
 */
class RoutineScanner implements BodyScanner {
  private stage: 'object' | 'header' | 'body' | 'single' = 'object';
  private object = '';
  /** Open blocks, innermost last. */
  private readonly blocks: Block[] = [];
  /** How deep in parentheses each unfinished CASE expression is. */
  private caseExpressions: number[] = [];
  private parentheses = 0;
  private previous: Token | undefined;
  /** What was read last is a complete value, so a column name cannot follow. */
  private afterValue = false;
  /** The next token begins a statement. */
  private atStart = false;
  /** The previous token began a statement; with a colon it is a label. */
  private maybeLabel = false;
  /** Inside the conditions of DECLARE … HANDLER FOR: whether one is due. */
  private condition: 'due' | 'done' | undefined;
  /** Past the schedule of an event, where its statement follows. */
  private scheduled = false;

  get open(): boolean {
    return this.blocks.length > 0;
  }

  read(token: Token): void {
    if (token.kind === 'execComment') {
      return;
    }
    // `NEW.end`, `@end`
    const isName = this.previous?.text === '.' || this.previous?.text === '@';
    const word = token.kind === 'word' && !isName ? token.text.toUpperCase() : '';
    if (this.stage === 'object') {
      this.readObject(word);
    } else if (this.stage === 'header') {
      this.readHeader(word);
    } else if (this.stage === 'body') {
      this.readBody(word, token);
    }

    if (token.text === '(') {
      this.parentheses += 1;
    } else if (token.text === ')') {
      this.parentheses -= 1;
    }
    this.afterValue = token.kind === 'punct' ? token.text === ')' : !BEFORE_VALUE.includes(word);
    this.previous = token;
  }

  private readObject(word: string): void {
    // `DEFINER = event@localhost`
    if (this.previous?.text !== '=' && ROUTINES.includes(word)) {
      this.stage = 'header';
      this.object = word;
    } else if (this.previous?.text !== '=' && OTHER_OBJECTS.includes(word)) {
      this.stage = 'single';
    }
  }

  private readHeader(word: string): void {
    if (this.parentheses > 0 || isWord(this.previous, ...ROUTINES, 'EXISTS', 'ON', 'TO', 'FOLLOWS', 'PRECEDES')) {
      return;
    }
    if (this.object === 'EVENT' && !this.scheduled) {
      this.scheduled = word === 'DO';
    } else if (BLOCKS.some((block) => block === word)) {
      this.stage = 'body';
      this.beginStatement(word);
    } else if (
      SINGLE_STATEMENTS.includes(word) &&
      !isWord(this.previous, 'BEFORE', 'AFTER', 'RETURNS', 'CHARACTER', 'CHAR')
    ) {
      this.stage = 'single';
    }
  }

  private readBody(word: string, token: Token): void {
    if (token.text === ';') {
      this.atStart = true;
      this.maybeLabel = false;
      this.condition = undefined;
      this.caseExpressions = [];
      return;
    }
    if (this.condition) {
      this.readCondition(word, token);
    }
    if (this.atStart) {
      this.atStart = false;
      this.maybeLabel = true;
      this.beginStatement(word);
      return;
    }
    if (this.maybeLabel) {
      this.maybeLabel = false;
      if (token.text === ':') {
        this.atStart = true;
        return;
      }
    }
    this.continueStatement(word);
  }

  private beginStatement(word: string): void {
    switch (word) {
      case 'BEGIN':
      case 'LOOP':
      case 'REPEAT':
        this.openBlock(word);
        break;
      case 'IF':
      case 'CASE':
      case 'WHILE':
        this.blocks.push(word);
        break;
      case 'ELSE':
        this.atStart = true;
        break;
      case 'END':
        this.blocks.pop();
        break;
    }
  }

  private continueStatement(word: string): void {
    const block = this.blocks[this.blocks.length - 1];
    const inCase = this.caseExpressions.length > 0;
    if (word === 'CASE') {
      this.caseExpressions.push(this.parentheses);
    } else if (word === 'END') {
      if (this.afterValue && this.caseExpressions.at(-1) === this.parentheses) {
        this.caseExpressions.pop();
      }
    } else if (word === 'THEN' && !inCase) {
      this.atStart = true;
    } else if (word === 'DO' && block === 'WHILE' && this.afterValue && this.parentheses === 0) {
      // From here on it is like a LOOP, and a later `do` is a name.
      this.blocks.pop();
      this.openBlock('LOOP');
    } else if (word === 'REPEAT' && block === 'REPEAT' && isWord(this.previous, 'END')) {
      this.blocks.pop();
    } else if (word === 'FOR' && isWord(this.previous, 'HANDLER')) {
      this.condition = 'due';
    }
  }

  /** `SQLSTATE '23000', NOT FOUND`, and then the handler's statement. */
  private readCondition(word: string, token: Token): void {
    if (this.condition === 'due') {
      this.condition = ['NOT', 'SQLSTATE', 'VALUE'].includes(word) ? 'due' : 'done';
    } else if (token.text === ',') {
      this.condition = 'due';
    } else {
      this.condition = undefined;
      this.atStart = true;
    }
  }

  private openBlock(block: Block): void {
    this.blocks.push(block);
    this.atStart = true;
  }
}
