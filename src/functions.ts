import { Bool } from "@query-farm/apache-arrow";
import {
  batchFromRows,
  defineTableFunction,
  int64,
  schema,
  type TableDescriptor,
  utf8,
  type VgiFunction,
  type VgiSchema,
} from "@query-farm/vgi";
import {
  attributes,
  callConfig,
  type JsonObject,
  object,
  request,
  rows,
  SECRET_TYPE,
  segment,
} from "./attio/client.ts";
import { remoteFilter } from "./attio/filters.ts";
import { rowIdentity } from "./attio/row-identity.ts";
import { type Attribute, decodeRecord, describeAttributes, outputSchema, recordRowId } from "./attio/types.ts";
import { column, objectTags } from "./meta.ts";

const encode = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
const decode = (data: Uint8Array | null | undefined) => JSON.parse(new TextDecoder().decode(data ?? undefined));

export function queryJson(value: string | null, array: boolean): JsonObject | JsonObject[] | undefined {
  if (!value) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`Attio ${array ? "sorts_json" : "filter_json"} must be valid JSON`);
  }
  if (!array) return object(parsed, "filter_json");
  if (!Array.isArray(parsed)) throw new Error("Attio sorts_json must be a JSON array");
  return parsed.map((v) => object(v, "sort"));
}

interface ScanArgs {
  identifier: string;
  filter_json: string;
  sorts_json: string;
  page_size: bigint;
  schema_json?: string;
}
interface ScanState {
  offset: number;
  done: boolean;
  started: boolean;
  remote: string;
}

const DYNAMIC_DOC =
  "Columns are determined from Attio attribute metadata at bind time, including for empty objects. " +
  "Records include workspace_id, object_id, record_id, created_at (`TIMESTAMPTZ`), web_url and values_json (`VARCHAR` JSON). " +
  "Entries include workspace_id, list_id, entry_id, parent_record_id, parent_object, created_at and values_json. " +
  "Attribute columns use api_slug; collisions with system names are prefixed attribute_, with __2 suffixes for remaining collisions. " +
  "Text/domain/email/phone become `VARCHAR`, numbers/ratings `DOUBLE`, checkbox `BOOLEAN`, dates `DATE`, timestamps `TIMESTAMPTZ`. " +
  "Currency, names, locations, interactions, selects, statuses and references become `STRUCT`s; multiselect attributes become lists. " +
  "Missing scalar values are NULL, missing multiselect values are []. Unknown types use JSON text. " +
  "values_json preserves raw values and provenance. Currency values use `DOUBLE`; timestamps are truncated to microseconds.";

