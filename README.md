# Webot

A self-hosted personal assistant and digital twin for **WeChat, Telegram, and
signed HTTP hooks**. Bring AI conversations, approved knowledge, and
owner-authorized tasks into the chats you already use.

## Administration Console

![Webot administration console showing conversations, sessions, usage, and reply drafts](docs/assets/webot-admin-console.png)

*The actual administration UI with fictional demonstration data, not a live
account or private conversation.*

The console brings conversations, captured WeChat messages, an ID directory,
knowledge, and settings into one workspace. Review worker progress, inspect
session usage and estimated cost, approve drafts, and control workers and
automatic replies without losing conversation state.

## Webot and vxUltra

| Component | Responsibility |
| --- | --- |
| **vxUltra / compatible WeChatPad gateway** | Connects to WeChat and exposes account-scoped HTTP APIs and WebSocket events. Operated separately; not bundled with Webot. |
| **Webot** | Applies identity and reply policy, isolates conversations, manages knowledge and AI sessions, stores drafts, and routes replies to the original account. |
| **Assistant provider** | Generates replies and, when authorized and supported, uses tools. Codex is the default; OpenAI-compatible APIs, an assistant webhook, and an echo test provider are also supported. |

For example: a WeChat message arrives through vxUltra, Webot selects the
conversation and permitted knowledge, the assistant prepares a reply, and
Webot sends it back through the originating WeChat account.

Use vxUltra alone when your program only needs WeChat APIs. Add Webot when you
want a conversational assistant with persistent sessions, knowledge, and task
execution. Telegram uses its own bridge and does not require a WeChat gateway.

Webot can connect an EgoPredictor digital twin through the WeChat channel and
the broader WeChat ecosystem, so the twin can be controlled from WeChat to
handle online alerts and related operational work. This also supports rapid
validation of technical articles and experiments involving GR-style models,
GPU inference optimization, and CUDA kernel optimization.

## Architecture

![Webot architecture: channels, trusted ingress, isolated sessions, assistant workers, and guarded delivery](docs/assets/webot-architecture.svg)

Each channel normalizes messages into a common format. Identity and access
checks determine which messages may enter an isolated Case. Owner-created
named sessions keep separate histories, Codex continuations, models, and
reasoning settings within the same chat.

Workers run serially within a Case; different Cases can run concurrently.
Follow-up messages can steer an active Codex turn or queue a continuation.
Group batching waits apply to idle conversations and queued continuations;
compatible follow-ups try the active turn immediately, including messages
from other group members with the same access scope.
Worker execution, stored drafts, and confirmed sending are separate stages:
**receiving a message is not proof of a reply, and a draft is not proof of
delivery**.

State lives outside the source tree: SQLite stores Cases, messages, identities,
drafts, progress, and usage; private session and knowledge directories retain
conversation context and instance policy.

See [Architecture](docs/architecture.md) for the detailed message, storage,
worker, and runtime-control flow.

## Supported Channels

| Channel | Inbound connection | Reply path | Setup |
| --- | --- | --- | --- |
| **WeChat** (`pad`) | One or more separately operated WeChatPad-compatible gateways; WebSocket events and account-specific policy. | The originating account's HTTP API. Text and supported image, audio, and file delivery depend on the gateway. | [WeChat gateway guide](docs/wechatpad-gateway.md) |
| **Telegram** (`telegram`) | An authorized **user account** through the included Python/Telethon JSON-lines bridge; private chats, Saved Messages, and allowlisted groups. | The originating Telethon session; text and file attachments. | [Telegram guide](docs/telegram.md) |
| **Xianyu** (`xianyu`, optional, off by default) | Signed, account-bound text webhooks from an independent bridge. No built-in native login. | Signed HTTP requests to the configured bridge; only confirmed sent receipts count as delivery. | [Xianyu bridge contract](docs/XIANYU_BRIDGE.md) |
| **HTTP Hook** (`hook`) | `POST /webhooks/hook` with OneBot-style private/group message events. Configure a callback secret for HMAC-SHA256 verification through `X-Webot-Signature`. | The configured hook API's `/send_private_msg` or `/send_group_msg`. | [Architecture](docs/architecture.md) |

Enable the needed connectors with `channels` or `WEBOT_CHANNELS`. These are the
implemented adapters, not a promise of built-in support for every messaging
platform. Telegram is a user-account integration, not a Bot API token setup.
Other platforms need an adapter or a compatible hook.

