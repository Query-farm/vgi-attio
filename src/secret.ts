import { field, type SecretTypeDescriptor, schema, utf8 } from "@query-farm/vgi";
import { SECRET_TYPE } from "./attio/client.ts";

export const ATTIO_SECRET: SecretTypeDescriptor = {
  name: SECRET_TYPE,
  description: "Attio workspace API key or pre-issued OAuth bearer token. Read scopes only are needed.",
  schema: schema(
    [
      field(
        "token",
        utf8(),
        false,
        new Map([
          ["redact", "true"],
          ["vgi_doc", "Workspace API key or OAuth access token."],
        ]),
      ),
      field(
        "api_url",
        utf8(),
        true,
        new Map([["vgi_doc", "API root, default https://api.attio.com/v2. Loopback HTTP is allowed for fixtures."]]),
      ),
    ],
    new Map([["vgi_doc_url", "https://docs.attio.com/rest-api/guides/authentication"]]),
  ),
};
