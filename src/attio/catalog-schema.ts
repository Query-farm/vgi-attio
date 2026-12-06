import { attributes, type Config, type JsonObject, object, request, rows } from "./client.ts";
import { type Attribute, describeAttributes } from "./types.ts";

export interface EntitySchema {
  name: string;
  identifier: string;
  title: string;
  attributes: Attribute[];
}
export interface CatalogSchema {
  version: 1;
  id: string;
  objects: EntitySchema[];
  lists: EntitySchema[];
}

export function selection(value: unknown): string[] | null {
  if (value === undefined || value === "*") return null;
  if (typeof value !== "string") throw new Error("Attio OBJECTS and LISTS must be '*' or comma-separated slugs");
  const names = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.some((s) => !/^[A-Za-z0-9_-]+$/.test(s))) throw new Error("Invalid Attio object/list slug selection");
  if (new Set(names.map((s) => s.toLowerCase())).size !== names.length)
    throw new Error("Attio object/list selection contains duplicate slugs");
  return names;
}

async function discover(
  config: Config,
  target: "objects" | "lists",
  selected: string[] | null,
): Promise<EntitySchema[]> {
  if (selected?.length === 0) return [];
  const entities = rows(await request(config, `/${target}`));
  const seen = new Set<string>();
  const named = entities.map((entity) => {
    const name = entity.api_slug;
    if (typeof name !== "string" || !name || name.includes("\0"))
      throw new Error("Attio entity is missing its API slug");
    if (seen.has(name.toLowerCase())) throw new Error("Attio entity slugs collide as SQL table names");
    seen.add(name.toLowerCase());
    return { entity, name };
  });
  for (const slug of selected ?? [])
    if (!seen.has(slug.toLowerCase())) throw new Error(`Attio ${target} selection contains unknown slug '${slug}'`);
  const wanted = selected && new Set(selected.map((s) => s.toLowerCase()));
  const result: EntitySchema[] = [];
  // Sequential discovery bounds pressure on Attio's shared read-rate limit.
  for (const { entity, name } of named.filter(({ name }) => !wanted || wanted.has(name.toLowerCase()))) {
    const id = object(entity.id, "entity id");
    const identifier = id[target === "objects" ? "object_id" : "list_id"];
    if (typeof identifier !== "string" || !identifier) throw new Error("Attio entity is missing its ID");
    result.push({
      name,
      identifier,
      title: String(target === "objects" ? (entity.plural_noun ?? name) : (entity.name ?? name)),
      attributes: describeAttributes(await attributes(config, target, identifier)),
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export async function discoverCatalog(config: Config | null, options: JsonObject): Promise<CatalogSchema> {
  const objects = selection(options.objects);
  const lists = selection(options.lists);
  return {
    version: 1,
    id: crypto.randomUUID(),
    objects: config ? await discover(config, "objects", objects) : [],
    lists: config ? await discover(config, "lists", lists) : [],
  };
}

export function readCatalogSchema(data: Uint8Array): CatalogSchema {
  const snapshot = JSON.parse(new TextDecoder().decode(data)) as CatalogSchema;
  if (snapshot.version !== 1 || !Array.isArray(snapshot.objects) || !Array.isArray(snapshot.lists))
    throw new Error("Unsupported Attio catalog schema; detach and attach again");
  return snapshot;
}
