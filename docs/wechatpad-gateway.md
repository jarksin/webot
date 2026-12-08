# WeChatPad Gateway

Webot connects to a separately operated WeChatPad-compatible gateway. The
gateway handles the WeChat protocol connection; Webot handles message policy,
cases, assistant sessions, knowledge, drafts, and replies.

## Required Settings

Configure each account with:

- A stable account ID such as a `wxid`.
- The gateway HTTP API URL.
- The gateway WebSocket URL.
- An account-scoped access token or a path to a protected token file.
- Optional private-chat, group-chat, mention, and keyword allowlists.

Credentials, gateway sessions, protocol state, and logs are runtime data. Keep
them outside this repository and restrict their filesystem permissions.

## Channel Policy

Each account can be enabled or paused from Settings without deleting its
credentials or account session. Connector changes and controlled reloads wait
until both running tasks and the task queue are empty. New tasks retain priority
while a reload is waiting. Only the final switch briefly reserves scheduling;
an abandoned switch releases that reservation automatically.

When Workers are OFF and no task is running, saved connector settings can apply
without draining the paused queue. The queue and paused state are retained.
Connection detection uses saved settings and does not overwrite form edits.
The header's `Discard` button is available while Workers are OFF; it abandons
queued and waiting tasks while keeping history and running tasks. Discarded
cases can still be run manually.

`allowlistOnly` prevents private bot-name commands from bypassing the private
allowlist. `keywordOnly` additionally requires a configured summon word in
private and group messages; a mention alone does not trigger a reply.
Both settings are optional and leave existing account behavior unchanged when
disabled. Group allowlists, blacklists and self-chat controls still apply.

`groupMentionAnywhere` allows a mention of the account in any unblocked group
to pass the group allowlist. It does not bypass private-chat rules or the
optional `keywordOnly` requirement. Unmentioned messages keep the ordinary rules.

`selfChatWithoutPrefix` is an opt-in exception to `keywordOnly` for an account's
own private self-chat. It requires `allowSelf`; associated accounts, other
private chats and groups keep their existing trigger rules. Blacklists and
assistant-echo filtering still apply.

`groupReplySenderIds` opts selected senders into replies without a summon in
explicitly allowlisted groups. It does not enable private chats or bypass
`keywordOnly`, blacklists, or group allowlists. Other untriggered group messages
remain conversation context. The default empty list preserves summon-only behavior.

`groupHandoffSenderIds` identifies accounts whose later group messages cancel a
pending draft before delivery. This conservative handoff avoids replying over a
human answer; a subsequent customer question can start a new turn. Canceled
drafts remain recorded as `superseded` and cannot be sent again. These account
IDs affect reply scheduling only and never grant owner access.

Group answers use the confirmed gateway's `/v1/messages/quote` endpoint when
the incoming message has an exact server ID and usable sender/type metadata.
The reply quotes the first question in the current batch, even after accepted
steering messages. Processed-message cursors and human-handoff checks still
advance through accepted supplements. Missing quote metadata uses ordinary text;
a failed quote is not automatically resent as text because delivery may be uncertain.
QW messages retain their existing transport.

`mentionDisplayNames` maps trusted member IDs to display aliases. In plain-text
group replies, an explicit `@alias` in generated text also adds that member to the
gateway's native mention list, alongside the triggering sender. Private replies
and unknown aliases do not create mentions. Native quote replies use the
sender's display name without a separate mention message.

## Automatic Friend Acceptance and Red Packets

Each Pad source can opt into `autoAcceptFriends` and `autoReceiveRedPackets`
in Settings JSON. Both default to false. These actions process incoming gateway
events independently of ordinary chat trigger words and allowlists; blocked
senders and blocked chats remain excluded. The source must be enabled and
outbound mode must be live. Other accounts retain their own policies.

