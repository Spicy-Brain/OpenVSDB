# OpenVSDB

**Browse, edit and query MySQL and SQLite without leaving VS Code.** Changed cells are shown as SQL before they are saved, and production is read-only until you say otherwise.

![A books table in OpenVSDB with three edited cells waiting for review](docs/images/hero.png)

No account, no telemetry. Passwords stay in VS Code's secret storage.

## Get started

1. Install OpenVSDB and click the database icon in the Activity Bar.
2. Press **+** to add a MySQL server or a SQLite file. Laravel projects are found from their `.env`, so you can just press **Add**.
3. Click a table to open it, or run **OpenVSDB: New Query** from the Command Palette.

## See the SQL before it runs

Change as many cells as you like, then review the exact statements. They are saved together or not at all, and an edit is refused if someone else changed the same value first.

![The review dialog listing three UPDATE statements](docs/images/review-changes.png)

## Hard to break production

Mark a connection as production and it turns red and read-only, enforced by the database itself. If you do allow changes, OpenVSDB asks before each one, starting on Cancel so a stray Enter does nothing.

![OpenVSDB asking before it runs an UPDATE on a production connection](docs/images/production.png)

## Your `.sql` files are the query editor

Pick a connection at the top of the file, then run one statement with `Ctrl+Enter` (`Cmd+Enter`), or the whole file with `Ctrl+Shift+Enter` (`Cmd+Shift+Enter`). Each file has its own session, so transactions and temporary tables work as you expect. Closing a file with an open transaction asks whether to commit.

![Two queries in a SQL file with their results beside them](docs/images/sql.png)

Autocomplete knows your tables, columns and aliases.

![Column suggestions for a table alias](docs/images/autocomplete.png)

## Everything else

- **Follow relationships.** Click a foreign key to open the row it points to, or list the rows that point back.
- **Find rows.** Sort, filter, or write your own `WHERE`.
- **Edit query results.** Results of simple `SELECT`s can be changed in place.
- **Stop slow queries.** Cancelling stops them on the server too.
- **Export and import.** CSV, TSV, JSON, SQL and Markdown, whole-database dumps, and SQL import.
- **Stay organised.** Folders, plus local, staging and production labels.
- **Use it with chat.** Agents can read your schema and data with `#dbSchemas`, `#dbTable` and `#dbQuery`. They cannot change anything.

## Works with

| Database | Connect with |
|---|---|
| MySQL | Direct, SSL, SSH tunnel, Laravel `.env`, Laravel Sail |
| SQLite | File, Laravel `.env` |

Needs VS Code 1.103 or newer. There is nothing else to install.

## Good to know

- Query results stop at 1,000 rows. Change this with the `openvsdb.query.rowLimit` setting; exports can still fetch everything.
- SSH servers have to be confirmed once, and are refused if their key changes.
- With SSL, the certificate has to be valid and belong to the server. If MySQL generated its own certificate, enter the server's `ca.pem` as **CA path** and turn off **Check server name**.
- Connections follow Settings Sync. Passwords and SSH secrets stay on the machine.

## Licence and support

Free for noncommercial use under the [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0).

Found a bug or want a feature? [Open an issue](https://github.com/Spicy-Brain/OpenVSDB/issues). To work on OpenVSDB, see [CONTRIBUTING.md](CONTRIBUTING.md).
