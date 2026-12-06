import { type JsonObject, object } from "./client.ts";
import { fingerprint } from "./row-identity.ts";
import { type Attribute, LOCATION_FIELDS } from "./types.ts";

export function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Attio ${label} must be a nonempty string`);
  return value;
}

function finite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Attio numeric values must be finite");
  return value;
}

function encodeOne(attribute: Attribute, value: unknown): unknown {
  if (value == null) throw new Error(`Attio ${attribute.column}: NULL array elements are not supported`);
  switch (attribute.type) {
    case "text":
    case "domain":
    case "email-address":
    case "phone-number":
      if (typeof value !== "string") throw new Error(`Attio ${attribute.column} must be text`);
      return value;
    case "checkbox":
      if (typeof value !== "boolean") throw new Error(`Attio ${attribute.column} must be boolean`);
      return value;
    case "number":
      return finite(value);
    case "rating": {
      const rating = finite(value);
      if (!Number.isInteger(rating) || rating < 0 || rating > 5)
        throw new Error("Attio ratings must be integers from 0 to 5");
      return rating;
    }
    case "date":
      if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
        throw new Error("Attio date must be a valid DATE");
      return value.toISOString().slice(0, 10);
    case "timestamp": {
      if (typeof value !== "bigint") throw new Error("Attio timestamp must have microsecond precision");
      const fraction = ((value % 1_000_000n) + 1_000_000n) % 1_000_000n;
      return `${new Date(Number((value - fraction) / 1000n)).toISOString().slice(0, -5)}.${fraction.toString().padStart(6, "0")}Z`;
    }
    case "select":
    case "status": {
      const row = object(value, attribute.column);
      const kind = attribute.type === "select" ? "option" : "status";
      return { [kind]: requiredString(row[`${kind}_id`] ?? row.title, `${attribute.column} ID or title`) };
    }
    case "currency": {
      const row = object(value, attribute.column);
      if (row.currency_code != null && row.currency_code !== attribute.currencyCode)
        throw new Error(
          `Attio ${attribute.column}: currency_code must match the attribute currency; use NULL to inherit it`,
        );
      return { currency_value: finite(row.currency_value) };
    }
    case "record-reference": {
      const row = object(value, attribute.column);
      return {
        target_object: requiredString(row.target_object, "target_object"),
        target_record_id: requiredString(row.target_record_id, "target_record_id"),
      };
    }
    case "actor-reference": {
      const row = object(value, attribute.column);
      if (row.referenced_actor_type !== "workspace-member")
        throw new Error("Attio writable actors must be workspace-member");
      return {
        referenced_actor_type: "workspace-member",
        referenced_actor_id: requiredString(row.referenced_actor_id, "referenced_actor_id"),
      };
    }
    case "personal-name":
    case "location": {
      const row = object(value, attribute.column);
      const keys = attribute.type === "location" ? LOCATION_FIELDS : ["full_name", "first_name", "last_name"];
      return Object.fromEntries(
        keys.map((key) => {
          const part = row[key];
          if (part != null && typeof part !== "string")
            throw new Error(`Attio ${attribute.column}.${key} must be text`);
          return [key, part ?? null];
        }),
      );
    }
    default:
      throw new Error(`Attio ${attribute.column}: writing ${attribute.type} attributes is not supported`);
  }
}

/** NULL clears an attribute; an array replaces all its current values. */
export function encodeAttribute(attribute: Attribute, value: unknown): unknown[] {
  if (!attribute.writable || attribute.type === "interaction")
    throw new Error(`Attio column ${attribute.column} is read-only`);
  if (value == null) return [];
  if (!attribute.multi) return [encodeOne(attribute, value)];
  if (!Array.isArray(value)) throw new Error(`Attio ${attribute.column} must be an array`);
  return value.map((item) => encodeOne(attribute, item));
}

export function writePayload(
  row: JsonObject,
  attrs: Attribute[],
  entries: boolean,
  insert: boolean,
  baseline: JsonObject = {},
): JsonObject {
  const values: JsonObject = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "rowid") continue;
    if (!insert && baseline[key] === fingerprint(value)) continue;
    if (entries && insert && (key === "parent_object" || key === "parent_record_id")) continue;
    const attr = attrs.find((a) => a.column === key);
    // INSERT supplies NULL for omitted columns. Omit those to retain API defaults.
    if (insert && value == null) continue;
    if (!attr) throw new Error(`Attio column ${key} is read-only`);
    values[attr.slug] = encodeAttribute(attr, value);
  }
  return {
    data: {
      [entries ? "entry_values" : "values"]: values,
      ...(entries && insert
        ? {
            parent_object: requiredString(row.parent_object, "parent_object"),
            parent_record_id: requiredString(row.parent_record_id, "parent_record_id"),
          }
        : {}),
    },
  };
}
