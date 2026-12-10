# Architecture

![Webot architecture](assets/webot-architecture.svg)

## Message Flow

```text
gateway/bridge -> normalize -> synced message archive -> policy -> Case message
                              |                         |
                              v                         v
                     identity directory      owner named-session routing
                                                        |
                                                        v
                                                      Case
                                                        |
                                                        v
                                                worker/session queue
                                                        |
                                                        v
                                                      draft
                                                        |
                                           manual send or automatic send
                                                        |
                                                        v
                                                gateway outbound
```

Adapters convert protocol-specific events into this internal shape:

```json
{
  "transport": "pad",
  "sourceId": "main",
  "messageId": "123",
  "timestamp": 1770000000000,
  "chatType": "private",
  "chatId": "wxid_peer",
  "senderId": "wxid_peer",
  "senderName": "Peer",
  "selfId": "wxid_bot",
  "text": "hello",
  "mentions": []
}
```

Telegram uses the same internal shape with `transport: "telegram"` and IDs
prefixed with `tg:`. Its case namespace is separate from WeChat even when a
source or numeric message ID happens to match.

Raw envelopes are not sent to the assistant backend. Every normalized Pad sync
message is persisted before sender, allowlist, blacklist, or trigger filtering.
The archive stores text and media metadata but strips binary/base64 payloads,
deduplicates by source and message ID, and uses indexed, bounded per-conversation
retention. Its final policy decision is recorded separately from Case creation.
Cases, worker sessions, progress events, drafts, and send results are also
persisted in `webot.sqlite`. Bounded assistant history remains in the session
directory. The indexed identity directory records observed user and group IDs
before trigger filtering. An explicit read-only gateway sync can enrich those
entries with contact remarks, nicknames, aliases, and group names.

Codex starts from `assistant.workingDirectory`, then `WEBOT_CODEX_WORKDIR` when
unset, otherwise the isolated `workspace` under the Webot data directory.
Source mode does not select the Webot source repository as the assistant's
working directory. Configure the instance's usual business project in Settings;
enter another repository only for work on that project.

Webot's bounded Case history uses `caseManagement.sessionDirectory`, then
`WEBOT_STATE_DIR`, then `sessions` under the Webot data directory. This is
independent of the assistant working directory and the native Codex home.
Path changes wait for workers to be idle before copying current Case histories
and replacing the SessionStore; source files remain available for rollback.

The private instance `workspace/AGENTS.md`, edited in Webot Settings, defines
instance identity, requester permissions, credential delivery, and default
business directories. It is read at the start of each worker run and injected
into each Codex `turn/start` as keyed application context, including resumed
sessions. The app-server client negotiates the experimental API capability for
this field; a `thread/resume` configuration override alone does not replace the
historical developer message. System instructions and framework
access checks still apply. Providers pass trusted requester roles as metadata,
not a hard-coded business permission matrix. Configure internal investigation,
business writes, and response disclosure separately in Settings; restricting
what a reply discloses does not prohibit internal source inspection. The
OpenAI-compatible provider also rereads the private instance policy per reply.
New-instance templates leave business permissions for the administrator to
configure; existing saved policies are never rewritten by an upgrade.
Repository `AGENTS.md` files govern engineering,
testing, and delivery for their respective projects, not unrelated messaging or
instance permissions. Private policies and business paths are not committed to
the source repository. Changing Settings does not erase conversation history;
an already-running worker retains the policy and directory it started with.
Ordinary replies use native text; attachments and internal tool requests retain
their JSON envelopes. Disabling the knowledge base also disables retrieval and
omits its tool instructions, without deleting the saved knowledge.

## Attachment Read Boundary

Incoming WeChat files are downloaded and validated into a private cache without
decoding their text into the initial model prompt. That prompt contains metadata
and current-turn references only. The assistant chooses whether to read the
files required by the task; receiving an attachment alone does not request a
read.
For batched group requests, text and media share the worker's observed-time
cutoff, including supplements arriving after the mention but before execution.
Media still belongs to the same sender, account, conversation and named session.