### Incoming Files

Incoming WeChat files are cached and validated, but their contents are **not
automatically expanded into the model context**. The assistant first receives
filename, size, type, and a current-conversation file reference, then decides
whether the task needs a read.

Files already visible in the conversation use the same attachment-read
workflow regardless of sender identity. Verified full cache paths are internal
metadata, never chat output or permission to access other files. Selected text
is read by the framework through bounded, conversation-scoped references.
Download credentials are not needed by the model. Files from other chats and
arbitrary filesystem paths cannot be requested through this mechanism;
permissions for private tools and system files remain unchanged.

Text previews are limited to 64 KiB per file and 128 Ki characters per turn,
with at most six file references. Truncation and unsupported formats are
reported explicitly. Known attachment cache paths are removed from final and
intermediate chat text; actual file delivery still uses attachments.

## Quick Start

### 1. Prepare the Runtime

Install **Node.js 22 or newer** and configure the assistant provider you want
to use. For Codex, use a working local installation and authentication; Webot
keeps authentication outside the repository.

From a checkout of this repository:

```bash
npm install
npm run verify
npm start
```

Open the local console at `http://127.0.0.1:18120`.

### 2. Connect One Test Chat

For WeChat, first log in to your separately operated gateway and verify that
the account is online. In Webot Settings, configure the account's stable ID,
HTTP API URL, WebSocket URL, and account-scoped credential. Start with a narrow
private-chat allowlist and perform the connection check.

For Telegram, install `telethon` and `qrcode[pil]` in the configured Python
environment. Add each account by QR code in local account settings, or provide
an authorized Telethon session. See the [Telegram guide](docs/telegram.md)
before expanding beyond Saved Messages.

WeChat gateway examples in this repository describe local gateway integration.
Do not substitute a localhost URL for a hosted Cloud API, or assume a Cloud
send-message URL supplies the WebSocket and authentication contract Webot needs.
Use the gateway's documentation for its actual connection parameters.

### 3. Verify Before Sending

New installations use **dry-run** outbound mode. Send a message in your test
chat and verify that the correct account receives it, a Case is created, the
worker runs, and a useful draft appears.

Set the outbound mode to `live` only after checking the account and recipient.
With **Auto reply** off, review and send drafts manually; with it on, drafts
follow the configured automatic-send policy. Auto reply does not bypass
dry-run mode. Verify the reply in the destination chat before expanding the
allowlists.

### 4. Add Knowledge and Tasks

Use the Knowledge view to edit Markdown documents. Approved knowledge must
declare `approved: true` and an audience of `public` or `owner`. Undeclared,
invalid, or unapproved material must not be treated as public.

Keep notes focused on troubleshooting leads and technical references, not
requester permissions. Configure those in the instance rules in Settings.
Settings also has an Enable knowledge toggle (`knowledgeBase.enabled`); disabling
it suppresses both initial excerpts and follow-up search without deleting notes.

Search supports mixed Chinese/English queries, Chinese two-character fragments,
and optional `triggers`, `aliases`, and `tags` in frontmatter. Use a quoted scalar,
a JSON string array, or an indented YAML list for these fields:

```yaml
---
approved: true
audience: owner
triggers: ["renew subscription", "adjust capacity"]
aliases:
  - "subscription operations"
tags: ["billing"]
---
```

Exact metadata phrases rank above ordinary body mentions; headings also receive
extra weight. Numbers alone do not retrieve documents. Long notes return a
bounded relevant excerpt with introductory context instead of only the beginning;
`[...]` marks omitted content. Keep essential prerequisites in the introduction
or the relevant procedure. Search filters approval and audience before ranking,
does not grant operational permission, and reads current Markdown on each query.
Private runbooks and their metadata belong in the instance knowledge directory,
not this repository.

The Codex provider can request an internal `{"search_knowledge":"focused query"}`
continuation when the initial excerpts are insufficient or new evidence changes
the useful keywords. Up to three distinct follow-up searches use the same trusted
requester access as the current turn. Search requests are not delivered to chat;
the final reply continues the original task. This is approved-knowledge retrieval,
not permission to read arbitrary files or execute operations.

Configure the trusted owner using stable sender IDs, not nicknames or group
cards. Public users can receive permitted public answers; access to private
files, credentials, development tools, and operational actions requires the
configured owner's explicit authorization and instance policy.

