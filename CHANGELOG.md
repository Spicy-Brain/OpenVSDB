# Changelog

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
- SSL connections check the server's name. For certificates MySQL generated itself, set **Server Name** or turn off **Check server name**.
- MySQL 8 servers without SSL may refuse to log in. Use SSL, an SSH tunnel, or allow cleartext authentication on a network you trust.
- SSH servers have to be confirmed the first time, and are refused if their key changes.
- SQL imports refuse files that are not UTF-8 or UTF-16.
- VS Code 1.103 or newer is required.
