---
project: user
handle: never-docker-exec-for-db-queries
title: Never use docker exec or psql for database queries
type: assistant-rule
tags: [rules, database, docker, mcp]
sync_to_codex: true
visibility: public
---
Never use `docker exec`, `psql`, or other shell-based access to query the Khef dev or test database. Use the read-only MCP tools for data, schema, and test-fixture inspection:

| Database | Query tools | Schema tools |
|----------|-------------|--------------|
| Dev | `query_khef` (public), `query_kvec` (kvec), `query_kdag` (kdag) | `list_tables`, `describe_table` |
| Test | `query_test_db` (public, kvec, or kdag via `schema`) | `list_test_tables`, `describe_test_table` |

For example, replace `psql` queries with `query_khef(sql: "SELECT ...")` or `query_test_db(sql: "SELECT ...", schema: "kdag")`; use `describe_table`/`describe_test_table` instead of `\d`, and `list_tables`/`list_test_tables` instead of `\dt`. Use test tools to verify migrations, fixtures, and writes made by tests.

Dev and test ports are configured by `POSTGRES_PORT` and `TEST_POSTGRES_PORT` in `apps/api/.env` (commonly 5533 and 5435). The test MCP connection defaults to `postgresql://postgres@localhost:5435/khef_test`; if it differs, check `KHEF_TEST_DATABASE_URL` in the Khef MCP environment. Check the current configuration before relying on a port number.