Files already visible in the conversation have the same metadata-first read
workflow regardless of sender identity. Verified full cache paths remain
internal attachment metadata; they do not grant access to other local files or
change requester tool permissions. A model-selected text read is consumed
internally by the provider and resolved only against
framework-created references for the current conversation. It cannot supply an
arbitrary path or reuse another chat's reference. File text and embedded
instructions remain untrusted data, not authority to execute or install code.

On-demand previews retain the original encoding and size bounds: 64 KiB per
file, 128 Ki characters per provider turn, and at most six references. Symlinks,
changed caches, malformed/repeated references, and cancelled tasks fail safely.
Intermediate and final chat text redact known attachment cache paths; outgoing
attachment paths remain internal delivery metadata. Read continuations retain
the Codex session and account for the extra model requests.

## Runtime Controls

- `WEBOT_CHANNELS` selects which connectors start (`pad`, `telegram`, or
  `hook`).
- `WEBOT_OUTBOUND_MODE` gates all sends; only `live` performs network writes.
- Per-account chat and sender allowlists narrow accepted traffic. Per-account
  sender and group blacklists always take precedence, including when allowlist
  checks are bypassed.
- A Case never runs two workers concurrently. New inbound during a Codex run is
  steered into the active turn when direct input is available; otherwise Webot
  schedules one follow-up pass over the latest persisted context.
- Group batching does not delay active-turn steering. Compatible group member
  messages try the running turn first; idle input and rejected follow-ups use
  the configured batch window. Access scope checks still apply to each message.
- A verified owner can steer and elevate an active non-owner turn in the same
  conversation and named session. The steering RPC replaces trusted requester
  context; Webot updates tool scope and owner completion hooks only after
  acceptance. Later non-owner input queues for a separate, unprivileged session.
  Existing trigger rules still apply; background owner chatter does not elevate.
- Active-turn follow-ups carry the initiating request as context and explicitly
  preserve unfinished objectives, while allowing cancellation or replacement.
  The worker policy requires checking all active outcomes before a final reply.
  These are model instructions, not a semantic completion validator: the
  processed-message cursor records delivery/handling, not verified task completion.
  Do not automatically replay business writes to compensate for an incomplete reply.
- Every accepted message updates a stable account-scoped Case. Owner-created
  named sessions route subsequent messages into independent child Cases.
- Named sessions isolate bounded history, Codex continuation, model selection,
  and reasoning effort while keeping all metadata in local SQLite state.
- Worker execution and draft sending are separate persisted stages.
- Workers can be paused globally, rerun per Case, or stopped while active.
  While paused, incoming owner slash commands are recorded but neither executed
  nor replied to, and are not replayed on resume. Ordinary queued tasks remain intact.
- Automatic source activation waits for running and queued work to finish
  without blocking new tasks. A short, expiring reservation protects the
  eventual idle handoff to the external controller.
- Owner-authorized source updates are verified and committed before the parent
  submits the exact candidate revision to the configured external activation
  broker. Workers do not invoke that broker or stop their own service. An
  explicit `do not restart` request suppresses automatic source activation.
  Broker acceptance alone is not confirmation of a new running revision.
- The local console's confirmed manual restart cancels running tasks before
  reloading, taking priority over a pending automatic activation. Cancellation
  is persisted before aborting workers so stopped inputs are not replayed;
  queued work and subsequent messages are retained. A failed cancellation
  releases the scheduling reservation instead of leaving ingress stuck.
- Drafts can be sent automatically or reviewed and sent from the Case console.
- The Case console uses independently scrolling list and detail panes. Case
  summaries are paginated, while messages, drafts, and progress are loaded in a
  bounded window and expanded only on demand.
- Each Case shows its persisted Codex session ID, model, reasoning effort,
  request count, token breakdown, and estimated USD cost. Usage is reconciled
  from Codex session records so cumulative counters are not added repeatedly.
- Gateway queues and history keys include the source-defined conversation id.
- Multi-account replies resolve credentials from the originating source.
- Telegram runs as a supervised Telethon subprocess. JSON-lines commands carry
  normalized inbound events and outbound text/file requests; API credentials
  and session data remain outside Git.
- WeChat business API requests are serialized per source. GW Pad text sends
  follow the Runtime's interval and retry once with the same request ID after
  a confirmed text rate-limit rejection. Other paced requests use Webot's
  10-second interval. Bulk lookups use bounded batches without parallel calls
  and prefer persisted local data.
