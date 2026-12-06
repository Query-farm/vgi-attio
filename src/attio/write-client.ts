import { type Config, type JsonObject, object, type RequestOptions, retryDelay } from "./client.ts";

/** Retry explicit rate-limit rejections only. A lost response may hide a committed write. */
export async function mutate(
  config: Config,
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body?: JsonObject,
  options: RequestOptions = {},
): Promise<JsonObject> {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid Attio API path");
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < 4; attempt++) {
    if (options.signal?.aborted) throw new Error("Attio write cancelled before dispatch");
    let response: Response;
    try {
      response = await (options.fetcher ?? fetch)(`${config.baseUrl}${path}`, {
        method,
        redirect: "error",
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "vgi-attio/0.1.0",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error(
        `Attio ${method}: write outcome unknown (network, redirect or timeout); inspect Attio before retrying`,
      );
    }
    if (response.ok) {
      if (method === "DELETE") return {};
      try {
        return object(await response.json());
      } catch {
        throw new Error(
          `Attio ${method}: write may have committed but response is invalid; inspect Attio before retrying`,
        );
      }
    }
    if (response.status === 429 && attempt < 3) {
      const delay = retryDelay(response.headers.get("Retry-After"), attempt);
      if (delay <= 30_000) {
        await response.body?.cancel();
        await sleep(delay);
        continue;
      }
    }
    const error = object(await response.json().catch(() => ({})));
    const code = typeof error?.code === "string" && /^[a-z_0-9-]+$/i.test(error.code) ? error.code : "upstream_error";
    throw new Error(
      `Attio ${method} failed with HTTP ${response.status} (${code})` +
        (response.status >= 500 ? "; write outcome unknown; inspect Attio before retrying" : ""),
    );
  }
  throw new Error("Unreachable Attio write retry state");
}
