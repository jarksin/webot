# Webot Repository Guidelines

## Scope

These instructions apply only to work on this repository: source inspection,
code changes, tests, builds, and releases. Do not use this file as the policy
for unrelated messaging or business tasks.

Webot instance identity, requester permissions, credential-delivery rules, and
default business directories are defined by the private instance AGENTS.md
edited in Webot Settings. This repository does not redefine those rules.
Instance-specific IDs, private paths, credentials, and organization rules
belong in the local Webot data directory and must never be committed.

## Development

### Simplicity And Scope

1. Avoid over-defensive code and overengineering: do not expand code for
   extremely unlikely edge cases or concurrency issues merely because it is
   "theoretically more robust".
2. Validate external data once at the boundary, then rely on the type system
   internally. Do not repeat the same checks at every layer.
3. Avoid premature abstractions: inline single-use logic near its caller;
   do not extract helpers without a concrete benefit.
4. Control complexity: use `try/catch` only when necessary. Keep logic in one
   clear function when splitting it would not improve clarity.
5. Leave unrelated code untouched and skip tests unrelated to the change or
   otherwise unnecessary. Documentation-only changes need content and
   whitespace checks, not application test suites.

- Named sessions, persistent Codex continuation, owner control commands,
  WeChat ingress/egress, attachment delivery, case scheduling, and guarded
  worker draining are generic framework capabilities. Privacy or
  organization-specific cleanup must not remove them.
- Preserve trusted-sender identity checks, conversation isolation, scoped
  attachment access, and configured gateway transports. Do not add desktop
  WeChat automation or weaken access checks.
- Run `npm run verify` after source changes.
- Keep runtime databases, messages, logs, private configuration, credentials,
  generated media, and build output out of Git.
- Commit source changes before creating a release candidate.
- A worker must not stop or restart the service process that is executing it.
- For owner-authorized changes that require a service reload, completion includes
  handing the committed candidate to the configured external activation broker
  and verifying its returned runtime revision. Do not stop at a source-only
  result when that broker is available, unless the owner explicitly asks not to
  activate the change.
