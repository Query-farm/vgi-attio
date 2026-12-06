# Attio development and verification

[Back to the README](../README.md) · [SQL reference](reference.md) · [HTTP deployment](deployment.md)

Requires Bun 1.3+, `uv` and `make`. Run commands from the repository root.
See [AGENTS.md](../AGENTS.md) for the worker's contribution conventions.

## Checks

```sh
make check                  # static checks, unit tests, SQL on all transports, metadata, hardening
make test-unit              # Bun unit tests
make test-sql               # SQL assertions over stdio
make test-sql TRANSPORT=http # also accepts launch
make test-stock             # separate stock DuckDB 2.0.0 compatibility suite
make test-hardening         # HTTP authentication, concurrency, interruption and restart
make lint-explain LINT_ARGS='--format agent'
```

Automated checks use [the local Attio fixture](../test/mock_api/server.py) and
fixture-only tokens. The main SQL suite runs on **Haybarn 2.0.1rc3** over stdio,
launch/Unix socket, and HTTP. The stock compatibility and hardening suites use
**stock DuckDB 2.0.0** with the signed VGI extension from `query_farm`.

The metadata check also runs against a temporary fixture workspace, so examples
execute without live credentials or CRM data. Direct `vgi-lint` use against a real
workspace needs credentials and suitable object/list slugs. Agent/LLM checks are
optional and are not part of `make check`.

The metadata linter has documented exemptions for enumerating arbitrary
workspace-defined function columns and for identical attribute slugs having
different types on different objects. Tables expose their typed columns and
comments; binding and SQL tests validate those schemas.

## Coverage

Read tests cover discovery, column comments, token redaction, independent
selections, credential precedence, pagination, metadata paging, authentication,
rate limits, empty objects, custom schemas, nested values, timestamps, joins,
filter residuals, case-sensitive rechecks, malformed responses and errors.

Write tests cover records and list entries, typed values, clearing, replacement,
read-only fields, partial commits, more than 2,048 rows, multi-page mutations,
and INSERT SELECT from the destination table. HTTP hardening checks cover
concurrent SQL clients, an API commit followed by a lost reply or HTTP 503,
client interruption, and a killed worker restarted on the same state store.
Ambiguous writes and interrupted statements are not replayed automatically.

## Live checks

These commands are separate from automated checks and prompt for a token without
echoing it. The write checks create, update and delete their own temporary company
and verify cleanup; run them only with authorization to modify that workspace.

```sh
make test-live           # bounded read-only SQL smoke test
make test-live-sql-write # SQL INSERT, UPDATE, NULL clearing and DELETE with API readback
make test-live-api-write # direct API writes with SQL readback
```

Both write checks use a uniquely named record, avoid upserts, and include API
cleanup on failure. The read check reports schema information and pass/fail
counts without printing record values.

## Verification record

On 2026-12-06, `make check` passed: 27 unit tests, 190 SQL assertions on each of
stdio and launch, 153 on HTTP, a metadata score of 100/100 with zero errors or
warnings, and seven HTTP hardening checks. The separate stock DuckDB suite passed
33 read/write checks. The Docker container also passed a smoke check with a
read-only root filesystem, persistent state, authentication and an unprivileged
user.

Live checks passed on that date using stock DuckDB 2.0.0 and VGI `ebf28ead27`:
discovery of five object tables, sampled reads, record-ID filtering, four empty
objects, and company creation, updates, NULL clearing and deletion. API and SQL
readback confirmed cleanup. **List writes have fixture coverage only** because
the live workspace had no lists. These checks do not establish distributed
deployment or transactional recovery.

## Provenance

Initialized from [vgi-starter-typescript](https://github.com/Query-farm/vgi-starter-typescript)
version 1.4.1, source commit `0df9d374915bde9ed9608b9cce1952443a203676`.
Resolved dependencies at that baseline: `@query-farm/vgi` 0.52.1,
`@query-farm/vgi-rpc` 0.30.1 and `@query-farm/apache-arrow` 21.1.1.
The starter's baseline `make check` passed before implementation.

Keep the SDK and lockfile aligned with the extension protocol. Use
`make template-diff` to review starter updates instead of independently upgrading
the SDK minor version.
