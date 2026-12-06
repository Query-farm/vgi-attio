import { expect, test } from "bun:test";
import { mutate } from "../src/attio/write-client.ts";
import { httpAuthentication } from "../src/http-context.ts";

test("remote HTTP requires stable signing configuration and caller authentication", () => {
  const saved = { ...process.env };
  try {
    delete process.env.ATTIO_HTTP_TOKEN;
    delete process.env.VGI_SIGNING_KEY;
    delete process.env.VGI_ORCHARD_HOSTED;
    expect(httpAuthentication("127.0.0.1")).toBeUndefined();
    expect(() => httpAuthentication("0.0.0.0")).toThrow("VGI_SIGNING_KEY");
    process.env.VGI_SIGNING_KEY = "17".repeat(32);
    expect(() => httpAuthentication("0.0.0.0")).toThrow("ATTIO_HTTP_TOKEN");
    process.env.ATTIO_HTTP_TOKEN = "short";
    expect(() => httpAuthentication("0.0.0.0")).toThrow("32 characters");
    process.env.ATTIO_HTTP_TOKEN = "fixture-http-credential-not-for-production";
    const authenticate = httpAuthentication("0.0.0.0");
    if (!authenticate) throw new Error("Expected authenticator");
    expect(() => authenticate(new Request("http://localhost"))).toThrow("Authentication required");
    expect(() => authenticate(new Request("http://localhost", { headers: { Authorization: "Bearer wrong" } }))).toThrow(
      "Authentication required",
    );
    const auth = authenticate(
      new Request("http://localhost", { headers: { Authorization: `Bearer ${process.env.ATTIO_HTTP_TOKEN}` } }),
    );
    expect(auth).toMatchObject({ authenticated: true, principal: "operator" });
  } finally {
    for (const name of ["ATTIO_HTTP_TOKEN", "VGI_SIGNING_KEY", "VGI_ORCHARD_HOSTED"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test("a cancelled write never dispatches another API request", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await expect(
    mutate(
      { token: "fixture", baseUrl: "https://api.attio.com/v2" },
      "POST",
      "/objects/companies/records",
      {},
      {
        signal: controller.signal,
        fetcher: async () => {
          calls++;
          return Response.json({ data: {} });
        },
      },
    ),
  ).rejects.toThrow("cancelled before dispatch");
  expect(calls).toBe(0);
});