Friend acceptance requires a gateway type-37 event with an accept-ready,
persisted `friend_request_id`. Red packets require type-49 app subtype 2001
and the original XML; the receive response supplies the context for opening.
The fixed account-scoped v1 APIs are used through the shared per-source request
queue, including its ten-second minimum interval. The administration console
exposes the two account switches. After successful acceptance or opening,
the assistant receives a confirmed platform event and composes its reply using
the current local AGENTS.md and relevant approved public knowledge. Put tone
and introduction/thanks preferences there; reply text is not a fixed template
or a per-account text setting.

Replies require an explicit successful operation acknowledgement from the
gateway. Friend acceptance must confirm `accepted` for the exact request ID;
red packets must complete opening, not merely return receive parameters.
An empty response, negative acknowledgement, timeout or uncertain result does
not trigger reply generation or sending.

Event composition uses public access, no resumed user session, no chat history,
and no raw friend tickets or packet XML. Only generated text can be sent.
Introductions go privately to the applicant; thanks go to the original
conversation, mentioning the packet sender in a group. The assistant may choose
silence. Generation failure never falls back to a fixed reply, and activation
waits for in-progress reply generation.

Attempts and outcomes are retained in private runtime state and the captured
message decision. Replayed events cannot repeat an attempted operation,
including replies and after reload. Reply delivery is recorded separately from
the successful acceptance or receipt. Failures or uncertain outcomes require inspection of
the gateway operation record before a manual retry. Enabling the policy does
not process old pending friend requests or historical red packets.

## Local Example

A local gateway may expose endpoints similar to:

```text
HTTP: http://127.0.0.1:18102/api
WS:   ws://127.0.0.1:18102/ws/<account-id>
```

Authentication and route details depend on the gateway implementation. Use its
own documentation to obtain credentials and establish the account session.

## Validation

1. Add the account in the Webot administration console.
2. Save the HTTP, WebSocket, account ID, and credential settings.
3. Run the connection check.
4. Keep outbound mode set to dry-run while validating inbound events.
5. Enable live outbound only after verifying the correct account and chat.

Webot sends normalized messages to assistant providers. Raw gateway envelopes
and credentials are not included in assistant prompts.

## Group Support Configuration

An installation can add `groupPolicies` to a Pad source, keyed by exact group
ID. For accounts managed in Webot settings, open the group conversation's
settings to edit its default trigger, member filters and acknowledgement filter.
The ordinary source allowlist and blocklist still apply. Each policy supports:

- `triggerMode`: `all`, `mention`, or `keyword`. Leave empty to use the account default.
- `triggerKeywords`: custom keywords for `keyword` mode. An empty list uses the account keywords.
- `listenAll`: legacy equivalent of `triggerMode: "all"` when no explicit mode is set.
- `ignoredSenderIds`: never trigger a reply for these stable sender IDs.
- `mentionOnlySenderIds`: require a mention of the source account from these senders.
- `ignoreAcknowledgements`: ignore standalone closings such as “好的” or “谢谢”; questions and attachments still trigger.
- `batchWindowMs`: collect messages for a fixed window after the first trigger,
  then process all pending messages after the case cursor in one run. Messages
  arriving during a run form the next batch. The deadline survives reloads.
- `intermediateRecipientId`: privately send intermediate agent messages to this
  configured owner sender ID through the same source. In personal WeChat groups,
  an update beginning with an unambiguous `@name` of an observed group member goes
  to the source group with a native mention when automatic sending is enabled.
  Ordinary progress, unknown/ambiguous names, and review-only conversations stay
  private. Final replies retain their existing group route. This is independent
  of private-chat intermediate output; recipients outside `policy.ownerSenderIds`
  receive nothing.
- `supportInstructions`: an owner-authored, limited support delegation. In that
  group Codex receives `support` access, without owner commands, private knowledge
  or local artifact delivery. State exact source/log/account boundaries in the
  installation's private AGENTS.md and policy. Group messages cannot extend them.

`assistant.additionalWorkingDirectories` lists additional repository paths for
workers while preserving the primary working directory. Paths and group/account
identities belong in private settings, not the repository. Directory availability
does not grant a requester permission to read it.
