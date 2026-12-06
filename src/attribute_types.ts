import { batchFromRows, defineTableFunction, schema, type TableDescriptor, utf8 } from "@query-farm/vgi";
import { column, objectTags } from "./meta.ts";

const TYPES: Record<string, string> = {
  "actor-reference": "STRUCT(referenced_actor_type VARCHAR, referenced_actor_id VARCHAR)",
  checkbox: "BOOLEAN",
  currency: "STRUCT(currency_value DOUBLE, currency_code VARCHAR)",
  date: "DATE",
  domain: "VARCHAR",
  "email-address": "VARCHAR",
  interaction:
    "STRUCT(interaction_type VARCHAR, interacted_at TIMESTAMPTZ, owner_actor STRUCT(id VARCHAR, type VARCHAR))",
  location:
    "STRUCT(line_1 VARCHAR, line_2 VARCHAR, line_3 VARCHAR, line_4 VARCHAR, locality VARCHAR, region VARCHAR, postcode VARCHAR, country_code VARCHAR, latitude VARCHAR, longitude VARCHAR)",
  "personal-name": "STRUCT(full_name VARCHAR, first_name VARCHAR, last_name VARCHAR)",
  number: "DOUBLE",
  "phone-number": "VARCHAR",
  rating: "DOUBLE",
  "record-reference": "STRUCT(target_object VARCHAR, target_record_id VARCHAR)",
  select: "STRUCT(option_id VARCHAR, title VARCHAR)",
  status: "STRUCT(status_id VARCHAR, title VARCHAR)",
  text: "VARCHAR",
  timestamp: "TIMESTAMPTZ",
};
const fields = schema([
  column("attribute_type", utf8(), "Attio attribute type name.", false),
  column("sql_type", utf8(), "SQL type for a single current value.", false),
]);
const examples = [
  {
    sql: "SELECT attribute_type, sql_type FROM attio.meta.attribute_types WHERE attribute_type IN ('number', 'timestamp') ORDER BY attribute_type",
    description: "Inspect numeric and temporal mappings",
  },
];
const source = defineTableFunction<Record<string, never>, { done: boolean }>({
  name: "attribute_types_scan",
  description: "Built-in Attio-to-SQL attribute type mappings; requires no credentials",
  onBind: () => ({ outputSchema: fields }),
  initialState: () => ({ done: false }),
  process: (params, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    state.done = true;
    out.emit(
      batchFromRows(
        Object.entries(TYPES)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([attribute_type, sql_type]) => ({ attribute_type, sql_type })),
        params.outputSchema,
      ),
    );
  },
});
export const ATTRIBUTE_TYPES: TableDescriptor = {
  name: "attribute_types",
  function: source,
  columns: fields,
  comment:
    "Reference mapping for the 17 supported Attio attribute types. Multiselect fields wrap the base type in a list.",
  columnComments: Object.fromEntries(fields.fields.map((f) => [f.name, f.metadata.get("comment") ?? ""])),
  tags: {
    ...objectTags({
      title: "Attio attribute type mappings",
      category: "api",
      keywords: "attio, schema, types, mapping, reference",
      docLlm:
        "Credential-free reference for the 17 supported Attio types and their SQL representations. A multiselect field uses a list of the listed base type. Unknown future attribute types fall back to JSON text. Currency uses binary floating-point; timestamps use microseconds.",
      docMd:
        "## Attribute type mappings\n\nLook up each Attio type and its SQL representation without connecting to a workspace.\n\nMultiselect attributes wrap the base type in an array. Unknown future types use JSON text. Currency values use `DOUBLE`; timestamps use `TIMESTAMPTZ` with microsecond precision. Raw value JSON remains available in query results.",
    }),
    "vgi.example_queries": JSON.stringify(examples),
    "vgi.executable_examples": JSON.stringify([
      {
        name: "numeric_mapping",
        description: "Look up the numeric mapping without credentials",
        sql: [
          {
            sql: "SELECT attribute_type, sql_type FROM attio.meta.attribute_types WHERE attribute_type = 'number' ORDER BY attribute_type",
            expected_result: [{ attribute_type: "number", sql_type: "DOUBLE" }],
          },
        ],
      },
    ]),
  },
};