function scan(entries: boolean, catalogTable = false): VgiFunction {
  const name = (entries ? "entries" : "records") + (catalogTable ? "_scan" : "");
  const target = entries ? "lists" : "objects";
  return defineTableFunction<ScanArgs, ScanState>({
    name,
    description: `Read every ${entries ? "list entry" : "record"} with typed workspace-defined attribute columns`,
    args: {
      identifier: utf8(),
      filter_json: utf8(),
      sorts_json: utf8(),
      page_size: int64(),
      ...(catalogTable ? { schema_json: utf8() } : {}),
    },
    argDefaults: { filter_json: "", sorts_json: "", page_size: 500 },
    argDocs: {
      ...(catalogTable ? { schema_json: "Attribute schema captured by this catalog attachment." } : {}),
      identifier: `Attio ${entries ? "list" : "object"} slug or ID. Must be a nonempty constant.`,
      filter_json:
        "Optional Attio filter object as JSON text; combined with safe SQL WHERE pushdown. Empty string means no explicit filter.",
      sorts_json: "Optional Attio sorts array as JSON text. Empty string uses the API's default order.",
      page_size: "API rows per request (1–500, default 500). All pages are read; this is not a total row limit.",
    },
    argConstraints: { page_size: { ge: 1, le: 500 } },
    requiredSecrets: catalogTable ? [] : [SECRET_TYPE],
    filterPushdown: true,
    autoApplyFilters: true,
    projectionPushdown: true,
    onBind: async (params) => {
      segment(params.args.identifier);
      queryJson(params.args.filter_json, false);
      queryJson(params.args.sorts_json, true);
      const cfg = callConfig(params.secrets, params.bindCall.attach_opaque_data, catalogTable);
      const attrs = catalogTable
        ? (JSON.parse(params.args.schema_json as string) as Attribute[])
        : describeAttributes(await attributes(cfg, target, params.args.identifier));
      const columns = outputSchema(attrs, entries);
      return {
        outputSchema: catalogTable ? schema([...columns.fields, recordRowId()]) : columns,
        opaqueData: encode(attrs),
      };
    },
    initialState: () => ({ offset: 0, done: false, started: false, remote: "" }),
    process: async (params, state, out) => {
      if (state.done) {
        out.finish();
        return;
      }
      const attrs = decode(params.initCall.bind_opaque_data) as Attribute[];
      if (!state.started) {
        const explicit = queryJson(params.args.filter_json, false);
        const pushed = remoteFilter(params.pushdownFilters, attrs, entries);
        state.remote = JSON.stringify(explicit && pushed ? { $and: [explicit, pushed] } : (explicit ?? pushed ?? null));
        state.started = true;
      }
      // Keep the remote filter fixed across pages. Later join-filter deltas are
      // still applied by the SDK, without shifting the API's offset window.
      const filter = JSON.parse(state.remote) as JsonObject | null;
      const sorts = queryJson(params.args.sorts_json, true);
      const pageSize = Number(params.args.page_size);
      const page = rows(
        await request(
          callConfig(params.secrets, params.initCall.bind_call.attach_opaque_data, catalogTable),
          `/${target}/${segment(params.args.identifier)}/${entries ? "entries" : "records"}/query`,
          {
            limit: pageSize,
            offset: state.offset,
            ...(filter ? { filter } : {}),
            ...(sorts ? { sorts } : {}),
          },
        ),
      );
      state.offset += pageSize;
      state.done = page.length < pageSize;
      if (!page.length) {
        out.finish();
        return;
      }
      out.emit(
        batchFromRows(
          page.map((r) => {
            const row = decodeRecord(r, attrs, entries);
            return catalogTable && params.outputSchema.fields.some((field) => field.name === "rowid")
              ? { ...row, rowid: rowIdentity(row, entries) }
              : row;
          }),
          params.outputSchema,
        ),
      );
    },
    tags: {
      ...objectTags({
        title: entries ? "Read Attio List Entries" : "Read Attio Records",
        category: "api",
        keywords: `attio, crm, ${name}, custom attributes, pagination, filter pushdown`,
        docLlm: `${name}(identifier, filter_json := '', sorts_json := '', page_size := 500) streams all matching ${name}. ${DYNAMIC_DOC} Requires a TOKEN attach option, an attio secret, or ATTIO_API_TOKEN. Offset scans are not consistent snapshots. Only safe scalar comparisons are sent upstream; all pushed predicates are rechecked locally. SQL LIMIT and ORDER BY are not translated.`,
        docMd: `## ${name}\n\nRead all ${name}, streaming one API page per Arrow batch.\n\n${DYNAMIC_DOC}\n\nUse a read-only attio secret. filter_json and sorts_json accept native Attio JSON. SQL filtering is rechecked locally; there is no transactional snapshot or updated_at incremental cursor.`,
      }),
      "vgi.result_dynamic_columns_md":
        DYNAMIC_DOC +
        "\n\n| Name | Type | Description |\n|---|---|---|\n" +
        "| workspace_id | `VARCHAR` | Workspace identifier. |\n" +
        (entries
          ? "| list_id | `VARCHAR` | List identifier. |\n| entry_id | `VARCHAR` | List-entry identifier. |\n| parent_record_id | `VARCHAR` | Referenced parent record. |\n| parent_object | `VARCHAR` | Parent object identifier. |\n"
          : "| object_id | `VARCHAR` | Object identifier. |\n| record_id | `VARCHAR` | Record identifier. |\n| web_url | `VARCHAR` | Link to the Attio record. |\n") +
        "| created_at | `TIMESTAMPTZ` | Creation time at microsecond precision. |\n| values_json | `VARCHAR` | Source values and provenance as JSON. |\n| <attribute slug> | Metadata-dependent | One typed column per active workspace attribute. Discover names and types with attributes(); inspect the full bound schema with DESCRIBE. |",
    },
    examples: entries
      ? [
          {
            sql: "SELECT parent_object, count(*) AS entries FROM attio.main.entries('sales') GROUP BY parent_object ORDER BY parent_object",
            description: "Count sales list entries by parent object",
          },
        ]
      : [
          {
            sql: "SELECT record_id, name FROM attio.main.records('companies') WHERE name = 'Acme' ORDER BY record_id",
            description: "Find companies by name",
          },
          {
            sql: "SELECT count(*) AS people FROM attio.main.records('people', page_size := 100)",
            description: "Count people across all pages",
          },
        ],
  });
}

export const records = scan(false);
export const entries = scan(true);
export const recordsScan = scan(false, true);
export const entriesScan = scan(true, true);

