import {
  type AttachOpaqueData,
  defineTableInOutFunction,
  iterRows,
  schema,
  utf8,
  type WriteOperation,
  writeCountBatch,
  writeOptions,
  writeResultSchema,
} from "@query-farm/vgi";
import { readCatalogSchema } from "./attio/catalog-schema.ts";
import { callConfig, type JsonObject, segment } from "./attio/client.ts";
import { readIdentity } from "./attio/row-identity.ts";
import { mutate } from "./attio/write-client.ts";
import { writePayload } from "./attio/write-values.ts";
import { httpRequestSignal } from "./http-context.ts";

export function writeEntity(attach: AttachOpaqueData | null, entries: boolean, identifier: string) {
  if (!attach) throw new Error("Attio write requires a catalog attachment");
  const entity = readCatalogSchema(attach)[entries ? "lists" : "objects"].find((e) => e.identifier === identifier);
  if (!entity) throw new Error("Attio write target is not part of this attachment; reattach to refresh schema");
  return entity;
}

interface PendingWrite {
  id: string | null;
  body?: JsonObject;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function writeFunction(entries: boolean, operation: WriteOperation) {
  return defineTableInOutFunction<{ identifier: string }, { staged: number }>({
    name: `${entries ? "entries" : "records"}_${operation}`,
    description: `${operation.toUpperCase()} Attio ${entries ? "entries" : "records"}; immediate, non-transactional writes`,
    args: { identifier: utf8() },
    argDocs: { identifier: "Object or list ID from this catalog attachment." },
    onBind: (params) => {
      writeEntity(params.bindCall.attach_opaque_data, entries, params.args.identifier);
      if (writeOptions(params.bindCall).resultMode !== "count")
        throw new Error("Attio writes return affected-row counts; use a follow-up SELECT instead of RETURNING");
      return { outputSchema: writeResultSchema("count", schema([])) };
    },
    initialState: () => ({ staged: 0 }),
    process: async (params, state, batch, out) => {
      const entity = writeEntity(params.initCall.bind_call.attach_opaque_data, entries, params.args.identifier);
      try {
        const pending: PendingWrite[] = [...iterRows(batch)].map((row) => {
          const identity = operation === "insert" ? null : readIdentity(row.rowid);
          return {
            id: identity?.id ?? null,
            body:
              operation === "delete"
                ? undefined
                : writePayload(row, entity.attributes, entries, operation === "insert", identity?.baseline),
          };
        });
        if (pending.length) await params.storage.queuePush([encoder.encode(JSON.stringify(pending))]);
        state.staged += pending.length;
      } catch (error) {
        await params.storage.queueClear();
        throw error;
      }
      out.emit(writeCountBatch(0));
    },
    // Drain only after SQL finishes selecting rows. Mutating an offset-paginated
    // scan as it runs can skip rows, or endlessly INSERT SELECT its own new rows.
    // SDK execution storage keeps batches out of transport state and isolates
    // simultaneous statements. Distributed HTTP workers must share that storage.
    finalize: async (params, states) => {
      const attach = params.initCall.bind_call.attach_opaque_data;
      const entity = writeEntity(attach, entries, params.args.identifier);
      const config = callConfig(params.secrets, attach, true);
      const base = `/${entries ? "lists" : "objects"}/${segment(entity.identifier)}/${entries ? "entries" : "records"}`;
      const expected = states.reduce((n, s) => n + s.staged, 0);
      let completed = 0;
      let target: string | null = null;
      try {
        for (;;) {
          const batch = await params.storage.queuePop();
          if (batch === null) break;
          for (const item of JSON.parse(decoder.decode(batch)) as PendingWrite[]) {
            if (httpRequestSignal.getStore()?.aborted) throw new Error("Write cancelled before the next row");
            target = item.id;
            const path = item.id === null ? base : `${base}/${segment(item.id)}`;
            await mutate(
              config,
              operation === "insert" ? "POST" : operation === "update" ? "PUT" : "DELETE",
              path,
              item.body,
              { signal: httpRequestSignal.getStore() },
            );
            completed++;
          }
        }
        if (completed !== expected)
          throw new Error("Staged write count mismatch; worker processes must share VGI storage");
        return [writeCountBatch(completed)];
      } catch (error) {
        throw new Error(
          `Attio ${operation.toUpperCase()}: ${completed} write(s) confirmed; earlier writes are not rolled back. ` +
            `${target ? `Target ID ${target}. ` : ""}${error instanceof Error ? error.message : "Write failed"}`,
        );
      } finally {
        await params.storage.queueClear();
      }
    },
  });
}

export const RECORD_WRITES = {
  insert: writeFunction(false, "insert"),
  update: writeFunction(false, "update"),
  delete: writeFunction(false, "delete"),
};
export const ENTRY_WRITES = {
  insert: writeFunction(true, "insert"),
  update: writeFunction(true, "update"),
  delete: writeFunction(true, "delete"),
};
