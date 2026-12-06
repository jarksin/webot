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

For Telegram, install `telethon` in the configured Python environment and
provide an existing authorized session, API credentials, and a Telegram source.
Enable the `telegram` channel. The service does not interactively ask for login
codes or a two-factor password. See the [Telegram guide](docs/telegram.md)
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

The local console opens **聊天**. Switch between configured WeChat, WeCom or
Telegram accounts, open a conversation and compose a manual message. The view
uses Webot's captured history and the account's existing gateway. Actual sends
use `WEBOT_OUTBOUND_MODE=live`.

Use **聊天设置** for the global assistant. The account and conversation dialogs
can override the backend, model, instructions, draft generation and automatic
delivery. Blank fields inherit from the account and then the global setting.
In draft mode, an operator can review and edit the proposed text before sending.

- **Codex** uses the configured local CLI and existing named sessions.
- **API Key** uses an OpenAI-compatible `/chat/completions` endpoint. Enter the
  base URL, model and key in Webot, or set `WEBOT_LLM_BASE_URL`,
  `WEBOT_LLM_MODEL` and `WEBOT_LLM_API_KEY` on the server.
- **Antigravity CLI** uses authenticated headless `agy`. Configure
  `WEBOT_AGY_BIN`, `WEBOT_AGY_MODEL` and, if needed, `WEBOT_AGY_HOME`.
  Sign in as the service user first. Customer conversations use CLI
  `toolPermission: "strict"` with outside-workspace access disabled.
  See [Google's CLI guide](https://antigravity.google/docs/cli/headless/).

For Portal, set `WEBOT_PORTAL_BINDINGS` on Webot to a private JSON array. Each
entry contains `instanceId`, `sourceId`, `selfId`, `product` (`personal` or
`wecom`) and a distinct random `token` of at least 32 characters. The source
uses the bound instance's account and gateway. On Portal, set
`PORTAL_WEBOT_BINDINGS` with the same instance and token, its Portal `codeId`,
and Webot's HTTPS `origin`. Colocated deployments can use loopback HTTP.
Once bound, the instance's **AI 客服** opens the shared chat workspace. Configure
the API Key in Webot before enabling Portal customer service.

## Owner Slash Commands

Send these as messages in an accepted WeChat or Telegram conversation.
Only a requester identified as the configured owner can invoke control
commands; being in an owner's group or using the same nickname grants no
additional permissions.

| Command | What it does |
| --- | --- |
| `/help` | Shows the control-command summary. |
| `/status` | Shows the current named session and effective model. Alias: `/st`. |
| `/quota` | Reads enabled CPA accounts' last-observed quota, reset/observation times, and availability without starting an assistant task or changing credentials. Alias: `/authquota`. Uses the same SSH host as the model probe (`WEBOT_CPA_SSH_HOST`, then `SEATALK_CPA_COMPANY_GATEWAY_SSH_HOST`, then the existing default). Missing quota is reported as unknown; this is not a vxUltra instance quota. |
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

Model and effort overrides belong to the selected session. Chats with multiple
undeleted sessions carry a `[session-name]` prefix on progress, completion, and
control-command replies, even when only one session is running. Delayed sends
and retries retain their labels. Switch replies use the originating session's
name, show the old-to-new transition, and preview the destination. Automatic
media and group context are isolated by session; an explicit message quote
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

## Self-Iteration and Guarded Reload

In **source mode**, Codex runs from the Webot repository by default. The
configured owner can request a scoped change in chat; private instance
instructions still govern what the worker may read, change, and operate.
Ordinary users cannot authorize changes to Webot.

The intended update lifecycle is:

```text
Owner requests a change
  -> worker reads the relevant code and preserves unrelated changes
  -> implement, run npm run verify, and commit the scoped change
  -> complete reply handling; parent waits for running and queued work to drain
  -> parent submits the exact committed candidate to the external broker
  -> external supervisor reloads and verifies health and runtime revision
```

The worker must **never stop, signal, reinstall, or restart its own service**,
and must not invoke the activation broker itself. Automatic submission is
handled by the Webot parent after an authorized owner run. Reload requires
source mode, the configured external activation broker, and healthy ingress.
Set `WEBOT_ACTIVATION_BROKER_URL` for your installation's broker; installing
Webot alone does not create that external controller.

While an automatic reload waits, new tasks continue to run. Only the final
idle handoff briefly reserves scheduling. Once work is idle, unhealthy ingress
may defer submission for up to five minutes; busy workers are not treated as
a readiness timeout. Ambiguous submissions are not automatically retried.

**There is no `/restart` slash command.** Use an explicit owner task for a
source change, or the local console's power-icon Restart control:

| Action | Behavior |
| --- | --- |
| Owner-authorized source update | Verify and commit first; automatic activation waits for running and queued work to finish. |
| Update with `do not restart` | Verify and commit, but suppress automatic activation for that request. |
| Confirmed console Restart | Stops running tasks before external reload. Stopped inputs are not automatically rerun; queued work, account configuration, and stored history are retained. |
| `/stop` | Stops only the selected session's task; no service reload. |

The console Restart control requires source mode, a connected enabled Pad
account, ready settings, and the external broker. A confirmed manual restart
can retain an already offline account, but must preserve all account identities,
enabled states, and previously connected Pad and Telegram sources. Offline
accounts remain reported as degraded; automatic activation still requires
healthy ingress. The control uses an
origin-bound, per-process console token and explicit confirmation. It can
reload the current commit, not only a newer commit.

**Verify activation, not just submission.** Check the console's displayed
version/source revision, a new runtime start time, connector readiness, and
the broker's verification result. An accepted activation request or a passing
test run is not proof that the new runtime is active. The console refreshes
after observing the expected revision and a new runtime.

An example owner request:

```text
Update Webot's README and add a sanitized console screenshot.
Keep unrelated changes, run npm run verify, and commit only this task's files.
```

Append `do not restart` when you want a source-only update.

For a macOS source service, an operator can install the source launcher:

```bash
./scripts/install-launchd.sh
```

This is an **operator installation step**, never a command for the worker
running inside Webot. The launcher loads `bin/webot.js` using Node.js without
rebuilding a standalone executable. Packaged releases have a separate
installation/update lifecycle.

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
