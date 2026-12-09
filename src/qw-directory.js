import { randomUUID } from "node:crypto";

// QW IDs are uint64 JSON integers, not JavaScript floating-point identifiers.
export function parseQwDirectoryJSON(text) {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^\d+$/.test(context.source)
      ? context.source : value);
}

export async function syncQwDirectory(source, store, fetchImpl = fetch) {
  const requests = [
    ["GetExternalContacts", { seq: 0, limit: 0 }],
    ["GetInnerContacts", { strSeq: "", limit: 0 }],
  ];
  const entries = new Map();
  const errors = [];
  let succeeded = 0;
  for (const [operation, params] of requests) {
    try {
      const response = await fetchImpl(`${source.apiUrl.replace(/\/$/, "")}/v1/wxwork/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Access-Token": source.accessToken },
        body: JSON.stringify({ ...params, request_id: randomUUID() }),
        signal: AbortSignal.timeout(50_000),
      });
      const body = parseQwDirectoryJSON(await response.text());
      if (!response.ok || body.errcode !== 0) {
        throw new Error(`HTTP ${response.status}, errcode ${body.errcode ?? "unknown"}`);
      }
      const rows = body.data?.list;
      if (!Array.isArray(rows) || operation === "GetInnerContacts" && body.data.seq !== "") {
        throw new Error("incomplete directory response");
      }
      const batch = [];
      for (const row of rows) {
        if (Number(row.is_Department) === 1 || (Number(row.item_flag || 0) & 1) !== 0) continue;
        const entityId = String(row.user_id);
        if (!/^[1-9]\d{0,19}$/.test(entityId) || BigInt(entityId) > 18446744073709551615n) {
          throw new Error("invalid directory identifier");
        }
        const searchNames = [...new Set([
          row.real_remarks, row.nickname, row.realname, row.english_name, row.acctid,
        ].filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim()))];
        batch.push({
          sourceId: source.id, entityType: "user", entityId, displayName: searchNames[0] || "",
          searchNames, origin: "contacts", lastSeen: Date.now(),
        });
      }
      for (const entry of batch) entries.set(`${entry.entityType}:${entry.entityId}`, entry);
      succeeded++;
    } catch (error) {
      errors.push({ operation, error: String(error.message).replaceAll(source.accessToken, "[redacted]").slice(0, 200) });
    }
  }
  if (!succeeded) throw new Error(errors.map((item) => `${item.operation}: ${item.error}`).join("; "));
  const resolved = [...entries.values()];
  const imported = store.importDirectory(resolved);
  return {
    sourceId: source.id, discovered: resolved.length, requested: resolved.length,
    resolved: resolved.length, named: resolved.filter((entry) => entry.displayName).length,
    imported, removed: 0, partial: errors.length > 0, errors,
  };
}
