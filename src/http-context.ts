import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { AuthContext, type AuthenticateFn } from "@query-farm/vgi-rpc";

/** Stop further dispatches when the server observes an HTTP disconnection.
 * A SQL interrupt does not necessarily close that HTTP request. */
export const httpRequestSignal = new AsyncLocalStorage<AbortSignal>();

export function httpAuthentication(host: string): AuthenticateFn | undefined {
  if (!["127.0.0.1", "::1", "localhost"].includes(host) && !/^[0-9a-f]{64}$/i.test(process.env.VGI_SIGNING_KEY ?? ""))
    throw new Error("Non-loopback HTTP requires a persistent VGI_SIGNING_KEY (64 hex characters)");
  const token = process.env.ATTIO_HTTP_TOKEN;
  if (!token) {
    if (!["127.0.0.1", "::1", "localhost"].includes(host) && process.env.VGI_ORCHARD_HOSTED !== "1")
      throw new Error("Non-loopback HTTP requires ATTIO_HTTP_TOKEN or VGI_ORCHARD_HOSTED=1");
    return undefined;
  }
  if (token.length < 32) throw new Error("ATTIO_HTTP_TOKEN must contain at least 32 characters");
  const expected = createHash("sha256").update(token).digest();
  return (request: Request) => {
    const header = request.headers.get("authorization") ?? "";
    const supplied = /^Bearer (.+)$/i.exec(header)?.[1] ?? "";
    if (!timingSafeEqual(expected, createHash("sha256").update(supplied).digest()))
      AuthContext.anonymous().requireAuthenticated();
    return new AuthContext("vgi-attio", true, "operator");
  };
}
