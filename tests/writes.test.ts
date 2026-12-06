import { expect, test } from "bun:test";
import { fingerprint, readIdentity, rowIdentity } from "../src/attio/row-identity.ts";
import { type Attribute, describeAttributes } from "../src/attio/types.ts";
import { mutate } from "../src/attio/write-client.ts";
import { encodeAttribute, writePayload } from "../src/attio/write-values.ts";

const config = { token: "fixture-only-token", baseUrl: "https://api.attio.com/v2" };
const attr = (type: string, multi = false): Attribute => ({
  slug: "value",
  column: "value",
  type,
  multi,
  title: "Value",
  description: "",
  writable: true,
});

test("writes retry rate limits but never ambiguous failures or auth errors", async () => {
  let calls = 0;
  const delays: number[] = [];
  const body = { data: { values: { name: ["Temporary"] } } };
  await mutate(config, "POST", "/objects/companies/records", body, {
    fetcher: async (_url, init) => {
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(JSON.parse(String(init.body))).toEqual(body);
      calls++;
      return calls === 1
        ? new Response("{}", { status: 429, headers: { "Retry-After": "2" } })
        : Response.json({ data: {} });
    },
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  expect(calls).toBe(2);
  expect(delays).toEqual([2000]);
  for (const status of [400, 401, 403, 409, 500, 503]) {
    calls = 0;
    try {
      await mutate(config, "POST", "/objects/companies/records", body, {
        fetcher: async () => {
          calls++;
          return Response.json({ code: "failure", message: config.token }, { status });
        },
      });
      throw new Error("expected rejection");
    } catch (error) {
      expect(String(error)).toContain(`HTTP ${status}`);
      expect(String(error)).not.toContain(config.token);
      if (status >= 500) expect(String(error)).toContain("outcome unknown");
    }
    expect(calls).toBe(1);
  }
});

test("lost or malformed write responses are uncertain and not replayed", async () => {
  for (const fetcher of [
    async () => {
      throw new Error("timeout");
    },
    async () => new Response("bad json"),
  ]) {
    let calls = 0;
    await expect(
      mutate(
        config,
        "PUT",
        "/objects/companies/records/id",
        {},
        {
          fetcher: async () => {
            calls++;
            return fetcher();
          },
        },
      ),
    ).rejects.toThrow("inspect Attio before retrying");
    expect(calls).toBe(1);
  }
});

test("write retries are bounded and honor long Retry-After", async () => {
  let calls = 0;
  await expect(
    mutate(config, "DELETE", "/objects/companies/records/id", undefined, {
      fetcher: async () => {
        calls++;
        return new Response("{}", { status: 429, headers: { "Retry-After": "60" } });
      },
      sleep: async () => {
        throw new Error("must not sleep");
      },
    }),
  ).rejects.toThrow("HTTP 429");
  expect(calls).toBe(1);
  calls = 0;
  await expect(
    mutate(config, "DELETE", "/objects/companies/records/id", undefined, {
      fetcher: async () => {
        calls++;
        return new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
      },
      sleep: async () => {},
    }),
  ).rejects.toThrow("HTTP 429");
  expect(calls).toBe(4);
});

test("attribute writes preserve microseconds, pre-epoch instants, false and zero", () => {
  expect(encodeAttribute(attr("timestamp"), -1n)).toEqual(["1969-12-31T23:59:59.999999Z"]);
  expect(encodeAttribute(attr("timestamp"), 1767268800123456n)).toEqual(["2026-01-01T12:00:00.123456Z"]);
  expect(encodeAttribute(attr("date"), new Date("2026-01-02T00:00:00Z"))).toEqual(["2026-01-02"]);
  expect(encodeAttribute(attr("checkbox"), false)).toEqual([false]);
  expect(encodeAttribute(attr("number"), 0)).toEqual([0]);
  expect(() => encodeAttribute(attr("number"), Number.NaN)).toThrow("finite");
  expect(() => encodeAttribute(attr("rating"), 2.5)).toThrow("integers");
});

test("array replacement, NULL clearing and INSERT defaults are distinct", () => {
  expect(encodeAttribute(attr("text", true), ["one", "two"])).toEqual(["one", "two"]);
  expect(encodeAttribute(attr("text", true), [])).toEqual([]);
  expect(encodeAttribute(attr("text"), null)).toEqual([]);
  expect(() => encodeAttribute(attr("text", true), [null])).toThrow("NULL array");
  expect(writePayload({ value: null, record_id: null }, [attr("text")], false, true)).toEqual({ data: { values: {} } });
  expect(writePayload({ value: null, rowid: "id" }, [attr("text")], false, false)).toEqual({
    data: { values: { value: [] } },
  });
});

test("read-only metadata fails closed and IDs cannot be updated", () => {
  const protectedAttr = describeAttributes([{ api_slug: "name", type: "text", is_multiselect: false }])[0];
  if (!protectedAttr) throw new Error("Expected attribute");
  expect(() => encodeAttribute(protectedAttr, "value")).toThrow("read-only");
  expect(() => writePayload({ record_id: "id" }, [], false, true)).toThrow("read-only");
  expect(() => writePayload({ record_id: null }, [], false, false)).toThrow("read-only");
  expect(() => encodeAttribute(attr("interaction"), null)).toThrow("read-only");
  expect(() => encodeAttribute(attr("future-type"), "{}")).toThrow("not supported");
  expect(() => writePayload({ parent_object: "companies" }, [], true, true)).toThrow("parent_record_id");
  expect(() => writePayload({ parent_object: "companies" }, [], true, false)).toThrow("read-only");
});

test("structured write forms use existing option/reference IDs and configured currency", () => {
  expect(encodeAttribute(attr("select"), { option_id: "id", title: "Title" })).toEqual([{ option: "id" }]);
  expect(encodeAttribute(attr("status"), { status_id: null, title: "Lead" })).toEqual([{ status: "Lead" }]);
  expect(encodeAttribute(attr("record-reference"), { target_object: "companies", target_record_id: "id" })).toEqual([
    { target_object: "companies", target_record_id: "id" },
  ]);
  expect(() =>
    encodeAttribute(attr("actor-reference"), { referenced_actor_type: "api-token", referenced_actor_id: "id" }),
  ).toThrow("workspace-member");
  const currency = { ...attr("currency"), currencyCode: "USD" };
  expect(encodeAttribute(currency, { currency_value: 2.5, currency_code: "USD" })).toEqual([{ currency_value: 2.5 }]);
  expect(() => encodeAttribute(currency, { currency_value: 2.5, currency_code: "EUR" })).toThrow("must match");
});

test("unchanged columns carried by DuckDB are excluded using the scan image", () => {
  const row = { record_id: "id", values_json: "{}", value: ["old"], nested: { b: null, a: 1 }, at: -1n };
  const identity = readIdentity(rowIdentity(row, false));
  expect(identity.id).toBe("id");
  expect(fingerprint({ a: 1, b: null })).toBe(identity.baseline.nested as string);
  expect(writePayload({ ...row, value: ["new"] }, [attr("text", true)], false, false, identity.baseline)).toEqual({
    data: { values: { value: ["new"] } },
  });
  expect(() =>
    writePayload({ ...row, record_id: "different" }, [attr("text", true)], false, false, identity.baseline),
  ).toThrow("read-only");
});
