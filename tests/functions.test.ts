import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Arguments, field, float64, type PushdownFilters, utf8, VgiClient } from "@query-farm/vgi";
import { subprocessConnect } from "@query-farm/vgi-rpc";
import { selection } from "../src/attio/catalog-schema.ts";
import { apiUrl, configFromSecrets, request, retryDelay, rows } from "../src/attio/client.ts";
import { translate } from "../src/attio/filters.ts";
import { type Attribute, decodeAttribute, describeAttributes, timestamp } from "../src/attio/types.ts";
import { queryJson } from "../src/functions.ts";

const ROOT = join(import.meta.dir, "..");
const attribute = (type: string, multi = false): Attribute => ({
  slug: "score",
  column: "score",
  type,
  multi,
  title: "Score",
  description: "",
});
const cfg = { token: "fixture-private-token", baseUrl: "https://api.attio.com/v2" };

test("credentials: secret overrides environment, ambiguous secrets fail", () => {
  const old = process.env.ATTIO_API_TOKEN;
  process.env.ATTIO_API_TOKEN = "env-token";
  try {
    expect(configFromSecrets({}).token).toBe("env-token");
    expect(configFromSecrets({ a: { type: "attio", token: "secret-token" } }).token).toBe("secret-token");
    expect(() => configFromSecrets({ a: { type: "attio", token: "a" }, b: { type: "attio", token: "b" } })).toThrow(
      "ambiguous",
    );
  } finally {
    if (old === undefined) delete process.env.ATTIO_API_TOKEN;
    else process.env.ATTIO_API_TOKEN = old;
  }
});

test("API URL: no cleartext remote host or embedded credentials", () => {
  expect(apiUrl("http://127.0.0.1:1234/v2/")).toBe("http://127.0.0.1:1234/v2");
  for (const url of [
    "http://example.com/v2",
    "https://user:secret@example.com",
    "https://api.attio.com/v2?token=x",
    "file:///etc/passwd",
  ])
    expect(() => apiUrl(url)).toThrow();
});

test("Retry-After supports HTTP dates, seconds, past dates and fallback", () => {
  expect(retryDelay("2", 0, 0)).toBe(2000);
  expect(retryDelay("Thu, 01 Jan 1970 00:00:03 GMT", 0, 1000)).toBe(2000);
  expect(retryDelay("Thu, 01 Jan 1970 00:00:00 GMT", 0, 1000)).toBe(0);
  expect(retryDelay("garbage", 2)).toBe(1000);
});

