import { Bool } from "@query-farm/apache-arrow";
import {
  dateDay,
  field,
  float64,
  list,
  rowIdField,
  schema,
  struct,
  timestampMicros,
  utf8,
  type VgiDataType,
  type VgiField,
} from "@query-farm/vgi";
import { column } from "../meta.ts";
import { type JsonObject, object } from "./client.ts";

// SDK 0.52 types rowIdField's second argument as BIGINT; the protocol accepts
// VARCHAR identities. Preserve the SDK marker while keeping the full Attio UUID.
export const recordRowId = () => field("rowid", utf8(), false, rowIdField().metadata);

export interface Attribute {
  slug: string;
  column: string;
  type: string;
  multi: boolean;
  title: string;
  description: string;
  writable?: boolean;
  currencyCode?: string | null;
}
export const LOCATION_FIELDS = [
  "line_1",
  "line_2",
  "line_3",
  "line_4",
  "locality",
  "region",
  "postcode",
  "country_code",
  "latitude",
  "longitude",
];
const strings = (names: string[]) => struct(names.map((name) => field(name, utf8())));
const boolean = new Bool();

export function valueType(type: string): VgiDataType {
  switch (type) {
    case "checkbox":
      return boolean;
    case "number":
    case "rating":
      return float64();
    case "date":
      return dateDay();
    case "timestamp":
      return timestampMicros("UTC");
    case "currency":
      return struct([field("currency_value", float64()), field("currency_code", utf8())]);
    case "personal-name":
      return strings(["full_name", "first_name", "last_name"]);
    case "record-reference":
      return strings(["target_object", "target_record_id"]);
    case "actor-reference":
      return strings(["referenced_actor_type", "referenced_actor_id"]);
    case "select":
      return strings(["option_id", "title"]);
    case "status":
      return strings(["status_id", "title"]);
    case "location":
      return strings(LOCATION_FIELDS);
    case "interaction":
      return struct([
        field("interaction_type", utf8()),
        field("interacted_at", timestampMicros("UTC")),
        field("owner_actor", strings(["id", "type"])),
      ]);
    default:
      return utf8();
  }
}

export const SYSTEM_NAMES = [
  "rowid",
  "workspace_id",
  "object_id",
  "record_id",
  "list_id",
  "entry_id",
  "parent_record_id",
  "parent_object",
  "created_at",
  "web_url",
  "values_json",
];

