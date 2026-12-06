import {
  Arguments,
  type AttachOpaqueData,
  type AttachOptionSpec,
  batchFromColumns,
  type CatalogDescriptor,
  type FunctionInfo,
  type FunctionRegistry,
  field,
  ReadOnlyCatalogInterface,
  type SchemaDescriptor,
  schema,
  serializeBatch,
  type TableDescriptor,
  type TableInfo,
  type TransactionOpaqueData,
  utf8,
  type WriteOperation,
} from "@query-farm/vgi";
import { discoverCatalog, type EntitySchema, readCatalogSchema } from "./attio/catalog-schema.ts";
import { configFromSecrets, normalizeOptions } from "./attio/client.ts";
import { outputSchema, recordRowId } from "./attio/types.ts";
import { entriesScan, recordsScan } from "./functions.ts";
import { CATALOG_NAME, objectTags, SCHEMA_TAGS } from "./meta.ts";
import { ENTRY_WRITES, RECORD_WRITES } from "./writes.ts";

export const ATTACH_OPTIONS: AttachOptionSpec[] = [
  {
    name: "token",
    type: utf8(),
    secret: true,
    description:
      "Attio API key or OAuth bearer token for schema discovery, reads and writes. Falls back to ATTIO_API_TOKEN.",
  },
  {
    name: "api_url",
    type: utf8(),
    description: "Attio REST API root. Defaults to ATTIO_API_URL or https://api.attio.com/v2.",
  },
  {
    name: "objects",
    type: utf8(),
    default: "*",
    description: "Object slugs to expose as tables: '*' for all (default), comma-separated slugs, or empty to disable.",
  },
  {
    name: "lists",
    type: utf8(),
    default: "*",
    description: "List slugs to expose as tables: '*' for all (default), comma-separated slugs, or empty to disable.",
  },
];

function entityTable(entity: EntitySchema, entries: boolean): TableDescriptor {
  const path = entries ? "lists" : "objects";
  const sqlName = `attio.${path}."${entity.name.replaceAll('"', '""')}"`;
  return {
    name: entity.name,
    comment: `${entity.title}: live Attio ${entries ? "list entries" : "records"}. Columns are captured at attachment; reattach to refresh.`,
    columns: schema([...outputSchema(entity.attributes, entries).fields, recordRowId()]),
    function: entries ? entriesScan : recordsScan,
    insertFunction: (entries ? ENTRY_WRITES : RECORD_WRITES).insert,
    updateFunction: (entries ? ENTRY_WRITES : RECORD_WRITES).update,
    deleteFunction: (entries ? ENTRY_WRITES : RECORD_WRITES).delete,
    writeResultModes: { insert: "count", update: "count", delete: "count" },
    arguments: new Arguments(
      [],
      new Map<string, unknown>([
        ["identifier", entity.identifier],
        ["filter_json", ""],
        ["sorts_json", ""],
        ["page_size", 500n],
        ["schema_json", JSON.stringify(entity.attributes)],
      ]),
    ),
    tags: {
      ...objectTags({
        title: `Attio ${entity.title} ${entries ? "entries" : "records"}`,
        category: "api",
        keywords: `attio, crm, ${path}, ${entity.name}`,
        docLlm: `Live ${entries ? "entries" : "records"} from ${entity.title}. Query ${sqlName} with ordinary SQL. Attribute columns use the attachment's schema snapshot. Missing scalars are NULL, absent multiselect values are empty arrays. ${entries ? "Join parent_record_id to the parent object's record_id." : "record_id identifies an Attio record."} Reads stream API pages and are not transactional snapshots. INSERT/UPDATE/DELETE return affected-row counts without RETURNING; writes commit per row with no rollback. UPDATE NULL clears, arrays replace, and unchanged values are omitted. INSERT NULL uses API defaults. Reattach after schema changes.`,
        docMd: `## ${entity.title}\n\nRead live Attio ${path} through ${sqlName}.\n\nColumns come from authenticated workspace metadata at attachment. Nested values retain their structure. SQL filters are rechecked locally after safe predicates are sent upstream. Offset pagination can observe concurrent changes. Reattach to discover added, removed or changed attributes. INSERT, UPDATE and DELETE return affected-row counts; use SELECT afterward instead of RETURNING. Writes commit per row without rollback; an error may leave earlier rows committed. UPDATE NULL clears attributes and arrays replace existing values. INSERT NULL retains API defaults.`,
      }),
      "vgi.example_queries": JSON.stringify([
        {
          description: `Count ${entity.title}, including zero for an empty object or list`,
          sql: `SELECT count(*) AS row_count FROM ${sqlName}`,
        },
      ]),
    },
  };
}

function entitySchema(path: "objects" | "lists", entities: EntitySchema[]): SchemaDescriptor {
  const tables = entities.map((e) => entityTable(e, path === "lists"));
  const doc = `Live Attio ${path}, discovered from the authenticated workspace at attachment. Each API slug names a table with typed custom attribute columns. Use ordinary SQL filters and joins. Reattach to refresh schema metadata; rows are read live on every scan.`;
  return {
    path: [path],
    comment: `Workspace ${path} as typed tables with immediate INSERT, UPDATE and DELETE.`,
    tables,
    tags: {
      ...SCHEMA_TAGS,
      "vgi.title": `Attio ${path}`,
      "vgi.doc_llm": doc,
      "vgi.doc_md": `## Attio ${path}\n\n${doc}\n\nDiscovery uses the TOKEN attach option or ATTIO_API_TOKEN. The ${path.toUpperCase()} option selects '*' (all), comma-separated slugs, or an empty string to disable discovery.`,
      "vgi.example_queries": JSON.stringify(tables.flatMap((t) => JSON.parse(t.tags?.["vgi.example_queries"] ?? "[]"))),
    },
  };
}