test("read-only POST retries preserve authorization and body", async () => {
  let calls = 0;
  const delays: number[] = [];
  const fetcher = async (_url: unknown, init: RequestInit) => {
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${cfg.token}`);
    expect(JSON.parse(String(init.body))).toEqual({ limit: 2, offset: 0 });
    calls++;
    return calls === 1
      ? new Response('{"code":"rate_limit_exceeded"}', { status: 429, headers: { "Retry-After": "0" } })
      : Response.json({ data: [] });
  };
  expect(
    await request(
      cfg,
      "/objects/companies/records/query",
      { limit: 2, offset: 0 },
      {
        fetcher,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    ),
  ).toEqual({ data: [] });
  expect(calls).toBe(2);
  expect(delays).toEqual([0]);
});

test("401 is not retried and response text cannot leak a token", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return Response.json({ code: "unauthorized", message: cfg.token }, { status: 401 });
  };
  let message = "";
  try {
    await request(cfg, "/objects", undefined, { fetcher });
  } catch (e) {
    message = String(e);
  }
  expect(message).toContain("HTTP 401");
  expect(message).not.toContain(cfg.token);
  expect(calls).toBe(1);
});

test("5xx/network retries are bounded; long server waits fail without retrying early", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response("bad", { status: 503 });
  };
  await expect(request(cfg, "/objects", undefined, { fetcher, sleep: async () => {} })).rejects.toThrow("HTTP 503");
  expect(calls).toBe(4);
  const limited = async () => Response.json({}, { status: 429, headers: { "Retry-After": "60" } });
  await expect(
    request(cfg, "/objects", undefined, {
      fetcher: limited,
      sleep: async () => {
        throw new Error("must not sleep");
      },
    }),
  ).rejects.toThrow("retry after 60");
});

test("metadata determines types, collision names, and archived exclusion", () => {
  const attrs = describeAttributes([
    { api_slug: "record_id", type: "text", is_multiselect: false },
    { api_slug: "attribute_record_id", type: "text", is_multiselect: false },
    { api_slug: "retired", type: "text", is_multiselect: false, is_archived: true },
  ]);
  expect(attrs.map((a) => a.column)).toEqual(["attribute_record_id", "attribute_record_id__2"]);
  expect(() => describeAttributes([{ api_slug: "broken" }])).toThrow("metadata");
});

test("missing values, multiplicity, type changes and malformed pages", () => {
  expect(decodeAttribute(attribute("number"), undefined)).toBeNull();
  expect(decodeAttribute(attribute("number", true), undefined)).toEqual([]);
  expect(decodeAttribute(attribute("number"), [{ value: 4, active_until: "2020-01-01" }])).toBeNull();
  expect(() => decodeAttribute(attribute("number"), [{ value: 1 }, { value: 2 }])).toThrow("multiple active");
  expect(() => decodeAttribute(attribute("number"), [{ attribute_type: "text", value: "1" }])).toThrow("type changed");
  expect(() => decodeAttribute(attribute("number"), [{ value: "1" }])).toThrow("numeric");
  expect(() => rows({ data: null })).toThrow("array");
});

test("temporal conversion preserves microseconds and timezone offsets", () => {
  expect(timestamp("2026-01-01T12:00:00.123456789Z")).toBe(1767268800123456n);
  expect(timestamp("2026-01-01T14:00:00.123456+02:00")).toBe(1767268800123456n);
  expect(timestamp("1969-12-31T23:59:59.999999Z")).toBe(-1n);
  expect(() => timestamp("not a date")).toThrow();
  expect(() => decodeAttribute(attribute("date"), [{ value: "2026-02-30" }])).toThrow("date");
});

type Expr = PushdownFilters["filters"][number];
const col: Expr = { node: "column_ref", columnIndex: 0, columnName: "score" };
const lit = (value: number): Expr => ({ node: "literal", valueRef: 0, field: field("v", float64()), value });
const comparison = (op: string): Expr => ({ node: "comparison", op, left: col, right: lit(5) }) as Expr;

test("pushdown never strips casts or translates a partial OR", () => {
  const attrs = [attribute("number")];
  const gt = comparison("gt");
  const residual: Expr = { node: "is_null", expression: col, negated: false };
  expect(translate(gt, attrs)).toEqual({ score: { $gt: 5 } });
  expect(translate({ node: "or", children: [gt, residual] }, attrs)).toBeUndefined();
  expect(translate({ node: "and", children: [gt, residual] }, attrs)).toEqual({ $and: [{ score: { $gt: 5 } }] });
  expect(translate(comparison("ne"), attrs)).toBeUndefined();
  expect(translate(gt, [attribute("number", true)])).toBeUndefined();
  expect(
    translate(
      {
        node: "comparison",
        op: "eq",
        left: { node: "cast", expression: col, typeRef: 1, field: field("v", utf8()) },
        right: lit(5),
      } as Expr,
      attrs,
    ),
  ).toBeUndefined();
});

test("table selection validates slugs and attach credentials pin the data source", () => {
  expect(selection(undefined)).toBeNull();
  expect(selection("*")).toBeNull();
  expect(selection("")).toEqual([]);
  expect(selection("companies, people")).toEqual(["companies", "people"]);
  expect(() => selection("companies,Companies")).toThrow("duplicate");
  expect(() => selection("companies;DROP TABLE x")).toThrow("Invalid");
  const secrets = { wrong: { type: "attio", token: "unrelated-secret", api_url: "https://wrong.test/v2" } };
  expect(configFromSecrets(secrets, { TOKEN: "attached-token", API_URL: "https://attached.test/v2" })).toEqual({
    token: "attached-token",
    baseUrl: "https://attached.test/v2",
  });
  const oldToken = process.env.ATTIO_API_TOKEN;
  const oldUrl = process.env.ATTIO_API_URL;
  process.env.ATTIO_API_TOKEN = "catalog-env-token";
  process.env.ATTIO_API_URL = "https://catalog-env.test/v2";
  try {
    expect(configFromSecrets(secrets, {}, true)).toEqual({
      token: "catalog-env-token",
      baseUrl: "https://catalog-env.test/v2",
    });
  } finally {
    if (oldToken === undefined) delete process.env.ATTIO_API_TOKEN;
    else process.env.ATTIO_API_TOKEN = oldToken;
    if (oldUrl === undefined) delete process.env.ATTIO_API_URL;
    else process.env.ATTIO_API_URL = oldUrl;
  }
});

test("Explicit query JSON validates before requests", () => {
  expect(() => queryJson("[]", false)).toThrow();
  expect(() => queryJson("{}", true)).toThrow();
  expect(() => queryJson("oops", false)).toThrow();
});

describe("Arrow worker transport against the authenticated Attio fixture", () => {
  let client: VgiClient;
  let mock: ReturnType<typeof Bun.spawn>;
  let url: string;
  beforeAll(async () => {
    mock = Bun.spawn(["python3", join(ROOT, "test/mock_api/server.py")], { stdout: "pipe", stderr: "inherit" });
    const reader = (mock.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes("\n")) {
      const part = await reader.read();
      if (part.done) break;
      text += new TextDecoder().decode(part.value);
    }
    reader.releaseLock();
    const port = text.match(/^PORT:(\d+)/)?.[1];
    if (!port) throw new Error("Fixture did not start");
    url = `http://127.0.0.1:${port}`;
    client = new VgiClient(
      subprocessConnect([process.execPath, "run", join(ROOT, "src/worker.ts")], {
        env: { ...process.env, ATTIO_API_TOKEN: "test-token", ATTIO_API_URL: `${url}/v2` },
      }),
    );
  });
  afterAll(() => {
    client?.close();
    mock?.kill();
  });
  async function table(name: string, pos: unknown[], named: Record<string, unknown> = {}) {
    const result: Record<string, unknown>[] = [];
    for await (const batch of client.tableFunctionRows({
      functionName: name,
      arguments: new Arguments(pos, new Map(Object.entries(named))),
      int64: "bigint",
    }))
      result.push(...batch);
    return result;
  }
  test("records spans pages without dropping the final partial page", async () => {
    const result = await table("records", ["companies"], { page_size: 4n });
    expect(result.length).toBe(25);
    expect(result[0]?.name).toBe("Acme");
    expect(result.at(-1)?.score).toBeNull();
    expect(Array.from(result.at(-1)?.domains as Iterable<string>)).toEqual([]);
    const log = (await fetch(`${url}/_requests`).then((r) => r.json())) as { data: { body?: { offset: number } }[] };
    expect(log.data.filter((r) => r.body).map((r) => r.body?.offset)).toEqual([0, 4, 8, 12, 16, 20, 24]);
  });
  test("empty object binds from metadata; metadata pagination includes all fields", async () => {
    expect(await table("records", ["projects"])).toEqual([]);
    expect((await table("attributes", ["objects", "many_fields"])).length).toBe(103);
  });
  test("native filter JSON is sent upstream", async () => {
    const result = await table("records", ["companies"], { filter_json: '{"score":{"$gte":23}}', page_size: 1n });
    expect(result.map((r) => r.name)).toEqual(["Company 23", "Company 24"]);
  });
  test("entries preserve parent IDs and list fields", async () => {
    const result = await table("entries", ["sales"], { page_size: 1n });
    expect(result.length).toBe(3);
    expect(result[0]?.parent_object).toBe("companies");
    expect(result[0]?.stage).toEqual({ status_id: "00000000-0000-0000-0000-000000000060", title: "Lead" });
  });
  test("unknown objects and malformed data fail instead of silently truncating", async () => {
    await expect(table("records", ["missing"])).rejects.toThrow("404");
    await expect(table("records", ["malformed"])).rejects.toThrow("response.data");
  });
});
