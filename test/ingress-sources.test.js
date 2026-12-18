import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { configuredPadMentionDisplayName } from "../src/ingress-sources.js";

test("loads source-scoped Pad policies and credentials", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webot-sources-"));
  const configPath = path.join(directory, "sources.json");
  fs.writeFileSync(configPath, JSON.stringify({
    sources: [
      {
        id: "main",
        self_wxid: "owner_wxid",
        access_token_env: "MAIN_TOKEN",
        allow_self_chat: true,
        self_chat_without_prefix: true,
        accept_self_chat_peer_messages: false,
        self_chat_peers: ["wxid_small"]
      },
      {
        id: "small",
        self_wxid: "wxid_small",
        access_token_env: "SMALL_TOKEN",
        accept_self_chat_peer_messages: true,
        mention_display_names: {
          owner_wxid: "大号",
        },
        ignore_allowlist: true,
        keyword_only: true,
        allowlist_only: true,
        group_chat_ids: ["one@chatroom", "two@chatroom"],
        blocked_chat_ids: ["blocked@chatroom"],
        blocked_sender_ids: ["wxid_blocked"],
        private_nickname_allowlist: ["家人"]
      }
    ]
  }));

  const config = loadConfig({
    WEBOT_PAD_SOURCES_FILE: configPath,
    MAIN_TOKEN: "main-secret",
    SMALL_TOKEN: "small-secret",
  });

  assert.equal(config.pad.sources.length, 2);
  assert.equal(config.pad.sources[0].accessToken, "main-secret");
  assert.equal(config.pad.sources[0].credentialSource, "environment");
  assert.equal(config.pad.sources[0].acceptSelfChatPeerMessages, false);
  assert.equal(config.pad.sources[0].ignoreAllowlist, false);
  assert.equal(config.pad.sources[0].keywordOnly, false);
  assert.equal(config.pad.sources[0].selfChatWithoutPrefix, true);
  assert.equal(config.pad.sources[0].allowlistOnly, false);
  assert.equal(config.pad.sources[1].acceptSelfChatPeerMessages, true);
  assert.equal(
    configuredPadMentionDisplayName(config, {
      sourceId: "small",
      senderId: "owner_wxid",
    }),
    "大号",
  );
  assert.equal(config.pad.sources[1].ignoreAllowlist, true);
  assert.equal(config.pad.sources[1].keywordOnly, true);
  assert.equal(config.pad.sources[1].selfChatWithoutPrefix, false);
  assert.equal(config.pad.sources[1].allowlistOnly, true);
  assert.deepEqual([...config.pad.sources[1].allowedChatIds], [
    "one@chatroom",
    "two@chatroom",
  ]);
  assert.deepEqual(
    [...config.pad.sources[1].blockedChatIds],
    ["blocked@chatroom"],
  );
  assert.deepEqual(
    [...config.pad.sources[1].blockedSenderIds],
    ["wxid_blocked"],
  );
  assert.deepEqual(
    [...config.pad.sources[1].privateNicknameAllowlist],
    ["家人"],
  );
});

test("uses another configured Pad account name when no explicit mention alias exists", () => {
  const config = loadConfig({}, {
    pad: {
      sources: [
        {
          id: "main",
          displayName: "大号",
          selfId: "owner_wxid",
        },
        {
          id: "small",
          displayName: "小号",
          selfId: "wxid_small",
        },
      ],
    },
  });

  assert.equal(
    configuredPadMentionDisplayName(config, {
      sourceId: "small",
      senderId: "owner_wxid",
    }),
    "大号",
  );
});

test("does not reuse a legacy Pad token across source accounts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webot-sources-"));
  const configPath = path.join(directory, "sources.json");
  fs.writeFileSync(configPath, JSON.stringify({
    sources: [
      {
        id: "main",
        self_wxid: "wxid_main",
      },
      {
        id: "small",
        self_wxid: "wxid_small",
      },
    ],
  }));

  const config = loadConfig({
    WEBOT_SELF_WXID: "wxid_main",
    WEBOT_PAD_ACCESS_TOKEN: "main-only",
    WEBOT_PAD_SOURCES_FILE: configPath,
  });

  assert.equal(config.pad.sources[0].accessToken, "main-only");
  assert.equal(config.pad.sources[0].credentialSource, "legacy_default");
  assert.equal(config.pad.sources[1].accessToken, "");
  assert.equal(config.pad.sources[1].credentialSource, "");
});

test("an explicitly configured source token takes precedence over its token file", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "webot-sources-"));
  const tokenPath = path.join(directory, "access-code");
  fs.writeFileSync(tokenPath, "file-token\n");

  const config = loadConfig({}, {
    pad: {
      sources: [{
        id: "main",
        selfId: "wxid_main",
        accessToken: "inline-token",
        accessTokenFile: tokenPath,
      }],
    },
  });

  assert.equal(config.pad.sources[0].accessToken, "inline-token");
  assert.equal(config.pad.sources[0].credentialSource, "inline");
});

test("duplicate identities still require separate Portal instances with their own credentials", () => {
  const first = { id: "one", selfId: "bot" };
  const second = { id: "two", selfId: "BOT" };
  const load = (sources) => loadConfig({ WEBOT_SELF_WXID: "bot", WEBOT_PAD_ACCESS_TOKEN: "local" },
    { pad: { sources } });
  assert.throws(() => load([first, second]), /duplicate Pad source self_wxid/);
  const managed = { ...second, portalInstanceId: "instance" };
  assert.throws(() => load([{ ...first, portalInstanceId: "instance" }, managed]), /duplicate Portal instance/);
  const { pad } = load([first, managed]);
  assert.equal(pad.sources[0].accessToken, "local");
  assert.equal(pad.sources[1].accessToken, "");
});
