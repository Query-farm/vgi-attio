/**
 * Discovery metadata: the one file to edit when you rename or extend the worker.
 *
 * DuckDB, coding agents and the `vgi-lint` metadata checker all read these
 * tags. Keep every object documented and `make lint-explain` stays at 100.
 *
 * - Catalog-level tags (title, license, author, links, long description) live in
 *   `CATALOG_TAGS` below.
 * - Every function carries `objectTags(...)`: a title, a category from
 *   `SCHEMA_CATEGORIES`, search keywords, and LLM- and human-facing docs.
 */

import { field, type VgiDataType, type VgiField } from "@query-farm/vgi";

export const CATALOG_NAME = "attio";
export const VERSION = "0.1.1";

export const SOURCE_URL = "https://github.com/Query-farm/vgi-attio";

/**
 * Categories group functions in docs and agent tools. Every object's
 * `vgi.category` must name one of these.
 */
export const SCHEMA_CATEGORIES = [
  { name: "api", title: "REST APIs", description: "Table functions that read from HTTP APIs." },
] as const;

export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];

/** Turn `"a, b, c"` into the JSON array string `vgi.keywords` requires. */
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/** Build the standard per-object discovery tags. */
export function objectTags(opts: {
  title: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
}): Record<string, string> {
  return {
    "vgi.title": opts.title,
    domain: "crm",
    "vgi.category": opts.category,
    "vgi.keywords": keywordsArray(opts.keywords),
    "vgi.doc_llm": opts.docLlm,
    "vgi.doc_md": opts.docMd,
  };
}

/** Build an Arrow field whose `comment` shows up in DuckDB's `DESCRIBE` and agent tools. */
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}

export const CATALOG_DOC_LLM =
  "Read Attio CRM data through REST API v2: objects and lists are typed catalog tables discovered at ATTACH. Includes object/list " +
  "discovery, attribute schemas, and workspace members. Standard and custom objects share the same " +
  "records(identifier) interface. Columns preserve arrays and structured relationships. Requires an " +
  "TOKEN attach option or ATTIO_API_TOKEN for table discovery; parameterized functions also support an attio DuckDB secret. API reads use bounded retries and " +
  "offset pagination; scans are not transactionally consistent. Object/list tables accept INSERT, UPDATE and DELETE with affected-row counts (no RETURNING). Writes commit per row without rollback; only 429 rejections are retried. Native SQL is not used.";
export const CATALOG_DOC_MD =
  "# Attio CRM as SQL\n\n" +
  CATALOG_DOC_LLM +
  "\n\n" +
  "## Data model\n\nUse typed workspace data to analyze sales pipelines, join contacts to companies, " +
  "and combine CRM data with local files. Object attributes describe customer facts; list-specific " +
  "attributes describe a business process. Arrays and relationship identifiers are preserved.\n\n" +
  "## Authentication and consistency\n\nUse a workspace API key or pre-issued OAuth token with read scopes, plus record_permission:read-write or list_entry:read-write for mutations. " +
  "Paginated reads reflect live data, without a cross-page snapshot. Reattach to refresh table schemas; parameterized functions bind fresh metadata. " +
  "See [Attio REST API](https://docs.attio.com/rest-api/overview) and " +
  "[authentication](https://docs.attio.com/rest-api/guides/authentication).";
export const CATALOG_COMMENT =
  "Read Attio CRM records, custom objects, list entries and workspace metadata from SQL, with typed " +
  "attributes, relationship IDs, pagination and conservative filter pushdown.";
export const SCHEMA_COMMENT = "Read-only Attio CRM queries and workspace metadata discovery.";
export const SCHEMA_DOC_LLM =
  "Parameterized readers for live Attio CRM data and attribute discovery. Pass an object or list " +
  "identifier to bind its workspace-specific columns. Use this schema when exploring custom entities " +
  "or applying native API filters. Typed values preserve relationships and multiplicity; raw JSON " +
  "retains provenance. Authentication uses the TOKEN attach option, an attio secret, or ATTIO_API_TOKEN. Reads are not snapshots.";
export const SCHEMA_DOC_MD =
  "## Live CRM queries\n\n" +
  SCHEMA_DOC_LLM +
  "\n\n" +
  "### Values and limits\n\nMissing scalars become `NULL`, absent multiselect values become empty arrays. " +
  "Unknown types are retained as JSON text. Pagination streams bounded batches; unsupported predicates " +
  "are evaluated locally. The underlying API does not support projecting a subset of attributes.";
export const AGENT_TEST_TASKS = [
  {
    name: "table_relationships",
    prompt:
      "Count people with a matching company by joining the people and companies tables through the company record reference.",
  },
  {
    name: "empty_object_tables",
    prompt:
      "Report record counts for the projects and many_fields custom object tables, retaining zero counts for empty objects.",
  },
  { name: "list_table", prompt: "Count entries in the sales list table." },
  { name: "list_discovery", prompt: "List Attio list slugs in alphabetical order." },
  { name: "member_directory", prompt: "List workspace member email addresses alphabetically." },
  { name: "type_reference", prompt: "Find the SQL type used for an Attio number attribute." },

  { name: "company_count", prompt: "Count all company records in this Attio workspace." },
  { name: "object_discovery", prompt: "List the available Attio object API slugs in alphabetical order." },
  { name: "company_attributes", prompt: "List company attribute slugs and their Attio types, sorted by slug." },
  { name: "sales_parents", prompt: "Count entries in the sales list by parent object, sorted by parent object." },
];
export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "Attio CRM",
  "vgi.subtitle": "Query CRM records, custom objects and lists with typed SQL columns.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query Farm LLC",
  "vgi.keywords": keywordsArray("attio, crm, people, companies, deals, custom objects, lists, sql, rest api"),
  "vgi.support_contact": "hello@query.farm",
  "vgi.support_policy_url": "https://query.farm",
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
};
export const SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "Attio queries and discovery",
  domain: "crm",
  "vgi.keywords": keywordsArray("attio, records, lists, metadata, relationships, pagination"),
  "vgi.doc_llm": SCHEMA_DOC_LLM,
  "vgi.doc_md": SCHEMA_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};
