/**
 * The worker entry point.
 *
 *   bin/vgi-attio-worker                      # stdio: what DuckDB launches by default
 *   bin/vgi-attio-worker --http --port 8000   # HTTP: for Docker / hosted deploys
 *   bin/vgi-attio-worker --help
 *
 * Attach it from DuckDB:
 *
 *   ATTACH 'attio' (TYPE vgi, LOCATION '/abs/path/to/bin/vgi-attio-worker');
 */

import { CATALOG } from "./catalog.ts";
import { serve } from "./cli.ts";
import { CATALOG_DOC_LLM, SOURCE_URL, VERSION } from "./meta.ts";
import { AttioCatalog } from "./table_catalog.ts";

if (import.meta.main) {
  serve(CATALOG, {
    version: VERSION,
    doc: CATALOG_DOC_LLM,
    repositoryUrl: SOURCE_URL,
    catalogInterface: (catalog, registry) => new AttioCatalog(catalog, registry),
  });
}
