# Attio SQL reference

[Back to the README](../README.md) · [HTTP deployment](deployment.md) · [Development](development.md)

## Authentication

Use a workspace API key or a pre-issued OAuth bearer token. The worker does not
implement an OAuth authorization flow. Grant the scopes for the data you use:

| Data | Read scopes | Write scope |
|---|---|---|
| Object metadata and records | `object_configuration:read`, `record_permission:read` | `record_permission:read-write` |
| List metadata and entries | `list_configuration:read`, `list_entry:read` | `list_entry:read-write` |
| Workspace members | `user_management:read` | — |

For writes, use the read-write permission in place of the corresponding read permission, and retain configuration read access. See [Attio authentication](https://docs.attio.com/rest-api/guides/authentication).

For tables, pass `TOKEN` when attaching, or set `ATTIO_API_TOKEN` in the worker's
environment. VGI redacts the `TOKEN` option from catalog metadata and encrypts it
in the attachment's protocol state. For a local worker, the environment variable
avoids embedding the token in SQL.
Each attachment discovers its own schema and uses its own credentials for scans.

`API_URL` on the attachment overrides `ATTIO_API_URL` and the default
`https://api.attio.com/v2`. HTTP is supported only for loopback fixture servers;
remote endpoints require HTTPS. Redirects are not followed. Tokens never enter
our schema snapshot, bind state, or pagination state.

DuckDB secrets supply credentials for parameterized functions:

```sql
ATTACH 'attio' AS functions_crm (TYPE vgi,
  LOCATION '/absolute/path/to/vgi-attio/bin/vgi-attio-worker');
CREATE SECRET attio_credentials (TYPE attio, TOKEN 'your-attio-api-key');
SELECT count(*) FROM functions_crm.main.records('companies');
```

Without an attach token, functions prefer a DuckDB secret over the environment.
An explicit attach token takes precedence over SQL secrets. Table scans use only
the attach token or worker environment, so an unrelated SQL secret cannot switch
their workspace. DuckDB secrets become available during function binding; they
cannot supply catalog discovery in the installed SDK. An attachment without an
attach/environment token exposes the functions and metadata tables only. Use one
unscoped `attio` secret per connection for this function-only workflow.

## SQL interface

| Interface | Purpose |
|---|---|
| `attio.objects.<api_slug>` | Typed record table for each selected standard or custom object |
| `attio.lists.<api_slug>` | Typed entry table for each selected list |
| `attio.main.records(identifier, filter_json := '', sorts_json := '', page_size := 500)` | Typed records from an object slug or ID |
| `attio.main.entries(identifier, filter_json := '', sorts_json := '', page_size := 500)` | Typed list entries, with parent record references |
| `attio.main.attributes(target, identifier)` | Active field definitions and their SQL column names; target is `objects` or `lists` |
| `attio.meta.objects` | Available object IDs, slugs and display names |
| `attio.meta.lists` | Available list IDs, slugs and names |
| `attio.meta.members` | Workspace member IDs, names and email addresses |
| `attio.meta.attribute_types` | Built-in type mappings; no credentials needed |

`OBJECTS` and `LISTS` default to `'*'`, discovering every visible object and list.
Set either option to comma-separated slugs to limit discovery, or `''` to disable
it (for example, `LISTS ''` with an object-only token). Discovery reads definitions
and attributes, without downloading records. Names and columns remain fixed for
the attachment; detach and reattach to refresh them. Data is read live on every
query. Unknown selections or failed API requests fail attachment explicitly.

`records(...)` and `entries(...)` remain available for native Attio filter/sort
parameters, per-query page sizes, and entities outside the selected tables.

```sql
ATTACH 'attio' AS crm (TYPE vgi,
  LOCATION '/absolute/path/to/vgi-attio/bin/vgi-attio-worker',
  TOKEN 'your-attio-api-key', OBJECTS 'companies,people', LISTS 'sales');

SELECT api_slug, column_name, attribute_type, is_multiselect
FROM crm.main.attributes('objects', 'companies') ORDER BY api_slug;

SELECT p.name.full_name AS person, c.name AS company
FROM crm.objects.people p
JOIN crm.objects.companies c ON p.company.target_record_id = c.record_id;

SELECT c.name, s.entry_id
FROM crm.lists.sales s
JOIN crm.objects.companies c
  ON s.parent_object = 'companies' AND s.parent_record_id = c.record_id;
```

The last two examples assume the workspace's standard person/company relationship
and a `sales` list containing companies. Discover custom fields and list slugs
before querying them.

Native Attio filters and sorts are accepted as JSON text:

```sql
SELECT record_id, name
FROM attio.main.records('companies',
  filter_json := '{"name":{"$eq":"Acme"}}',
  sorts_json := '[{"attribute":"name","direction":"asc"}]',
  page_size := 100);
```

`page_size` must be 1–500 and controls request size, not the total result count.
Malformed JSON fails before making an API request. All pages are read until a
short page, including an extra empty request when the total is exactly divisible
by the page size.

## Column mapping and consistency

Records include `workspace_id`, `object_id`, `record_id`, `created_at`, `web_url`,
and `values_json`. Entries include `workspace_id`, `list_id`, `entry_id`,
`parent_record_id`, `parent_object`, `created_at`, and `values_json`.

Each active attribute becomes a column named after its API slug. An attribute
that collides with a reserved system name is prefixed `attribute_`; further
case-insensitive collisions get `__2`, `__3`, etc. `main.attributes` reports the
resolved column names. Tables capture metadata at attachment; parameterized functions refresh it at bind
time. Metadata is not inferred from sample rows. Empty objects therefore retain
their columns. Added attributes appear after reattachment; removed values become
NULL/empty arrays. Incompatible value-type changes fail the scan.

- Text, domain, email and normalized phone values become `VARCHAR`.
- Numbers and ratings become `DOUBLE`; checkboxes become `BOOLEAN`.
- Dates become `DATE`; timestamps become `TIMESTAMPTZ`, truncated to microseconds.
- Currency, names, locations, interactions, selects, statuses and references become structs.
- A record reference contains `target_object` and `target_record_id`.
- Currency preserves its code and numeric value as a `DOUBLE`, not an exact decimal.
- Multiselect attributes become arrays. Missing single values become `NULL`; missing multiselect values become `[]`.
- Unknown future types become JSON text. `values_json` retains raw values, provenance, and source timestamp precision.

Simple text/checkbox equality, numeric comparisons, and record-ID equality can
be sent to Attio as filters. Casts, nested fields, arrays, NULL predicates, and
unsupported expressions remain local. The SDK rechecks **every** pushed predicate.
The remote filter is frozen for each paginated scan; later dynamic SQL filters
are applied locally. No SQL `LIMIT` or `ORDER BY` hint is sent upstream.

Attio's REST query API returns all attributes, so SQL projection reduces Arrow
output, not upstream response size. Offset pagination is not a transactional
snapshot: concurrent CRM edits can cause skips or duplicates. There is no general
`updated_at` cursor, durable checkpoint, deletion feed, or persistent row cache here.
Record and entry IDs identify source entities, but we do not assert SQL primary
or foreign keys across nontransactional, paginated scans.

Read requests retry transient network failures, 429s and 5xx responses up to four
attempts, with a 30-second timeout per attempt. Both HTTP-date and numeric
`Retry-After` values are supported. A server wait longer than 30 seconds is
reported instead of retried early. Errors retain HTTP status and error code;
raw API error messages and tokens are not exposed.

## SQL writes

Object and list tables accept `INSERT`, `UPDATE` and `DELETE`. Use a token with
`record_permission:read-write` for records and `list_entry:read-write` for entries,
plus the corresponding object/list configuration read scopes. Metadata tables
and parameterized read functions remain read-only.

```sql
INSERT INTO attio.objects.companies (name) VALUES ('My company');
SELECT record_id, name FROM attio.objects.companies WHERE name = 'My company';
-- Use the returned ID for subsequent operations.
UPDATE attio.objects.companies
SET name = 'My renamed company', domains = ['example.com']
WHERE record_id = '<record UUID>';
DELETE FROM attio.objects.companies WHERE record_id = '<record UUID>';

INSERT INTO attio.lists.sales (parent_object, parent_record_id, stage)
VALUES ('companies', '<record UUID>', {'status_id': NULL, 'title': 'Lead'});
```

- Statements return affected-row counts. `RETURNING` is not supported; query the
  table afterward. Inserts always create, rather than upserting existing records.
- On INSERT, NULL and omitted columns are omitted from the API payload so Attio's
  defaults apply. On UPDATE, NULL clears an attribute; arrays replace all existing
  values, and `[]` clears a multiselect. Unchanged values are omitted from updates.
- IDs, creation timestamps, URLs, raw JSON, protected attributes, interactions and
  unknown future attribute types cannot be changed. List parent IDs are required
  on INSERT and immutable afterward. Column comments identify writable attributes.
- Structured attributes use the same SQL structs returned by reads. Select/status
  structs use their ID when present, otherwise their title. References require
  existing target IDs. Currency codes must match the attribute's configured
  currency, or be NULL to inherit it; they do not change that configuration.
- The worker captures and validates the complete SQL input before applying writes.
  This prevents its own writes from shifting an offset-paginated source scan.
  DuckDB sometimes supplies unchanged columns with nested UPDATEs; fingerprints
  from the scan exclude those columns from the API payload.
- Each row commits separately in Attio. There is **no atomic multirow transaction,
  rollback, or isolation from other CRM editors**. An API rejection can leave earlier
  rows committed; errors report the number confirmed. A timeout or 5xx has an
  uncertain outcome and is never automatically replayed. Only explicit 429
  rejections are retried, up to four attempts, respecting Retry-After.
- Staged batches use the VGI SDK's execution storage. Local workers use its shared
  SQLite store. Multiple HTTP hosts must use shared VGI storage and matching SDK
  signing configuration; independent per-host stores are not a supported deployment.
  This connector does not automatically resume interrupted statements. A failed or
  interrupted statement requires readback before retrying. A SQL interrupt can
  stop the client waiting while the remote statement finishes; it does not roll
  back writes. The worker checks the HTTP cancellation signal between rows and
  passes it to the API request; an in-flight request may already have committed.

After a failed or interrupted bulk statement, let outstanding work settle and
read back the affected records. Retry only rows verified not to have been applied;
do not blindly rerun the entire INSERT. Staging storage can contain CRM values,
including abandoned input after a process crash. Restrict access to the state
volume. To discard abandoned state, stop all workers and clients before replacing
the state volume; existing attachments must then be recreated.

## Scope

Notes, tasks, history retrieval, webhooks and Attio's native SQL endpoint
are outside this version.
