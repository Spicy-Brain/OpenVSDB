import { SqlDialect } from './identifier';
import { Token, identifierName, isWord } from './lexer';

export const WRITE_VERBS = ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'];
const SELECT_VERBS = ['SELECT', 'VALUES', 'TABLE'];

/** PRAGMAs that only report, whatever they are asked about. */
const READ_PRAGMAS = new Set([
  'collation_list', 'compile_options', 'database_list', 'foreign_key_check', 'foreign_key_list',
  'function_list', 'index_info', 'index_list', 'index_xinfo', 'integrity_check', 'module_list',
  'pragma_list', 'quick_check', 'table_info', 'table_list', 'table_xinfo',
]);

/** Settings that only report when they are given no value. */
const SETTING_PRAGMAS = new Set([
  'application_id', 'auto_vacuum', 'busy_timeout', 'cache_size', 'data_version', 'defer_foreign_keys', 'encoding',
  'foreign_keys', 'freelist_count', 'journal_mode', 'journal_size_limit', 'locking_mode', 'max_page_count',
  'mmap_size', 'page_count', 'page_size', 'query_only', 'recursive_triggers', 'schema_version', 'secure_delete',
  'synchronous', 'temp_store', 'trusted_schema', 'user_version', 'wal_autocheckpoint',
]);

/**
 * Functions a "read" can call that affect the server, wait, read files or reach
 * other systems. A read-only transaction stops none of them.
 */
const UNSAFE_FUNCTIONS = new Set([
  'BENCHMARK', 'FTS3_TOKENIZER', 'GET_LOCK', 'LOAD_EXTENSION', 'LOAD_FILE', 'LOAD_REWRITE_RULES', 'MASTER_GTID_WAIT',
  'MASTER_POS_WAIT', 'NEXTVAL', 'OPTIMIZE', 'RELEASE_ALL_LOCKS', 'RELEASE_LOCK',
  'SERVICE_GET_READ_LOCKS', 'SERVICE_GET_WRITE_LOCKS', 'SERVICE_RELEASE_LOCKS', 'SETVAL', 'SLEEP', 'SOURCE_POS_WAIT',
  'SYS_EVAL', 'SYS_EXEC', 'SYS_GET', 'SYS_SET', 'WAIT_FOR_EXECUTED_GTID_SET', 'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS',
  'WRITEFILE',
]);
/** The same, for the plugins and components that come with whole families of them. */
const UNSAFE_FAMILIES =
  /^(?:ASYNCHRONOUS_CONNECTION_FAILOVER|AUDIT_API|AUDIT_LOG|AWS|FIREWALL|GEN_DICTIONARY|GROUP_REPLICATION|INNODB|KEYRING|LAMBDA|MASKING|MLE|MYSQLBACKUP|MYSQL_FIREWALL|OPTION_TRACKER|READ_FIREWALL|SET_FIREWALL|SPIDER|VERSION_TOKENS)_/;

/**
 * Session settings that change neither data nor how this check and the server
 * read the next statement. So never sql_mode, character sets, or anything
 * about transactions.
 */
const HARMLESS_SETTINGS = new Set([
  'cte_max_recursion_depth', 'default_week_format', 'div_precision_increment', 'group_concat_max_len',
  'information_schema_stats_expiry', 'innodb_lock_wait_timeout', 'lc_time_names', 'lock_wait_timeout',
  'max_execution_time', 'max_statement_time', 'optimizer_switch', 'profiling', 'sql_select_limit', 'time_zone',
]);

/**
 * Whether one statement provably only reads. Deliberately conservative: a false
 * negative means a query has to be run elsewhere, a false positive means a
 * "read-only" connection or AI tool writes. Callers still run it on a session
 * the database itself has made read-only; this check is the first of two locks.
 */
export function readsOnly(tokens: Token[], dialect: SqlDialect): boolean {
  if (!isHarmless(tokens, dialect)) {
    return false;
  }
  switch (leadingWord(tokens)) {
    case 'SELECT':
    case 'VALUES':
    case 'TABLE':
      return selectsOnly(tokens);
    case 'WITH':
      return SELECT_VERBS.includes(mainVerbOfCte(tokens) ?? '') && selectsOnly(tokens);
    case 'SHOW':
      return dialect === 'mysql';
    case 'DESCRIBE':
    case 'DESC':
      return dialect === 'mysql' && explainsOnly(tokens, dialect);
    case 'EXPLAIN':
      return explainsOnly(tokens, dialect);
    case 'PRAGMA':
      return dialect === 'sqlite' && reportsPragma(tokens);
    default:
      return false;
  }
}

