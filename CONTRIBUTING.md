# Contributing to OpenVSDB

## Build and run

```bash
npm install
npm run build
```

Then press `F5` in VS Code to launch the Extension Development Host.

`npm run dev` serves the webviews in a browser with made-up data: `/dev/explorer.html`, `/dev/table.html`, and `/dev/query.html`. Add `?prod`, `?readonly`, or `?single` to see other states.

VS Code 1.103 or newer. There are no native modules to build: SQLite comes with VS Code's own Node.js.

## Tests

```bash
npm test
```

The tests run against real SQLite files. Point them at a scratch MySQL database to run the same tests there too. **They drop and recreate that database**, so never use one you need:

```bash
OPENVSDB_TEST_MYSQL=mysql://root:secret@127.0.0.1:3306/scratch npm test
```

## Architecture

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
