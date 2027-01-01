# Changelog

## Unreleased

**Saved data**

- Long numbers you type are saved exactly. Integers of 17 digits or more, and decimals edited together with plain numbers, could be stored as a different number.
- Clicking a cell to edit it no longer ticks its row, so **Delete** removes only the rows you selected.
- Edits and deletes in SQLite tables without a primary key are refused if the row is no longer the one you saw.
- Paging through a sorted table no longer skips rows or shows them twice.
- **Filter by this value** finds the right rows for BIT, FLOAT and JSON columns, and "contains" takes `%` and `_` literally.
- Unsaved edits are no longer lost without a word when you close a table or run a query again, and Undo brings back what **Revert** took away.
- `now()` stores the right moment in TIMESTAMP columns when the server is in another time zone.

**Import and export**

- Importing a SQL file into SQLite could skip the rest of the file and still report success.
- Database dumps restore exactly, with OpenVSDB, `mysql` and `sqlite3`: triggers, routines, events, views, generated columns, full-text tables and unusual text included.
- A dump that could not include everything says what is missing.
- CSV exports of a database ask before they replace files, and a failed export leaves the old file as it was.
- Large MySQL imports are up to three times faster and can be cancelled.

**SQL files**

- **Run** always runs the statement you pointed at, also with several statements on a line, comments above it, or another editor in focus.
- **New Query** in a connection's menu works again.
- A file never takes over the connection of another file.
- Statements that contain a password are not added to the query history.
- Read-only connections can no longer be used to write files on the server or change its settings, and refuse fewer harmless statements.

**Connections**

- A server that does not answer no longer holds up the other connections.
- Lost connections are noticed and replaced, and you are told if a transaction went with them.
- SSH servers with an RSA or ECDSA key are no longer reported as changed.
- MySQL and SSH passwords are only ever sent to the server they were entered for. If you change the server, you are asked for them again.
- Queries through an SSH tunnel are about 45 ms faster each.
- Common errors say what to do instead of showing a code.

**Look and speed**

- The environment of a connection is a coloured strip along the top of its card, table and results, in place of the badge.
- Light, dark and high contrast themes are readable everywhere, and production stands out in all of them.
- The sidebar works at any width and keeps its place. The sidebar, table headers and cell menus can be used with the keyboard.
- Errors appear where you can see them.
- Wide tables open several times faster.
- The download is less than half the size, starts faster, and comes with the licences of the libraries it includes.

## 0.2.0

**New**

- Run queries from any `.sql` file, with autocomplete, run and explain at the cursor, commit and roll back. Each file has its own session.
- Review the SQL of grid edits before they are saved. Edits are saved together or not at all, and refused if someone else changed the same value.
- Foreign keys are links, in both directions.
- MySQL and SQLite databases in a Laravel project's `.env` are offered as connections, Sail included.
- SQLite runs in its own process, so a slow query no longer freezes VS Code.
- New icon.

**Check after updating**

- Production connections are now read-only, including ones you already have. You can turn this off per connection.
- SSL connections check the server's name. For a certificate MySQL generated itself, enter the server's `ca.pem` as **CA path** and turn off **Check server name**.
- MySQL 8 servers without SSL may refuse to log in. Use SSL, an SSH tunnel, or allow cleartext authentication on a network you trust.
- SSH servers have to be confirmed the first time, and are refused if their key changes.
- SQL imports refuse files that are not UTF-8 or UTF-16.
- VS Code 1.103 or newer is required.