/** `SET NAMES`, or a SET that assigns to user variables and harmless settings only. */
export function setsSessionOnly(tokens: Token[]): boolean {
  if (!isHarmless(tokens, 'mysql') || !selectsOnly(tokens)) {
    return false;
  }
  if (isWord(tokens[1], 'NAMES')) {
    return tokens.length === 3 || (tokens.length === 5 && isWord(tokens[3], 'COLLATE'));
  }

  // One SET takes several assignments, and `SET @a = 1, GLOBAL b = 2` is not
  // harmless because of how it starts.
  const starts = [1];
  let depth = 0;
  tokens.forEach((token, index) => {
    if (token.text === '(') {
      depth += 1;
    } else if (token.text === ')') {
      depth -= 1;
    } else if (token.text === ',' && depth === 0) {
      starts.push(index + 1);
    }
  });
  return starts.every((start) => isUserVariable(tokens, start) || isHarmlessSetting(tokens, start));
}

export function leadingWord(tokens: Token[]): string {
  const first = tokens.find((token) => token.text !== '(');
  return first?.kind === 'word' ? first.text.toUpperCase() : '';
}

/** The verb after a WITH clause's CTE list: the first one outside parentheses. */
export function mainVerbOfCte(tokens: Token[]): string | undefined {
  return withoutParentheses(tokens)
    .find((token) => isWord(token, ...SELECT_VERBS, ...WRITE_VERBS))
    ?.text.toUpperCase();
}

export function withoutParentheses(tokens: Token[]): Token[] {
  let depth = 0;
  return tokens.filter((token) => {
    if (token.text === '(') {
      depth += 1;
    } else if (token.text === ')') {
      depth -= 1;
    }
    return depth === 0;
  });
}

/**
 * Whether the tokens are all there is to it: one statement, and no /*! … *\/,
 * which the server executes and we don't parse.
 */
export function isPlainStatement(tokens: Token[]): boolean {
  const end = tokens.findIndex((token) => token.text === ';');
  return (
    !tokens.some((token) => token.kind === 'execComment') &&
    (end === -1 || tokens.slice(end).every((token) => token.text === ';'))
  );
}

/** Whether we understand all of the statement, and it calls nothing unsafe. */
function isHarmless(tokens: Token[], dialect: SqlDialect): boolean {
  return (
    isPlainStatement(tokens) &&
    !tokens.some(
      (token, index) =>
        // In `sleep 1.5e(5)` MySQL drops the number and calls the function.
        (dialect === 'mysql' && token.kind === 'number' && /\..*e[+-]?$/i.test(token.text)) ||
        (tokens[index + 1]?.text === '(' && isUnsafeFunction(token) && !namesCte(tokens, index)),
    ) &&
    (dialect !== 'sqlite' || !tableNames(tokens).some((index) => isUnsafePragmaTable(tokens, index)))
  );
}

/** `name (…) AS (` in a WITH clause: no call, whatever the name. */
function namesCte(tokens: Token[], index: number): boolean {
  let depth = 0;
  const close = tokens.findIndex((token, at) => {
    if (at > index) {
      depth += token.text === '(' ? 1 : token.text === ')' ? -1 : 0;
    }
    return at > index && depth === 0;
  });
  return isWord(tokens[close + 1], 'AS') && tokens[close + 2]?.text === '(';
}

function isUnsafeFunction(token: Token): boolean {
  if (token.kind !== 'word' && token.kind !== 'ident' && token.kind !== 'string') {
    return false;
  }
  // A server that compares names by collation takes the likes of Ś for an S.
  const name = identifierName(token).toUpperCase().normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
  return UNSAFE_FUNCTIONS.has(name) || UNSAFE_FAMILIES.test(name);
}

/** `SELECT * FROM pragma_optimize`: a PRAGMA in the shape of a table. */
function isUnsafePragmaTable(tokens: Token[], index: number): boolean {
  const name = identifierName(tokens[index]).toLowerCase();
  if (!name.startsWith('pragma_') || READ_PRAGMAS.has(name.slice('pragma_'.length))) {
    return false;
  }
  // The new value of a setting comes in parentheses, or as a condition on the
  // hidden column `arg`.
  const hasValue =
    (tokens[index + 1]?.text === '(' && tokens[index + 2]?.text !== ')') ||
    tokens.some((token) => identifierName(token).toLowerCase() === 'arg');
  return hasValue || !SETTING_PRAGMAS.has(name.slice('pragma_'.length));
}

/**
 * Where a SQLite statement names a table: after FROM, JOIN and IN, and after a
 * comma in a FROM clause. When in doubt it is one.
 */
