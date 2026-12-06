import type { CatalogDescriptor } from "@query-farm/vgi";
import { ATTRIBUTE_TYPES } from "./attribute_types.ts";
import { FUNCTIONS, META_TABLES } from "./functions.ts";
import { CATALOG_COMMENT, CATALOG_NAME, CATALOG_TAGS, SCHEMA_COMMENT, SCHEMA_TAGS, SOURCE_URL } from "./meta.ts";
import { ATTIO_SECRET } from "./secret.ts";

const examples = FUNCTIONS.flatMap((f) => {
  f.meta.tags = { ...f.meta.tags, "vgi.example_queries": JSON.stringify(f.meta.examples ?? []) };
  return f.meta.examples ?? [];
});
const metadataTables = [...META_TABLES, ATTRIBUTE_TYPES];
export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  secretTypes: [ATTIO_SECRET],
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tags: { ...SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(examples) },
    },
    {
      path: ["meta"],
      comment: "Workspace object, list and member discovery, plus attribute type mappings.",
      tags: {
        ...SCHEMA_TAGS,
        "vgi.title": "Attio metadata",
        "vgi.doc_llm":
          "Discover workspace objects, business-process lists and members visible to your token. Use these identifiers with main.records, main.entries and main.attributes. attribute_types is a credential-free reference of SQL type mappings.",
        "vgi.doc_md":
          "## Workspace discovery\n\nQuery objects, lists and members to find identifiers before reading CRM data. Visibility depends on the token permissions.\n\nThe attribute_types table documents every supported attribute type without requiring credentials. Custom fields and their multiplicity are available through main.attributes.",
        "vgi.example_queries": JSON.stringify(
          metadataTables.flatMap((t) => JSON.parse(t.tags?.["vgi.example_queries"] ?? "[]")),
        ),
      },
      tables: metadataTables,
    },
  ],
};
