import { createHash } from "node:crypto";
import { type JsonObject, object } from "./client.ts";

function canonical(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value === "bigint") return { bigint: value.toString() };
  if (value instanceof Date) return { date: value.toISOString() };
  if (typeof value === "number" && !Number.isFinite(value)) return { number: String(value) };
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => [key, canonical(v)]),
    );
  return value;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

/** DuckDB can include unchanged columns when updating nested types. Carry
 * fingerprints of the scan image so they never overwrite concurrent changes. */
export function rowIdentity(row: JsonObject, entries: boolean): string {
  return JSON.stringify({
    id: row[entries ? "entry_id" : "record_id"],
    baseline: Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fingerprint(value)])),
  });
}

export function readIdentity(value: unknown): { id: string; baseline: JsonObject } {
  if (typeof value !== "string") throw new Error("Attio row identity is missing");
  const parsed = object(JSON.parse(value), "row identity");
  if (typeof parsed.id !== "string" || !parsed.id) throw new Error("Attio row identity is invalid");
  return { id: parsed.id, baseline: object(parsed.baseline, "row baseline") };
}
