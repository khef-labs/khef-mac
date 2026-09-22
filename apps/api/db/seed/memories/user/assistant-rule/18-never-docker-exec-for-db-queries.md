---
project: user
handle: never-docker-exec-for-db-queries
title: Never use docker exec or psql for database queries
type: assistant-rule
tags: [rules, database, docker, mcp]
sync_to_codex: true
visibility: public
---
**IMPORTANT:** Never use `docker exec`, `psql`, or any shell-based database access to query the khef database (dev OR test). Always use the dedicated MCP query tools instead.

## Dev DB (port 5533)

| Tool | Schema | Use For |
|------|--------|---------|
| `query_khef` | public | Memories, projects, tags, relations, configs, sessions, settings |
| `query_kvec` | kvec | Vector collections, tracked files, chunks, embeddings |
| `query_kdag` | kdag | Job definitions, jobs, runs, steps, inputs, outputs |
| `list_tables` | all | Discover tables/views with row counts |
| `describe_table` | all | Get columns, types, constraints, indexes |

## Test DB (port 5435, ephemeral tmpfs — `khef_test`)

| Tool | Schema | Use For |
|------|--------|---------|
| `query_test_db` | public/kvec/kdag (via `schema` arg) | Any read-only SQL against the test DB |
| `list_test_tables` | all | Discover test-DB tables/views |
| `describe_test_table` | all | Inspect test-DB columns / constraints / indexes |

Defaults to `postgresql://postgres@localhost:5435/khef_test`; override with `KHEF_TEST_DATABASE_URL` in `~/.claude.json` → `mcpServers.khef.env` if your test DB is bound elsewhere.

Ports come from `apps/api/.env` (`POSTGRES_PORT`, `TEST_POSTGRES_PORT`) — check there rather than trusting the numbers here if a connection is refused.

Use the test-DB tools whenever you need to inspect post-migration state, verify test fixtures, or confirm that something a test wrote actually landed. `docker exec khef-test psql ...` is never the right answer.

## Why

- MCP tools are read-only by design — no risk of accidental writes
- Results are structured and readable in conversation context
- No need to know container names, ports, or connection strings
- `describe_table` / `describe_test_table` replaces `\d tablename` in psql
- `list_tables` / `list_test_tables` replaces `\dt` in psql

## Common Substitutions

| Instead of | Use |
|------------|-----|
| `docker exec khef psql -c "\d table"` | `describe_table(table: "table")` |
| `docker exec khef psql -c "\dt"` | `list_tables()` |
| `docker exec khef psql -c "SELECT ..."` | `query_khef(sql: "SELECT ...")` |
| `docker exec khef-test psql -c "\d table"` | `describe_test_table(table: "table")` |
| `docker exec khef-test psql -c "\dt"` | `list_test_tables()` |
| `docker exec khef-test psql -c "SELECT ..."` | `query_test_db(sql: "SELECT ...")` |
| `docker exec khef-test psql -c "SELECT * FROM kdag.foo"` | `query_test_db(sql: "SELECT * FROM foo", schema: "kdag")` |

This rule applies to all database interactions on both the dev and test databases — schema inspection, data queries, and debugging. The MCP tools cover every read-only use case.
