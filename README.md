# OpenVSDB

A free VS Code extension to browse and edit MySQL and SQLite databases from an Activity Bar sidebar tree and editor tabs.

## Features

**Browse and edit**

- Connection tree in the sidebar (connections, schemas, tables and views), with folders and environments (local, staging, production)
- Table grids with paging, sorting, filters, and a raw `WHERE`
- Insert, duplicate, edit, and delete rows. Changes are shown as SQL before they are written, and are saved all together or not at all
- An edit is refused when someone else changed the same value in the meantime
- Foreign keys are links: click a value to open the row it refers to, or a row's menu to open the rows that refer to it
- DDL viewer, export (CSV, TSV, JSON, SQL, Markdown), whole-database dumps, and SQL import

**Run SQL**

- Any `.sql` document can run on a connection. Choose it from the status bar or the line above the first statement, or start with **OpenVSDB: New Query**
- `Ctrl+Enter` (`Cmd+Enter`) runs the statement at the cursor, `Ctrl+Shift+Enter` (`Cmd+Shift+Enter`) the whole document or the selection
- Every document has its own database session, so `BEGIN`, `SET`, `USE`, and temporary tables work as expected. An open transaction shows in the status bar, and closing its document asks whether to commit
- Running queries can be cancelled, and are stopped on the server too
- Autocomplete for tables, columns, and aliases
- Results of simple `SELECT`s are editable
- Results stop at `openvsdb.query.rowLimit` rows (1000 by default); exports can still fetch everything

**Stay safe**

- Read-only connections: the database itself refuses changes. Production connections are read-only unless you turn that off
- Production connections that can write ask before every change, starting on Cancel so that a stray Enter does nothing
- Passwords live in VS Code's `SecretStorage`; SSH hosts have to be confirmed once and are refused when their key changes
- With SSL, the certificate has to be valid and belong to the server. For the certificates MySQL generates for itself, turn "Check server name" off

**Laravel**

- Projects in the workspace with a MySQL or SQLite database in `.env` are offered as connections, Sail port mapping included

**Chat**

- `#dbSchemas`, `#dbTable`, and `#dbQuery` let chat agents look at a database. They can only read

## Architecture (brief)

- `src/webview/` hosts the sidebar and the table tabs; the pages themselves are in `media/`. Messages between them are typed in `src/webview/protocol.ts`.
- `src/console/` runs `.sql` documents. A `SqlConsole` ties one document to one connection, one session, and one results panel.
- `src/db/` has one `DatabaseClient` per connection, for MySQL (`mysql2`) and SQLite. SQLite runs in a child process (`sqliteHost.ts`), because `node:sqlite` is synchronous and would freeze the extension host.
- `src/sql/` holds the lexer, and what builds on it: statement splitting, read-only checks, completion, and the SQL for reading and changing rows. Nothing there depends on VS Code.
- Connection settings are stored in `globalState` and follow Settings Sync. Passwords and SSH secrets are stored in `SecretStorage` only and stay on the machine.

## SSH integration API

The extension exports a small versioned API for extensions running in the same
VS Code extension host. `listSshEndpoints()` lists MySQL connections with enabled
SSH tunnels; `getSshEndpoint(id)` resolves one by ID. The API contains connection
metadata only and never exposes passwords or key passphrases. OpenTinker uses it
to offer SSH runtimes while keeping its execution host and Laravel path separate
from the database tunnel host.

## Build and run

```bash
npm install
npm run build
```

Then press `F5` in VS Code to launch the Extension Development Host.

`npm run dev` serves the webviews in a browser with made-up data: `/dev/explorer.html`, `/dev/table.html`, and `/dev/query.html`. Add `?prod`, `?readonly`, or `?single` to see other states.

## Requirements

VS Code 1.103 or newer. There are no native modules to build: SQLite comes with VS Code's own Node.js.

## Tests

```bash
npm test
```

The tests run against real SQLite files. Point them at a scratch MySQL database to run the same tests there too. **They drop and recreate that database**, so never use one you need:

```bash
OPENVSDB_TEST_MYSQL=mysql://root:secret@127.0.0.1:3306/scratch npm test
```