## Chat workspace and Portal

The local console opens **聊天**, a multi-account workspace with **消息**,
**通讯录**, and **AI 客服** views. Switch between configured WeChat, WeCom or
Telegram accounts from the left rail, browse or sync contacts to initiate new
conversations, manage AI reply drafts, and compose manual replies. Actual sends
use `WEBOT_OUTBOUND_MODE=live`.

Use **聊天设置** for the global assistant, the **AI 客服** tab for account-level
policies (including per-account BYOK Base URL / API Key, model, instructions,
connection tests, and auto-reply / draft-review / manual modes), and the right
inspector drawer for per-conversation overrides. Blank fields inherit from the
account and then the global setting.

**AI 会话** shows the latest failure reason, copyable chat/Case/Codex IDs, and
reply cards with their delivery status and errors. Its **AI 配置** button edits
the selected conversation's same overrides used by **消息**. Internal errors
and native session IDs remain restricted to the local administrator console.

- **Codex** uses the configured local CLI and existing named sessions.
  **Case 会话存储路径** in **聊天设置** controls Webot's bounded Case history
  files (`caseManagement.sessionDirectory`, with `WEBOT_STATE_DIR` as fallback).
  It accepts `~/` and is independent of the assistant working directory and
  Codex configuration/history home. Changing it waits for idle workers, copies
  the current histories into the selected directory, and retains the old files
  for rollback. Matching Case history files at the destination are replaced
  by the active store; other files remain in place.
- **API Key** uses an OpenAI-compatible `/chat/completions` endpoint. Configure
  per-account credentials directly in **AI 客服**, or set global defaults via
  `WEBOT_LLM_BASE_URL`, `WEBOT_LLM_MODEL` and `WEBOT_LLM_API_KEY`.