/** The schema snapshot travels with the attach; no process-local workspace cache. */
export class AttioCatalog extends ReadOnlyCatalogInterface {
  override perAttachItemIds = true;
  override catalogContentsAttachIndependent = false;
  override supportsCatalogContents = false;

  constructor(
    private readonly descriptor: CatalogDescriptor,
    private readonly registry: FunctionRegistry,
  ) {
    super(descriptor, registry, { perAttachItemIds: true });
    for (const [path, fn] of [
      ["objects", recordsScan],
      ["lists", entriesScan],
      ...Object.values(RECORD_WRITES).map((fn) => ["objects", fn] as const),
      ...Object.values(ENTRY_WRITES).map((fn) => ["lists", fn] as const),
    ] as const) {
      registry.register(fn);
      registry.registerInSchema(fn, [path], CATALOG_NAME);
    }
  }

  override attachOptionSpecs(): AttachOptionSpec[] {
    return ATTACH_OPTIONS;
  }

  override async attach(
    name: string,
    options: Record<string, unknown> = {},
    dataVersionSpec?: string | null,
    implementationVersion?: string | null,
    clientCapabilities?: Uint8Array | null,
  ) {
    const opts = normalizeOptions(options);
    const config =
      opts.token !== undefined || process.env.ATTIO_API_TOKEN !== undefined ? configFromSecrets({}, opts, true) : null;
    const snapshot = await discoverCatalog(config, opts);
    const result = await super.attach(name, options, dataVersionSpec, implementationVersion, clientCapabilities);
    return { ...result, attach_opaque_data: new TextEncoder().encode(JSON.stringify(snapshot)) };
  }

  private delegate(attach: AttachOpaqueData): ReadOnlyCatalogInterface {
    const snapshot = readCatalogSchema(attach);
    return new ReadOnlyCatalogInterface(
      {
        ...this.descriptor,
        schemas: [
          ...this.descriptor.schemas,
          entitySchema("objects", snapshot.objects),
          entitySchema("lists", snapshot.lists),
        ],
      },
      this.registry,
      { perAttachItemIds: true },
    );
  }

  override schemas(attach: AttachOpaqueData, tx?: TransactionOpaqueData) {
    return this.delegate(attach).schemas(attach, tx);
  }
  override schemaGet(attach: AttachOpaqueData, path: string[], tx?: TransactionOpaqueData) {
    return this.delegate(attach).schemaGet(attach, path, tx);
  }
  override async schemaContentsTables(attach: AttachOpaqueData, path: string[], tx?: TransactionOpaqueData) {
    return (await this.delegate(attach).schemaContentsTables(attach, path, tx)).map((table) => this.writeHooks(table));
  }
  // The descriptor advertises hidden handlers; hook lookup supplies the target ID.
  private writeHooks(table: TableInfo): TableInfo {
    return { ...table, insert_function: null, update_function: null, delete_function: null };
  }
  private writeFunctionGet(attach: AttachOpaqueData, path: string[], name: string, operation: WriteOperation) {
    if (path.length !== 1 || (path[0] !== "objects" && path[0] !== "lists"))
      throw new Error("Attio metadata tables are read-only");
    const entity = readCatalogSchema(attach)[path[0]].find((e) => e.name.toLowerCase() === name.toLowerCase());
    if (!entity) throw new Error("Attio write target not found in attachment");
    const fn = (path[0] === "lists" ? ENTRY_WRITES : RECORD_WRITES)[operation];
    return {
      function_name: fn.meta.name,
      arguments: serializeBatch(batchFromColumns({ arg_0: [entity.identifier] }, schema([field("arg_0", utf8())]))),
      required_extensions: [],
      schema_path: path,
    };
  }
  override tableInsertFunctionGet(attach: AttachOpaqueData, path: string[], name: string) {
    return this.writeFunctionGet(attach, path, name, "insert");
  }
  override tableUpdateFunctionGet(attach: AttachOpaqueData, path: string[], name: string) {
    return this.writeFunctionGet(attach, path, name, "update");
  }
  override tableDeleteFunctionGet(attach: AttachOpaqueData, path: string[], name: string) {
    return this.writeFunctionGet(attach, path, name, "delete");
  }
  override schemaContentsFunctions(
    attach: AttachOpaqueData,
    path: string[],
    type: string,
    tx?: TransactionOpaqueData,
  ): FunctionInfo[] {
    return this.delegate(attach).schemaContentsFunctions(attach, path, type, tx);
  }
  override async tableGet(
    attach: AttachOpaqueData,
    path: string[],
    name: string,
    atUnit?: string,
    atValue?: string,
    tx?: TransactionOpaqueData,
  ) {
    const result = await this.delegate(attach).tableGet(attach, path, name, atUnit, atValue, tx);
    if (!result && (path[0] === "objects" || path[0] === "lists") && !readCatalogSchema(attach)[path[0]].length)
      throw new Error(
        "No Attio tables were discovered for this schema. Reattach with TOKEN (or ATTIO_API_TOKEN) and the desired OBJECTS/LISTS selection. DuckDB secrets are available to functions, not catalog discovery.",
      );
    return result ? this.writeHooks(result) : result;
  }
  override tableScanFunctionGet(
    attach: AttachOpaqueData,
    path: string[],
    name: string,
    atUnit?: string,
    atValue?: string,
    tx?: TransactionOpaqueData,
  ) {
    return this.delegate(attach).tableScanFunctionGet(attach, path, name, atUnit, atValue, tx);
  }
}