function tableNames(tokens: Token[]): number[] {
  const found: number[] = [];
  /** For each open parenthesis, whether it is in a FROM clause by now. */
  const inFrom = [false];
  let expected = false;
  tokens.forEach((token, index) => {
    const wasExpected = expected;
    expected = false;
    if (isWord(token, 'FROM', 'JOIN')) {
      inFrom[inFrom.length - 1] = true;
      expected = true;
    } else if (isWord(token, 'IN')) {
      expected = true;
    } else if (isWord(token, 'SELECT', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT')) {
      // Not ON: another table can follow what it says about the last one.
      inFrom[inFrom.length - 1] = false;
    } else if (token.text === ',') {
      expected = inFrom[inFrom.length - 1];
    } else if (token.text === '(') {
      // `FROM (a, b)`, but not `IN (a, b)`
      expected = wasExpected && !isWord(tokens[index - 1], 'IN');
      inFrom.push(expected);
    } else if (token.text === ')') {
      inFrom.pop();
    } else if (token.text === '.') {
      expected = found.includes(index - 1);
    } else if (wasExpected) {
      found.push(index);
    }
  });
  return found;
}

/** A SELECT that locks no rows and puts its result nowhere but in variables. */
function selectsOnly(tokens: Token[]): boolean {
  return !tokens.some(
    (token, index) =>
      (isWord(token, 'INTO') && !goesToVariables(tokens, index + 1)) ||
      (isWord(token, 'FOR') && isWord(tokens[index + 1], 'UPDATE', 'SHARE')) ||
      (isWord(token, 'LOCK') && isWord(tokens[index + 1], 'IN')) ||
      // MariaDB: takes a number from a sequence.
      (isWord(token, 'VALUE') && isWord(tokens[index + 1], 'FOR')),
  );
}

/** `@a, @b` */
function goesToVariables(tokens: Token[], start: number): boolean {
  let at = start;
  while (isUserVariable(tokens, at)) {
    if (tokens[at + 2]?.text !== ',') {
      return true;
    }
    at += 3;
  }
  return false;
}

/** `@name`, and not `@@name`. */
function isUserVariable(tokens: Token[], at: number): boolean {
  return tokens[at]?.text === '@' && tokens[at + 1] !== undefined && tokens[at + 1].text !== '@';
}

/** `name =`, `SESSION name =` or `@@session.name =` */
function isHarmlessSetting(tokens: Token[], start: number): boolean {
  let at = start;
  if (tokens[at]?.text === '@' && tokens[at + 1]?.text === '@') {
    at += isWord(tokens[at + 2], 'SESSION', 'LOCAL') && tokens[at + 3]?.text === '.' ? 4 : 2;
  } else if (isWord(tokens[at], 'SESSION', 'LOCAL')) {
    at += 1;
  }
  const assigns = tokens[at + 1]?.text === '=' || (tokens[at + 1]?.text === ':' && tokens[at + 2]?.text === '=');
  return assigns && tokens[at].kind === 'word' && HARMLESS_SETTINGS.has(tokens[at].text.toLowerCase());
}

/** EXPLAIN and its other names, which also describe tables. */
function explainsOnly(tokens: Token[], dialect: SqlDialect): boolean {
  const isBody = (token: Token) => isWord(token, 'WITH', ...SELECT_VERBS, ...WRITE_VERBS);
  if (dialect === 'sqlite') {
    const body = tokens.slice(isWord(tokens[1], 'QUERY') ? 3 : 1);
    // Some PRAGMAs take effect while SQLite only prepares them.
    return body.length > 0 && (isBody(body[0]) || (isWord(body[0], 'PRAGMA') && reportsPragma(body)));
  }
  const at = tokens.findIndex(isBody);
  // EXPLAIN ANALYZE runs the statement it explains.
  const runs = tokens.some((token) => isWord(token, 'ANALYZE'));
  if (at === -1) {
    return !runs;
  }
  const writes = isWord(tokens[at], ...WRITE_VERBS);
  return selectsOnly(tokens.slice(0, at)) && (writes ? !runs : readsOnly(tokens.slice(at), dialect));
}

/** `PRAGMA [schema.]name`, or with `(…)` where that cannot be a new value. */
function reportsPragma(tokens: Token[]): boolean {
  const at = tokens[2]?.text === '.' ? 3 : 1;
  const name = tokens[at] ? identifierName(tokens[at]).toLowerCase() : '';
  const rest = tokens.slice(at + 1).filter((token) => token.text !== ';');
  return READ_PRAGMAS.has(name) ? !rest.some((token) => token.text === '=') : SETTING_PRAGMAS.has(name) && rest.length === 0;
}
