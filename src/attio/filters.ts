import type { PushdownFilters } from "@query-farm/vgi";
import type { JsonObject } from "./client.ts";
import type { Attribute } from "./types.ts";

type FilterExpression = PushdownFilters["filters"][number];

const OPS: Record<string, string> = { eq: "$eq", gt: "$gt", ge: "$gte", lt: "$lt", le: "$lte" };
const FLIP: Record<string, string> = { eq: "eq", gt: "lt", ge: "le", lt: "gt", le: "ge" };

/** Remote conditions only narrow to a superset; the SDK rechecks every predicate. */
export function translate(expr: FilterExpression, attrs: Attribute[], entries = false): JsonObject | undefined {
  if (expr.node === "and" || expr.node === "or") {
    const parts = expr.children.map((c) => translate(c, attrs, entries));
    if (expr.node === "or" && parts.some((p) => p === undefined)) return undefined;
    const valid = parts.filter((p): p is JsonObject => p !== undefined);
    return valid.length ? { [expr.node === "and" ? "$and" : "$or"]: valid } : undefined;
  }
  if (expr.node !== "comparison") return undefined;
  let left = expr.left;
  let right = expr.right;
  let op: string = expr.op;
  if (left.node === "literal" && right.node === "column_ref") {
    [left, right] = [right, left];
    op = FLIP[op] ?? "";
  }
  // Casts, timestamps, nested fields, arrays and NULL comparisons remain local.
  if (left.node !== "column_ref" || right.node !== "literal" || right.value == null || !OPS[op]) return undefined;
  if (!entries && left.columnName === "record_id" && op === "eq" && typeof right.value === "string")
    return { record_id: { $eq: right.value } };
  const a = attrs.find((a) => a.column === left.columnName);
  if (!a || a.multi) return undefined;
  const v = right.value;
  if (a.type === "text" && op === "eq" && typeof v === "string") return { [a.slug]: { $eq: v } };
  if (a.type === "checkbox" && op === "eq" && typeof v === "boolean") return { [a.slug]: { $eq: v } };
  if (["number", "rating"].includes(a.type) && typeof v === "number" && Number.isFinite(v))
    return { [a.slug]: { [OPS[op] as string]: v } };
  return undefined;
}

export function remoteFilter(
  filters: PushdownFilters | undefined,
  attrs: Attribute[],
  entries: boolean,
): JsonObject | undefined {
  const parts = (filters?.filters ?? [])
    .map((e) => translate(e, attrs, entries))
    .filter((p): p is JsonObject => p !== undefined);
  return parts.length ? { $and: parts } : undefined;
}