- **Antigravity CLI** uses authenticated headless `agy`. Configure
  `WEBOT_AGY_BIN`, `WEBOT_AGY_MODEL` and, if needed, `WEBOT_AGY_HOME`.
  Sign in as the service user first. Customer conversations use CLI
  `toolPermission: "strict"` with outside-workspace access disabled.
  See [Google's CLI guide](https://antigravity.google/docs/cli/headless/).

For Portal, set `WEBOT_PORTAL_BINDINGS` on Webot to a private JSON array. Each
entry contains `instanceId`, `sourceId`, `selfId`, `product` (`personal` or
`wecom`) and a distinct random `token` of at least 32 characters (plus optional
`trialLimit`, `extraQuota`, and `rechargeUrl` overrides). On Portal, set
`PORTAL_WEBOT_BINDINGS` with the same instance and token, its Portal `codeId`,
and Webot's HTTPS `origin`. Colocated deployments can use loopback HTTP.
Use a distinct source for each Portal instance, including Mac and Pad instances
of the same account. Managed sources retain their `portalInstanceId` when
disabled so re-enabling restores that instance's history and settings. Webot
keeps unassigned legacy sources separate when ownership cannot be established.
Portal users can set a default reply mode and prompt in **AI 客服设置 → 全局配置**.
New bindings inherit Webot's automatic run and send switches until the user
sets their own defaults. Conversation settings override account settings,
which override user defaults. Configure the assistant's identity and
introduction in the serving Webot workspace's **AGENTS.md**. Portal prompts
and the effective document support `「账号昵称」` and `{{firstReply}}` (true until
a reply has been sent in that conversation). Edit the trial exhaustion notice
in the Portal admin AI backend settings.

Portal trigger settings follow the same conversation, account and user order.
The default accepts private messages and requires a mention or summon word
in groups. Customer service mode also accepts ordinary messages in all or
selected service groups. Other groups still require a mention or summon.
Service group IDs are independent of allowlists. Summon mode honors any
configured allowlist, while allowlist-only mode accepts no messages when the
list is empty. Blocks and ignored group members take priority in every mode.
Friend requests and red packets have separate account controls.
Once bound, the instance's **AI 客服** tab embeds the single-account workspace
with Antigravity CLI base-model free trial enabled by default
(`WEBOT_PORTAL_TRIAL_LIMIT`, `WEBOT_PORTAL_TRIAL_MODEL`,
`WEBOT_PORTAL_RECHARGE_URL`). Set `WEBOT_PORTAL_TRIAL_MODEL` to an ID listed by
`agy models` to choose the Portal default. With this unset, Webot uses the
configured Antigravity model or the CLI default. The shared chat workspace
puts Case status and reply details in **AI 会话** and links to it from **消息**.
Once the trial quota is reached, users can enter
their own OpenAI-compatible API Key or top up quota to continue.

## Owner Slash Commands

Send these as messages in an accepted WeChat or Telegram conversation.
Only a requester identified as the configured owner can invoke control
commands; being in an owner's group or using the same nickname grants no
additional permissions.

| Command | What it does |
| --- | --- |
| `/help` | Shows the control-command summary. |
| `/status` | Shows the current named session and effective model. Alias: `/st`. |
| `/quota` | Reads enabled CPA accounts' last-observed quota, reset/observation times, and availability without starting an assistant task or changing credentials. Alias: `/authquota`. Uses the same SSH host as the model probe (`WEBOT_CPA_SSH_HOST`, then the existing default). Missing quota is reported as unknown; this is not a vxUltra instance quota. |
| `/session` | Shows the current session and available session actions. Aliases: `/session current`, `/session show`. |
| `/sessions` | Lists sessions in this chat; the active one is marked. |
| `/session new <name>` | Creates and switches to an isolated named session. Omit the name to generate one automatically. |
| `/session <name>` | Switches to an existing session and previews its last input and output with `user:` and the output's recorded model name. Each preview is limited to 20 characters. `/session use <name>` is an alias. |
| `/session main` | Returns to the default session. |
| `/session delete <name>` | Deletes an inactive named session from selection; archived history remains. The current session and `main` cannot be deleted. |
| `/models` | Lists locally known models. Aliases: `/modes` and `/model list`. |
| `/model` | Shows the current model. |
| `/model <model>` | Sets the current session's model for subsequent tasks; an unknown name is checked through the configured authenticated model probe. |
| `/model <model> <task>` | Sets the model and immediately submits the supplied task. |
| `/model default` | Removes the session model override. `reset` and `auto` are aliases; a task may follow the argument. |
| `/effort` | Shows the current reasoning effort. |
| `/effort <level>` | Sets the session override: `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`. Actual support depends on the selected model/provider. |
| `/effort default` | Removes the effort override. `reset` and `auto` are aliases. |
| `/clear` | Resets the current assistant history, Codex continuation, and model/effort overrides, restoring the defaults configured in Webot Settings. It preserves credentials, archived messages, and other named sessions. Aliases: `/new`, `/reset`; these forms also accept `session` or `case`. |
| `/stop` | Stops the current session's task; it does not restart Webot or stop other Cases. Also accepts `worker`, `task`, or `case` after the command. |

Use **`/sessions`, not `/session list`**, to list sessions. Session names are
chat-local, up to 40 characters, and cannot contain slashes; `main` and
`default` are reserved.

For example:

```text
/session new website
/status
Update the website copy and run the relevant tests.
/session main
```

Model and effort overrides belong to the selected session. In chats with multiple
undeleted sessions, named sessions carry a `[session-name]` prefix on progress,
completion, and control-command replies, even when only one session is running.
The default `main` session never carries a session prefix. Delayed sends and
retries follow the same rule. Switch replies use the originating session's
prefix (omitted for `main`), show the old-to-new transition, and preview the
destination. Automatic media and group context are isolated by session; an explicit message quote
can still reference a message in the same chat. Independent chats and chats
with only one session stay unchanged.

Codex uses one configured `assistant.codexHome`, containing its `config.toml`
and `auth.json`. A local authentication file takes precedence over inherited
credentials. Webot Settings provides separate default models and efforts for
self chats and other conversations; `/model` and `/effort` override them only
for the selected session. `/model default` and `/clear` restore those defaults,
with the local Codex configuration used only when Webot has no model configured.
On upgrade, the former default profile's connection is retained without its
model override. Former per-session backend selections are removed and their
Codex continuations are reset; chat histories and credential files are retained.
Keep configuration and credentials outside the repository.

Webot runs the native Codex app-server with its model instructions and tools.
To continue the same native thread in Webot and the desktop, configure **共享 Codex App Server** in **聊天设置** and connect the desktop to that same local backend. Separate backend processes cannot share an active writer. See [shared backend setup and rollback](docs/architecture.md).
It passes the instance policy and trusted requester metadata into each turn.
System Prompt is empty by default. Ordinary replies use
natural text or Markdown. JSON envelopes are reserved for attachment delivery,
scoped attachment/knowledge requests, and intentional silence. Attachment
instructions are included only when the conversation contains files.
Codex conversation titles follow the private-chat or group name saved by Webot,
including named-session suffixes, on both new and resumed turns.
Desktop-specific integrations still require their own tools and connections;
prompt changes do not provide the Codex desktop app's integrations.

## Source Updates and Reload

After an owner-authorized source change, verify and commit the change. Once
Webot has delivered the reply and the workers are idle, the Webot parent hands
off the committed revision. Use `do not restart` to skip automatic reload.

The macOS source installation uses launchd to start the replacement process.
Deployments with `WEBOT_ACTIVATION_BROKER_URL` configured use that external
controller instead. The Webot parent manages the handoff.

There is no `/restart` slash command. In the local console:

| Action | Behavior |
| --- | --- |
| Idle reload | Loads the local Git HEAD without fetching. Waits for active work and runnable queues. Persisted automatic tasks on a paused queue stay paused across the restart. |
| Confirmed console Restart | Stops running tasks and reloads the service. Queued work is retained. |
| `/stop` | Stops the selected session's task. |

You can reload the current commit even if a channel is offline. The console
checks for a new runtime start time and the requested source revision.

Install or upgrade the macOS source launcher from the operator shell:

```bash
./scripts/install-launchd.sh
```

## Release and Privacy

```bash
npm run release
```

Release archives are written to `dist/` and contain the executable, generic
configuration templates, and public documentation.

Keep databases, messages, sessions, credentials, personal identity,
private policies, logs, generated user media, and build output out of Git.
Documentation illustrations must use sanitized or fictional data; the console
screenshot above contains no live account information.

Run `npm run privacy-check` before publishing. Bind administration and gateway
APIs to loopback or a trusted private network, use explicit allowlists and
callback secrets, and back up the private data directory before operational
changes.


### SILK attachment conversion

All requesters can ask to convert their conversation's cached `.silk` file to
MP3. The assistant uses `{"convert_audio":["file-1"]}` with framework-verified
attachment IDs. The framework validates the unchanged input and SILK header,
decodes with `pilk`, encodes with FFmpeg, and attaches only that conversation's
generated MP3. Public requesters cannot supply paths or send arbitrary local
files. Conversion is bounded to six files per turn, 5 MiB per input/output,
16 MiB of decoded PCM, and 60 seconds per subprocess. Failed conversions return
an explicit tool status without exposing paths or decoder logs.

Install `pilk` in the service's Python environment and FFmpeg with `libmp3lame`.
Optional `WEBOT_AUDIO_PYTHON` and `WEBOT_FFMPEG` environment variables select the
installed executables; defaults are `python3` and `ffmpeg`. Missing decoders are
reported as `decoder_unavailable`. Outputs stay in the private media cache.


### Conversation attachment processing

All requesters can process verified attachments from their current conversation
using `{"process_files":[{"id":"file-1","operation":"decode_base64","field":"Data.data"}]}`.
The optional `field` selects a dot-separated JSON field; without it the tool
accepts raw Base64, a data URI, or `Data.data`, `data.data`, and `data` responses.
Decoding restores bytes directly; recognized signatures determine the output
extension (including MP4), with `.bin` for unknown binary formats.

Other fixed operations are `encode_base64`, `format_json`, `text_utf8`,
`image_png`, `image_jpg`, `image_webp`, `audio_mp3`, `audio_wav`, and `video_mp4`.
Audio recipes also extract audio from videos; image recipes extract a first
frame. These tools read the full cached file independently of model text
preview limits. They accept no paths, URLs, commands or codec flags. Generated
outputs are automatically attached, including for public/support requesters.

Processing is limited to six files per turn, one processing recipe per file,
20 MiB per input/output, 60 seconds per media subprocess, and the first 300
seconds for audio/video conversion. Images are bounded to 1920 pixels per
side and video to 1280 by 720. FFmpeg is required for media recipes, and WebP encoding additionally uses
Python Pillow (`WEBOT_FILE_PYTHON`, default `python3`); SILK uses
the separate `convert_audio` tool. Unsupported operations and failed processing
return explicit statuses. This does not provide general document rendering,
archive extraction, or arbitrary programs.

In support groups, configured owners retain owner tool and attachment access.
Owner and non-owner messages are processed in separate batches, and a change
of access scope starts a fresh Codex continuation. Other group members retain
their configured support/public permissions.