/** Metadata, not sampled rows, determines every column (including empty objects). */
export function describeAttributes(source: JsonObject[]): Attribute[] {
  const used = new Set(SYSTEM_NAMES);
  return source
    .filter((a) => a.is_archived !== true)
    .map((a) => {
      if (
        typeof a.api_slug !== "string" ||
        !a.api_slug ||
        typeof a.type !== "string" ||
        typeof a.is_multiselect !== "boolean"
      )
        throw new Error("Attio attribute metadata is missing api_slug, type or is_multiselect");
      const base = SYSTEM_NAMES.includes(a.api_slug.toLowerCase()) ? `attribute_${a.api_slug}` : a.api_slug;
      let name = base;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}__${n}`;
      used.add(name.toLowerCase());
      return {
        slug: a.api_slug,
        column: name,
        type: a.type,
        multi: a.is_multiselect,
        title: String(a.title ?? a.api_slug),
        description: String(a.description ?? ""),
        writable: a.is_writable === true,
        currencyCode:
          (a.config as { currency?: { default_currency_code?: string } } | undefined)?.currency
            ?.default_currency_code ?? null,
      };
    });
}

export function outputFields(attrs: Attribute[], entries: boolean): VgiField[] {
  const ids = entries
    ? ["workspace_id", "list_id", "entry_id", "parent_record_id", "parent_object"]
    : ["workspace_id", "object_id", "record_id"];
  return [
    ...ids.map((name) => column(name, utf8(), `Attio ${name.replaceAll("_", " ")}.`, false)),
    column("created_at", timestampMicros("UTC"), "Record or entry creation instant, truncated to microseconds.", false),
    ...(!entries ? [column("web_url", utf8(), "Open the record in Attio.")] : []),
    ...attrs.map((a) =>
      column(
        a.column,
        a.multi ? list(valueType(a.type)) : valueType(a.type),
        `${a.title}: ${a.description || a.type}. ${a.multi ? "Multiple current values; absent values are an empty list." : "Current value; absent values are NULL."} ${a.writable && a.type !== "interaction" ? "Writable when the API supports this attribute type." : "Read-only attribute."}`,
      ),
    ),
    column("values_json", utf8(), "Original values JSON, including value provenance and full timestamp precision."),
  ];
}

export function timestamp(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("Attio timestamp must be a string");
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)$/.exec(value);
  if (!match) throw new Error("Invalid Attio ISO timestamp");
  const millis = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(millis)) throw new Error("Invalid Attio timestamp");
  return BigInt(millis) * 1000n + BigInt((match[2] ?? "").padEnd(6, "0").slice(0, 6));
}

function stringValue(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw new Error("Attio string attribute contains a non-string value");
  return value;
}
function pickStrings(value: JsonObject, names: string[]): JsonObject {
  return Object.fromEntries(names.map((name) => [name, stringValue(value[name])]));
}
function decodeValue(type: string, value: JsonObject): unknown {
  if (value.attribute_type !== undefined && value.attribute_type !== type)
    throw new Error(
      "Attio attribute type changed during the scan; reattach tables or retry parameterized functions to refresh the schema",
    );
  switch (type) {
    case "text":
      return stringValue(value.value);
    case "domain":
      return stringValue(value.domain);
    case "email-address":
      return stringValue(value.email_address);
    case "phone-number":
      return stringValue(value.phone_number);
    case "checkbox":
      if (value.value != null && typeof value.value !== "boolean") throw new Error("Invalid Attio checkbox value");
      return value.value ?? null;
    case "number":
    case "rating":
      if (value.value != null && (typeof value.value !== "number" || !Number.isFinite(value.value)))
        throw new Error("Invalid Attio numeric value");
      return value.value ?? null;
    case "timestamp":
      return timestamp(value.value);
    case "date": {
      const text = stringValue(value.value);
      if (text === null) return null;
      const date = new Date(`${text}T00:00:00Z`);
      if (
        !/^\d{4}-\d\d-\d\d$/.test(text) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== text
      )
        throw new Error("Invalid Attio date");
      return date;
    }
    case "currency":
      if (
        value.currency_value != null &&
        (typeof value.currency_value !== "number" || !Number.isFinite(value.currency_value))
      )
        throw new Error("Invalid Attio currency value");
      return { currency_value: value.currency_value ?? null, currency_code: stringValue(value.currency_code) };
    case "personal-name":
      return pickStrings(value, ["full_name", "first_name", "last_name"]);
    case "record-reference":
      return pickStrings(value, ["target_object", "target_record_id"]);
    case "actor-reference":
      return pickStrings(value, ["referenced_actor_type", "referenced_actor_id"]);
    case "location":
      return pickStrings(value, LOCATION_FIELDS);
    case "select":
    case "status": {
      const nested = object(type === "select" ? value.option : value.status, type);
      const key = type === "select" ? "option_id" : "status_id";
      return { [key]: stringValue(object(nested.id, `${type} id`)[key]), title: stringValue(nested.title) };
    }
    case "interaction":
      return {
        interaction_type: stringValue(value.interaction_type),
        interacted_at: timestamp(value.interacted_at),
        owner_actor: value.owner_actor == null ? null : pickStrings(object(value.owner_actor), ["id", "type"]),
      };
    default:
      return JSON.stringify(value);
  }
}

export function decodeAttribute(attr: Attribute, values: unknown): unknown {
  if (values === undefined) return attr.multi ? [] : null;
  if (!Array.isArray(values)) throw new Error(`Attio ${attr.slug} values must be an array`);
  const active = values.map((v) => object(v, "attribute value")).filter((v) => v.active_until == null);
  if (!attr.multi && active.length > 1)
    throw new Error(`Attio ${attr.slug} has multiple active values but its schema is single-valued`);
  const decoded = active.map((v) => decodeValue(attr.type, v));
  return attr.multi ? decoded : (decoded[0] ?? null);
}

export function decodeRecord(row: JsonObject, attrs: Attribute[], entries: boolean): JsonObject {
  const id = object(row.id, "record id");
  const values = object(entries ? row.entry_values : row.values, "attribute values");
  const result: JsonObject = { ...id, created_at: timestamp(row.created_at), values_json: JSON.stringify(values) };
  if (entries) {
    result.parent_record_id = row.parent_record_id;
    result.parent_object = row.parent_object;
  } else result.web_url = row.web_url ?? null;
  for (const key of entries
    ? ["workspace_id", "list_id", "entry_id", "parent_record_id", "parent_object"]
    : ["workspace_id", "object_id", "record_id"])
    if (typeof result[key] !== "string" || !result[key]) throw new Error(`Attio response missing ${key}`);
  if (result.created_at === null) throw new Error("Attio response missing created_at");
  for (const a of attrs) result[a.column] = decodeAttribute(a, values[a.slug]);
  return result;
}

export const outputSchema = (attrs: Attribute[], entries: boolean) => schema(outputFields(attrs, entries));