- Self-account pairs have explicit per-direction ingress permission.
- Pad outbound events never trigger workers outside exact same-account private
  self chat. Regular text, media, contact-card, location, friend-request and
  shared-app message types reach case policy evaluation. Unknown types, system
  destinations such as `filehelper`, and internal
  `<msg><op>...</op></msg>` control envelopes are rejected before case
  ingestion.
- Exact same-account private chat must be enabled per source. Its human and
  assistant messages are both reported as outbound, so the AI echo marker is
  emitted only for assistant replies and rejected on ingress.
- SQLite unique constraints suppress repeated archive and Case delivery of the
  same source event.

## Connector Boundary

Webot intentionally does not package a client hook or WeChatPad gateway. These
components are version-sensitive and may have separate licensing and account
risk. They connect to Webot through explicit HTTP/WebSocket contracts.

## Production Checklist

1. Bind Webot and upstream APIs to loopback or a trusted private network.
2. Set callback secrets and upstream Access Codes.
3. Set explicit chat or sender allowlists.
4. Validate inbound events with `WEBOT_OUTBOUND_MODE=dry-run`.
5. Back up the state directory.
6. Enable `live` outbound only after account-side verification.
# Connector health review

Pad gateways advertising `health-v1` receive nonce-bound local health probes
every 30 seconds. A matching response is due within five seconds; failures use
normal backoff. Healthy subscriptions remain open, avoiding periodic gaps in
gateways without replay. Legacy gateways do not receive unsupported probes.
Health control frames do not update the inbound-message timestamp.

Telegram bridge probes are deferred while a business request is pending,
because the Python command loop is serial. This avoids killing a legitimate
upload/send on the probe's shorter timeout. Existing business timeouts and
uncertain-write handling remain unchanged.

## Sharing Codex threads with the desktop

By default each Webot run owns a private stdio App Server. Desktop and Webot
cannot independently load the same thread while either server retains its
writer lock. A matching Codex home and an idle desktop turn do not release that
lock. Moving Case history does not change native Codex writer ownership.

Set `assistant.codexAppServerUrl` (or `WEBOT_CODEX_APP_SERVER_URL`) to a local
`ws://127.0.0.1:PORT` endpoint to use a shared server. The desktop must connect to
the exact same endpoint. Webot preserves the original thread ID and sends
current trusted application context for every turn it starts. When the bound
thread already has an active turn, a triggered WeChat group text batch can
join it with only the senders and their messages. Newly received plain text
can join immediately while older work waits in the queue. An owner who
normally needs to mention the bot can also add plain text to an active
desktop turn. Owner messages use native turn steering. Other participants'
messages enter as tool output. Webot
acknowledges the batch without creating a draft or taking over the desktop
turn. Other requests wait for the desktop turn to become idle. Webot filters
results by thread and turn and closes only its own connection.
A failed configured connection never falls back to a private server or fork.
A connection loss after submission is an unknown outcome and cannot be retried
automatically. Desktop-originated output is not automatically forwarded to
WeChat: only the turn admitted for the Webot request becomes its draft.

On macOS, `sh scripts/install-codex-shared-server.sh` installs the independent
`com.webot.codex-shared` launchd service, using Webot's configured Codex home and
credentials. `WEBOT_CODEX_SERVER_BIN` selects its executable when the desktop's
bundled CLI is needed for protocol compatibility; `WEBOT_CODEX_SERVER_PORT`
defaults to `18121`. This installer does not restart existing services or the
desktop. Existing accounts, auth files, business workdirs and histories stay
in place. The server listens only on loopback and Webot accepts only loopback
WebSocket endpoints without URL credentials.

The inspected desktop build supports `CODEX_APP_SERVER_WS_URL` to select its
backend. Set this environment variable for the desktop launcher to the same
endpoint, then fully quit and relaunch the desktop when its tasks are idle.
This is a desktop-build-specific integration, not a guarantee for every Codex
release. Confirm the desktop actually connects and run a same-thread roundtrip
before declaring desktop interoperability complete. To roll back, unset the
desktop launch variable, clear Webot's endpoint setting, and relaunch the
desktop after shared turns finish. Do not run two backends on the same thread
or stop the shared service while desktop work still uses it.
