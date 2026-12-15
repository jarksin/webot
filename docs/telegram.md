# Telegram Transport

Webot can use an authorized Telegram user account through Telethon. The Node.js
service supervises `scripts/telegram_bridge.py`, receives normalized JSON-lines
events, and sends replies through the same process.

## Requirements

- Python 3 with `telethon` installed.
- `TG_API_ID` and `TG_API_HASH`, or protected files/settings containing them.
- For interactive login, install `qrcode[pil]` in the same Python environment.
  Existing authorized Telethon sessions do not need this dependency.

## Local account management

In account settings choose **+ TG**. The first account needs Telegram application
credentials. Later accounts can reuse those credentials, not a user session.
Select the intended account in Telegram on your phone, open Settings > Devices >
Link Desktop Device and scan. Enter a two-step verification password if prompted.
The login process expires after three minutes. The password is not saved.

Repeat for each account. Each gets a separate private session and starts in
manual reply mode with no owner trust. Set its chat and sender lists and choose
manual, draft or automatic replies under its assistant tab. Reauthorization
requires the same verified Telegram ID. Removing an account unlinks it without
deleting history or revoking sessions; terminate unwanted sessions in Telegram.
Webot never imports Telegram Desktop sessions.

Disabled accounts cannot run or send. Pending cases stay visible in Discard;
even after re-enabling, run or discard each held case explicitly. Enabling
Workers with a backlog requires confirmation against the current queue.

## Configuration

Add `telegram` to `channels` and configure one or more sources:

```json
{
  "channels": ["pad", "telegram"],
  "telegram": {
    "sources": [{
      "id": "telegram",
      "displayName": "Telegram",
      "enabled": true,
      "pythonBin": "/usr/local/bin/python3",
      "sessionPath": "~/.webot/telegram",
      "apiIdEnv": "TG_API_ID",
      "apiHashEnv": "TG_API_HASH",
      "allowSelf": true,
      "trustSelfAsOwner": false,
      "listenSelf": true,
      "ignoreAllowlist": false,
      "allowedChatIds": [],
      "allowedSenderIds": [],
      "blockedChatIds": [],
      "blockedSenderIds": [],
      "triggerKeywords": ["webot"],
      "botNames": ["Webot"]
    }]
  }
}
```

Credentials may also use `apiIdFile` and `apiHashFile`, or inline `apiId` and
`apiHash` in the mode-0600 Webot settings file. Secret fields are redacted by
the admin API.

## Policy

The safe default accepts Saved Messages only. Set `trustSelfAsOwner` only for a
session controlled by the configured owner. Other private chats require their
`tg:<user-id>` in `allowedSenderIds`; groups require their `tg:<chat-id>` in
`allowedChatIds` and still require a configured trigger or bot mention.
Messages from groups outside that allowlist are discarded before database
persistence.

With `listenSelf` and `allowSelf` enabled, the signed-in user can also summon
Webot in another private chat by starting a message with a configured bot
name or trigger keyword, for example `@webot help me answer this`. Ordinary
outgoing messages, group messages and the bridge's own replies do not trigger
this path. Replies stay in that private chat; quote the relevant message to
include its content. `trustSelfAsOwner` still grants owner permissions only
in Saved Messages, so a summon in someone else's chat does not expose private
owner data or gain administrative permissions.

Outbound delivery follows Webot's global `outboundMode`. `dry-run` records the
result without sending. `live` sends text and file attachments through the
originating Telegram session.

## Inbound media and replies

Telegram image messages are first persisted as lightweight attachment metadata
with their chat and message locator. The worker downloads the original image
only when the current case or a referenced/history message needs it, caches it
under Webot's private data directory, and does not store the binary in SQLite.
Telegram reply messages carry their original text and media locator into the
same context. WeChat quoted messages use the persisted original message when it
is available, including its image download context.
