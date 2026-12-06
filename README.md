<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Query and Update Attio CRM Records in DuckDB</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-attio/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-attio/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-attio/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-attio?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="docs/reference.md"><img src="https://img.shields.io/badge/docs-reference-D9A441" alt="SQL reference"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="License: 0BSD"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-attio</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

[Attio](https://attio.com) CRM as SQL. Query and update standard and custom object
records and list entries as ordinary DuckDB tables. Columns come from your
workspace's attribute definitions, including typed arrays, structs and record
relationships. Inspect objects, lists, members and attributes through metadata
tables and functions. Written in TypeScript; works with DuckDB and Haybarn.

<p align="center">
  <a href="https://query.farm/products/orchard/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Orchard: documentation and hosting for VGI workers" width="640">
    </picture>
  </a>
</p>

## Quick start

In **DuckDB 2.0.1**, attach the release for your platform. Replace the token
placeholder with your Attio API key:

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
  WITH PREFIX 'https://duckdb-extensions.query.farm';
INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'attio' (TYPE vgi,
  LOCATION 'github-auto://Query-farm/vgi-attio@v0.1.0',
  TOKEN 'your-attio-api-key',
  OBJECTS 'companies,people', LISTS '');

-- Discover objects and inspect the people schema.
SELECT api_slug, plural_noun FROM attio.meta.objects ORDER BY api_slug;
DESCRIBE attio.objects.people;

-- Query company records with typed attributes.
SELECT record_id, name, domains FROM attio.objects.companies LIMIT 10;

-- Follow a person's company relationship.
SELECT p.name.full_name AS person, c.name AS company
FROM attio.objects.people p
JOIN attio.objects.companies c ON p.company.target_record_id = c.record_id
LIMIT 10;
```

For **Haybarn 2.0.1rc3**, use `INSTALL vgi FROM community; LOAD vgi;`, then the same
attachment and queries. `OBJECTS` and `LISTS` accept comma-separated slugs, `'*'`
for all visible entities (the default), or `''` to disable discovery.

Object and list tables also accept `INSERT`, `UPDATE` and `DELETE`, returning
affected-row counts. **Each row commits separately; multirow writes have no
transaction or rollback.** After a failed or interrupted write, read back the
affected records before retrying. See [SQL writes](docs/reference.md#sql-writes)
for examples, NULL handling and recovery behavior. `RETURNING` is not supported.

## Credentials

Use an Attio workspace API key or a pre-issued OAuth bearer token. Export
`ATTIO_API_TOKEN` before starting DuckDB, or pass `TOKEN 'your-attio-api-key'`
on `ATTACH`. The attachment uses the same credential for discovery, reads and writes.

| Data | Read scopes | Write scope |
|---|---|---|
| Object metadata and records | `object_configuration:read`, `record_permission:read` | `record_permission:read-write` |
| List metadata and entries | `list_configuration:read`, `list_entry:read` | `list_entry:read-write` |
| Workspace members | `user_management:read` | — |

For writes, use the read-write permission in place of the corresponding read
permission, and retain configuration read access. DuckDB secrets work for
parameterized functions; table discovery needs an attach token or the worker's
environment variable. See [authentication](docs/reference.md#authentication)
for credential precedence and API endpoint configuration.

## Documentation

- [SQL reference](docs/reference.md): tables, functions, typed columns, filters and write semantics.
- [HTTP deployment](docs/deployment.md): Docker Compose, authentication, persistent state and recovery.
- [Development and verification](docs/development.md): checks, live tests, coverage and known limits.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects this worker to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

Requires Bun 1.3+, `uv` and `make`. To run from a checkout, use the absolute path
to `bin/vgi-attio-worker` as the attachment's `LOCATION`.

```sh
make build                    # install dependencies from the lockfile
make test-unit                # unit tests
make test-sql                 # SQL tests through Haybarn (stdio)
make test-sql TRANSPORT=http  # HTTP; also accepts launch
make test-stock               # stock DuckDB compatibility
make check                    # static checks, tests on all transports, metadata, hardening
```

Automated checks use a local Attio fixture. Live checks are separate; see the
[verification record](docs/development.md#verification-record) for tested scope.

## License

0BSD, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query.Farm LLC - https://query.farm
