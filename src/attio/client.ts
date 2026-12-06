import { attachOptions, secretsOfType } from "@query-farm/vgi";

export type JsonObject = Record<string, unknown>;
export interface Config {
  token: string;
  baseUrl: string;
}
export const SECRET_TYPE = "attio";

export function object(value: unknown, label = "response"): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Attio ${label} must be an object`);
  return value as JsonObject;
}

export function apiUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash)
    throw new Error("Attio API URL cannot contain credentials, query parameters or a fragment");
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Attio API URL must use HTTPS (HTTP is allowed for loopback fixtures only)");
  return url.href.replace(/\/+$/, "");
}

export function normalizeOptions(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).map(([k, v]) => [k.toLowerCase(), v]));
}

/** Catalog scans stay bound to the credentials that discovered their schema. */
export function configFromSecrets(
  secrets: Record<string, Record<string, unknown>>,
  options: Readonly<Record<string, unknown>> = {},
  catalogScan = false,
): Config {
  const opts = normalizeOptions(options);
  const attached = opts.token !== undefined;
  const matches = attached || catalogScan ? [] : [...secretsOfType(secrets, SECRET_TYPE)];
  if (matches.length > 1) throw new Error("Use one attio secret per connection; multiple attio secrets are ambiguous");
  const secret = matches[0];
  const token = attached ? opts.token : secret ? secret.token : process.env.ATTIO_API_TOKEN;
  if (typeof token !== "string" || !token.trim())
    throw new Error(
      "Attio credentials missing: use ATTACH TOKEN, an attio DuckDB secret for functions, or ATTIO_API_TOKEN",
    );
  const base = opts.api_url ?? secret?.api_url ?? process.env.ATTIO_API_URL ?? "https://api.attio.com/v2";
  if (typeof base !== "string") throw new Error("Attio api_url must be a string");
  return { token, baseUrl: apiUrl(base) };
}

export function callConfig(
  secrets: Record<string, Record<string, unknown>>,
  attach: Uint8Array | null | undefined,
  catalogScan = false,
): Config {
  return configFromSecrets(secrets, attachOptions(attach), catalogScan);
}

export function retryDelay(value: string | null, attempt: number, now = Date.now()): number {
  if (value !== null) {
    const delay = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
  return 250 * 2 ** attempt;
}

export interface RequestOptions {
  signal?: AbortSignal;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
}

/** Only GET and the read-only POST query endpoints are exposed by this client. */
export async function request(
  config: Config,
  path: string,
  body?: JsonObject,
  options: RequestOptions = {},
): Promise<JsonObject> {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid Attio API path");
  const fetcher = options.fetcher ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const method = body === undefined ? "GET" : "POST";
  for (let attempt = 0; attempt < 4; attempt++) {
    let response: Response;
    try {
      response = await fetcher(`${config.baseUrl}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "vgi-attio/0.1.0",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      if (attempt === 3)
        throw new Error(`Attio ${method} request failed after 4 attempts (network, redirect or timeout)`);
      await sleep(retryDelay(null, attempt));
      continue;
    }
    if (response.ok) return object(await response.json());
    const errorBody: unknown = await response.json().catch(() => ({}));
    const error =
      errorBody && typeof errorBody === "object" && !Array.isArray(errorBody) ? (errorBody as JsonObject) : {};
    const code = typeof error.code === "string" && /^[a-z_0-9-]+$/i.test(error.code) ? error.code : "upstream_error";
    const complexity =
      response.status === 429 &&
      /(?:per.query|query).{0,30}complexity|complexity.{0,30}(?:per.query|too (?:high|complex))/i.test(
        String(error.message ?? code),
      );
    if (complexity) throw new Error("Attio HTTP 429: query exceeds the complexity limit; simplify filters or sorts");
    if ((response.status !== 429 && response.status < 500) || attempt === 3)
      throw new Error(`Attio ${method} failed with HTTP ${response.status} (${code})`);
    const delay = retryDelay(response.headers.get("Retry-After"), attempt);
    // Never retry earlier than the server requests, or block a SQL call indefinitely.
    if (delay > 30_000)
      throw new Error(`Attio HTTP ${response.status}: retry after ${Math.ceil(delay / 1000)} seconds`);
    await sleep(delay);
  }
  throw new Error("Unreachable Attio retry state");
}

export function rows(response: JsonObject): JsonObject[] {
  if (!Array.isArray(response.data)) throw new Error("Attio response.data must be an array");
  return response.data.map((value) => object(value, "row"));
}

export function segment(value: string): string {
  if (!value?.trim()) throw new Error("Attio object/list identifier must not be empty or NULL");
  return encodeURIComponent(value);
}

export async function attributes(config: Config, target: string, identifier: string): Promise<JsonObject[]> {
  const all: JsonObject[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = rows(await request(config, `/${target}/${segment(identifier)}/attributes?limit=100&offset=${offset}`));
    all.push(...page);
    if (page.length < 100) return all;
  }
}
