import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { serializeConfig } from "../src/settings-store.js";
import { syncQwDirectory } from "../src/qw-directory.js";

const source = {
  id: "wecom", selfId: "123", apiUrl: "https://example.invalid/qw/api",
  accessToken: "fixture-access-code",
};

test("QW protocol survives configuration and explicit Portal bindings without numeric-ID guessing", () => {
  const config = loadConfig({}, { pad: { sources: [
    source,
    { ...source, id: "explicit", selfId: "124", apiUrl: "https://example.invalid/api", protocol: "qw_pad" },
    { ...source, id: "personal", selfId: "125", apiUrl: "https://example.invalid/gw/api" },
  ] } });
  assert.deepEqual(config.pad.sources.map((item) => item.protocol), ["qw_pad", "qw_pad", "gw"]);
  assert.equal(serializeConfig(config).pad.sources[0].protocol, "qw_pad");
});

test("QW sync uses account-owned APIs and preserves uint64 IDs, remarks and people", async () => {
  const requests = [];
  let imported;
  const bodies = [
    '{"errcode":0,"data":{"seq":1,"list":[{"user_id":18446744073709551615,"nickname":"Alice","real_remarks":"Customer"},{"user_id":20,"item_flag":1}]}}',
    '{"errcode":0,"data":{"seq":"","list":[{"is_Department":1,"partyid":7},{"is_Department":0,"user_id":123,"nickname":"Team"}]}}',
  ];
  const result = await syncQwDirectory(source, {
    importDirectory(entries) { imported = entries; return entries.length; },
  }, async (url, options) => {
    requests.push({ url, options });
    return new Response(bodies[requests.length - 1]);
  });
  assert.equal(result.resolved, 2);
  assert.equal(result.partial, false);
  assert.deepEqual(imported.map((row) => [row.entityId, row.entityType, row.displayName]), [
    ["18446744073709551615", "user", "Customer"],
    ["123", "user", "Team"],
  ]);
  assert.deepEqual(requests.map(({ url }) => new URL(url).pathname), [
    "/qw/api/v1/wxwork/GetExternalContacts", "/qw/api/v1/wxwork/GetInnerContacts",
  ]);
  assert.equal(new Set(requests.map(({ options }) => JSON.parse(options.body).request_id)).size, 2);
  for (const { options } of requests) {
    assert.equal(options.headers["X-Access-Token"], source.accessToken);
    assert.equal(JSON.parse(options.body).limit, 0);
    assert.equal(JSON.parse(options.body).uuid, undefined);
  }
});

test("QW partial sync reports missing capabilities without personal-protocol fallback or retries", async () => {
  let calls = 0;
  const result = await syncQwDirectory(source, { importDirectory: () => 0 }, async () => {
    calls++;
    return calls === 1
      ? new Response('{"errcode":0,"data":{"list":[],"seq":0}}')
      : new Response('{"errcode":503,"errmsg":"unavailable"}', { status: 503 });
  });
  assert.equal(calls, 2);
  assert.equal(result.partial, true);
  assert.deepEqual(result.errors.map((item) => item.operation), ["GetInnerContacts"]);
});

test("QW rejects failed business responses, malformed lists and incomplete team pages", async () => {
  const bodies = [
    '{"errcode":7,"data":{"list":[]}}',
    '{"errcode":0,"data":{"seq":"next-page","list":[]}}',
  ];
  let calls = 0;
  await assert.rejects(syncQwDirectory(source, {
    importDirectory() { assert.fail("failed directory must not be imported"); },
  }, async () => new Response(bodies[calls++])), /GetExternalContacts.*GetInnerContacts/);
  assert.equal(calls, 2);
});