interface MetaArgs {
  target: string;
  identifier: string;
}
type MetaKind = "objects" | "lists" | "attributes" | "members";
const metadataFields: Record<MetaKind, VgiSchema> = {
  objects: schema([
    column("object_id", utf8(), "Object UUID."),
    column("api_slug", utf8(), "Object API slug used by records()."),
    column("singular_noun", utf8(), "Singular display name."),
    column("plural_noun", utf8(), "Plural display name."),
  ]),
  lists: schema([
    column("list_id", utf8(), "List UUID."),
    column("api_slug", utf8(), "List API slug used by entries()."),
    column("name", utf8(), "List display name."),
  ]),
  attributes: schema([
    column("attribute_id", utf8(), "Attribute UUID."),
    column("api_slug", utf8(), "Attribute API slug."),
    column("column_name", utf8(), "SQL column after resolving system-name collisions."),
    column("title", utf8(), "Attribute display title."),
    column("attribute_type", utf8(), "Attio attribute type."),
    column("is_multiselect", new Bool(), "Whether the SQL column contains a list."),
    column("description", utf8(), "Workspace attribute description."),
  ]),
  members: schema([
    column("workspace_member_id", utf8(), "Workspace member UUID."),
    column("first_name", utf8(), "Member first name."),
    column("last_name", utf8(), "Member last name."),
    column("email_address", utf8(), "Member email address."),
  ]),
};

function metadata(kind: MetaKind): VgiFunction {
  const fields = metadataFields[kind];
  const attr = kind === "attributes";
  const sql = attr
    ? "SELECT api_slug, attribute_type, is_multiselect FROM attio.main.attributes('objects', 'companies') ORDER BY api_slug"
    : kind === "members"
      ? "SELECT workspace_member_id, email_address FROM attio.meta.members ORDER BY email_address"
      : `SELECT api_slug, ${kind === "objects" ? "plural_noun" : "name"} FROM attio.meta.${kind} ORDER BY api_slug`;
  return defineTableFunction<MetaArgs, { done: boolean }>({
    name: kind,
    description: `Discover Attio ${kind} visible to the current token`,
    ...(attr
      ? {
          args: { target: utf8(), identifier: utf8() },
          argDocs: { target: "'objects' or 'lists'.", identifier: "Object or list slug or ID." },
          argConstraints: { target: { choices: ["objects", "lists"] } },
        }
      : {}),
    requiredSecrets: [SECRET_TYPE],
    onBind: () => ({ outputSchema: fields }),
    initialState: () => ({ done: false }),
    process: async (params, state, out) => {
      if (state.done) {
        out.finish();
        return;
      }
      const cfg = callConfig(params.secrets, params.initCall.bind_call.attach_opaque_data);
      const source = attr
        ? await attributes(cfg, params.args.target, params.args.identifier)
        : rows(await request(cfg, kind === "members" ? "/workspace_members" : `/${kind}`));
      const mapped = attr ? describeAttributes(source) : [];
      const result = source
        .filter((r) => !attr || r.is_archived !== true)
        .map((r, i) => {
          const id = object(r.id, "metadata id");
          if (attr)
            return {
              attribute_id: id.attribute_id,
              api_slug: r.api_slug,
              column_name: mapped[i]?.column,
              title: r.title,
              attribute_type: r.type,
              is_multiselect: r.is_multiselect,
              description: r.description ?? null,
            };
          return { ...r, ...id };
        });
      state.done = true;
      if (result.length) out.emit(batchFromRows(result, params.outputSchema));
      else out.finish();
    },
    tags: {
      ...objectTags({
        title: `Discover Attio ${kind[0]?.toUpperCase()}${kind.slice(1)}`,
        category: "api",
        keywords: `attio, crm, metadata, discover, ${kind}`,
        docLlm: `${kind}(${attr ? "target, identifier" : ""}) lists ${kind} visible to your Attio token. ${attr ? "Use target objects or lists and the corresponding slug or ID. Archived attributes are excluded. column_name matches records()/entries()." : "No arguments. Use these IDs and slugs to query the workspace."} Requires a TOKEN attach option, an attio secret, or ATTIO_API_TOKEN.`,
        docMd: `## ${kind}\n\nDiscover workspace ${kind}. ${attr ? "Pass target ('objects' or 'lists') and an identifier. Results include SQL column names, types and multiplicity; archived fields are excluded." : "Use the returned identifiers in related Attio queries."}\n\nAuthentication uses the TOKEN attach option, an attio secret, or ATTIO_API_TOKEN.`,
      }),
      "vgi.result_columns_schema": JSON.stringify(
        fields.fields.map((f) => ({
          name: f.name,
          type: f.type.typeId === 6 ? "BOOLEAN" : "VARCHAR",
          description: f.metadata.get("comment"),
        })),
      ),
    },
    examples: [{ sql, description: `Explore workspace ${kind}` }],
  });
}

export const META_TABLES: TableDescriptor[] = (["objects", "lists", "members"] as const).map((name) => {
  const fn = metadata(name);
  return {
    name,
    function: fn,
    columns: metadataFields[name],
    comment: `Workspace ${name} visible to the current token.`,
    tags: { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(fn.meta.examples ?? []) },
    columnComments: Object.fromEntries(
      metadataFields[name].fields.map((f) => [f.name, f.metadata.get("comment") ?? ""]),
    ),
  };
});
export const FUNCTIONS: VgiFunction[] = [records, entries, metadata("attributes")];
