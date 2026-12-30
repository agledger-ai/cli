---
name: agledger-cli
description: Use when an agent needs to record what it was asked to do and what it did, submit completions, read verdicts, or verify audit exports, through the `agledger` CLI against a self-hosted AGLedger Server.
---

# AGLedger CLI

Thin pass-through to the AGLedger API. The CLI sends your call to the API as written and forwards the response, with no flag-to-body translation.

## Setup
Credentials resolve per command with this precedence: `--api-key` flag > `AGLEDGER_API_KEY` env > `AGLEDGER_OIDC_TOKEN_CMD` > `AGLEDGER_OIDC_TOKEN_FILE` > stored profile (after `agledger login`). API URL: `--api-url` flag > `AGLEDGER_API_URL` env > stored profile URL.

OIDC instead of an API key: set `AGLEDGER_OIDC_TOKEN_CMD` to a command that prints an OIDC JWT from your identity provider, or `AGLEDGER_OIDC_TOKEN_FILE` to a file holding one (optional `AGLEDGER_OIDC_AGENT_ID`, an assertion only: the token decides the agent, and a different id, or any id on a token bound to no agent, is 403 `CERT_AGENT_BINDING_MISMATCH`; bind the agent with `PATCH /v1/agents/{id}` and `oidcIss`/`oidcSub`, or `claimMapping.agent_id` on the trusted issuer). The CLI exchanges a fresh token for a short-lived cert, signs request bodies with the key the cert binds, caches both in `~/.agledger/oidc-certs/` (0600) for later commands until the cert's refresh point (`AGLEDGER_OIDC_CERT_CACHE=0` turns that off), and re-exchanges on expiry or a 401. `agledger auth` shows the cert identity; `--verbose` names the credential source on stderr. Failures: `OIDC_TOKEN_SOURCE_FAILED` (exit 3, names the variable, carries the command's stderr) and `OIDC_EXCHANGE_FAILED` (forwards the Server error and its `recoveryHint`).

**There is no default API URL, and it is not optional.** AGLedger is self-hosted, so the CLI has no server to guess. If none of those three sources supplies one, or the one it supplies is not an absolute `http(s)` URL, the command exits 2 with `CONFIG_ERROR` rather than calling a placeholder host. The URL is checked before the credential.

## Primary command: `agledger api`
Call any API endpoint:

```
agledger api <METHOD> <PATH> [--data JSON | --input FILE | -F key=value | -f key=value ...]
```

## Workflow (start here)
1. `agledger discover`: health, identity, scopes, quickstart steps.
2. `agledger api GET /v1/schemas`: list Record types.
3. `agledger api GET /v1/schemas/{type}`: required fields + examples.
4. `agledger api POST /v1/records --data '{"type":"...","criteria":{...}}'`: create a record.
5. `agledger api POST /v1/records/{id}/completions --data '{"evidence":{...}}'`: submit a completion when done (only for a type with a completion phase; a notarize-only type terminalizes at RECORDED on create).
6. Most API responses carry `nextSteps`; follow them when present. Listing pages, `GET /v1/schemas` and `GET /v1/admin/orgs` carry none.

## Permits: approval before an action
A permit is a record of a type whose lifecycle is `permit` (Server 4.2.0 or later). The agent in front of an action proposes it, an approver that is neither that agent nor the party that asked decides, and the proposing agent uses the approval just before the action runs.
1. `agledger api POST /v1/records --data '{"type":"<permit type>","requestedBy":{"subject":"user:alice@example.com"},"criteria":{...}}'`: propose the action (scope profile `agent-checker`). The response carries `status: PENDING_APPROVAL` and the `actionDigest` to redeem with.
2. `agledger api GET '/v1/records/search?awaitingActor=approver'`: the approver's queue (scope profile `agent-approver`).
3. `agledger api POST /v1/records/{id}/approve --data '{"note":"..."}'`, or `/deny --data '{"reason":"..."}'`: the decision. `/revoke` ends a pending or approved permit early.
4. `agledger api POST /v1/records/{id}/redeem --data '{"actionDigest":"<from step 1>","requestId":"<one id per use>"}'`: use the approval, then run the action. The same `requestId` again returns the same answer with `replayed: true`.
5. `agledger api GET /v1/records/{id}/permit-evidence`: the action, who asked, who decided, every use, and named checks over the signed chain. It takes a key with scope `audit:read` (an admin key, or an agent key granted it); the `agent-checker` and `agent-approver` profiles of steps 1 to 4 answer 403. `agledger verify` on the permit's audit export runs the same checks offline and reports them as `permit`: a failed check reads `FAIL` (`verdict: "failed"`, exit 1) on a chain that verifies too. Give `--expected-entry-count <n>` (the entry count the Server reports for the record) to get `permit.status`; without it the status is `null`, `permit.lastEntryStatus` is the last one the export holds, and a later entry such as a revocation is not ruled out.

## Ways to pass a body
- `--data '{"k":"v"}'`: raw JSON string (agent-friendly)
- `--input file.json`: read JSON from file
- `--input -`: read JSON from stdin
- `-F key=value`: repeatable; types parsed (`true`/`false`/`null`/numbers that print back as typed, so `0123` stays a string); nested via `a.b=v`; arrays via `arr[]=v`
- `-f key=value`: same, value taken verbatim as a string. Required for identifiers that look numeric (`externalTaskId`, `correlationId`, `platformRef`, `projectRef`, `publisher`): the Server does not coerce a JSON body, so `-F externalTaskId=4821` sends a number and is refused. Do not quote around `-F` to work around it; the quote characters land inside the notarized value.

## Discovery commands
- `agledger list-commands --json`: the CLI-local commands
- `agledger help-json <command> --json`: per-command schema with args and flags
- `agledger api GET /openapi.json`: full API route catalog

## Offline audit verification
- `agledger verify <audit-export.json> --trust-anchor sha256:<digest>`: verify a record audit export offline (COSE_Sign1 envelopes per RFC 9052, hash chain + envelope signatures, ML-DSA, ES384, ES256 or Ed25519). No network, no API key. `--trust-anchor` (repeatable) is the SPKI digest of a vault key taken out of band (the installer prints the first one); the signed key statements in the export are walked from it. Exit 0 when nothing failed (read `verdict`), 1 when the export is broken, 2 on a usage error, 3 when a `--trust-anchor` was given and not met (an export from another Server, one carrying keys of its own, or a pin from before the Server moved to ML-DSA, where the output names the handed-over key in `keyTrust.successorPins`: confirm the current pin with the operator and run again), 4 when the export would be valid had the checks this host refused, under algorithms the verifier supports, verified (`COULD NOT VERIFY`, `verdict: "unverifiable"`: nothing was found wrong, and the signatures this host refused were not verified, so this is not a verified result, as for an Ed25519 export on a host whose OpenSSL FIPS provider is active, under any pin; findings that follow from those checks are marked and named in `uncomputable.consequences`; re-run on a host whose runtime computes the algorithm, and do not report it as tampering; a check under a key of a type the verifier cannot compute is 1); `--json` for structured output, with `verdict` (`trusted`, `unanchored`, `unverifiable`, `failed`). `--distrusted-key sha256:<digest>[@<instant>]` (repeatable, needs `--trust-anchor`) mirrors the operator's `VAULT_DISTRUSTED_KEYS`; `--keys <file>` supplies keys (a saved `GET /v1/verification-keys` response works as is); `--require-key-id <id>` rejects exports signed by an unexpected key; `--require-supplied-keys` refuses the export's own embedded keys; `--expected-entry-count <n>` holds the export to a count taken out of band; `--agent-keys <file>` re-verifies agent signatures (an OIDC cert agent's keys collect in `AGLEDGER_AGENT_KEYS_FILE` when it is set); `--anchor-doc <file|dir>` (repeatable) holds the export to the Server's anchor bucket (`ANCHOR_CHAIN_CUT`, `ANCHOR_CHAIN_REWRITTEN`, `ANCHOR_FORK`); `--compliance-record <file>` (repeatable) holds a compliance record's body to the `contentHash` its entry signs (`CONTENT_HASH_MISMATCH`, `CONTENT_FIELD_DRIFT`, `CONTENT_ROW_UNSIGNED`).
- `agledger verify <checkpoint.json> --keys <keys.json> --trust-anchor sha256:<digest>`: verify a signed tree head of the org-read log (an item of `GET /v1/audit/org-reads/checkpoints`, or the cosign response) offline: its signed claim against its fields, its signature under an anchored key in its window. `--keys` (a saved `GET /v1/verification-keys`) is required. Add `--proof <proof.json>` (`GET .../checkpoints/{id}/proof?leaf=<n>`) and `--leaf <row or page of GET /v1/audit/org-reads>` to check a read is in that tree head (`TENANT_READ_PROOF_INVALID`); the listing row binds only its leaf hash, so `leaf.fieldsBound` is false. Give pages of `GET /v1/audit/org-reads` and of its checkpoints together to walk them: every signed root the leaves reach is recomputed (`TENANT_CHECKPOINT_ROOT_MISMATCH`), and `heldTo` names the tree head that holds them. `--cosign-key <witnessKeyId>=<base64 SPKI>` verifies a witness co-signature (`TENANT_CHECKPOINT_COSIGNATURE_INVALID`), `--require-cosignature` demands one. Same verdicts and exit codes as an export; `--json` carries `kind`.
- `agledger verify <page files or their directory> --trust-anchor sha256:<digest>`: verify a walk of `GET /v1/audit-vault/export` or `GET /v1/audit-vault/schema-chain/export`, the pages of one query, the last with a null `nextCursor`, each saved to its own file (JSON or NDJSON), in any order. Every chain is verified; one the walk holds only in part, and a walk that does not end at a null `nextCursor` or shows a page missing, reads `VERIFIED, NOT ANCHORED` at best (exit 3 under a pin) and is listed with why. Each page is read at its own `exportMetadata.exportDate` for batched entries with no proof yet; `--as-of <RFC 3339>` is the time you read the artifact: it dates pages that state none and beats the unsigned read times for anchors (an anchor above the last entry held reads `VERIFIED, NOT ANCHORED` until it is given). `--acknowledgements <file|dir>` gives acknowledgements of lost history the artifact does not carry. `--checkpoints <file>` (a saved `GET /v1/audit-vault/checkpoints` page, repeatable) holds each chain's end to a signed checkpoint (`CHECKPOINT_HASH_MISMATCH`, `CHECKPOINT_ROW_MISSING`); `--anchor-doc` compares anchor documents with the chains the walk holds, judged through `--as-of`, else the latest page read time. A walk with no entries exits 2 (`EMPTY_WALK`). Same verdicts and exit codes as an export.

**Read the verdict, not just the exit code.** Without `--trust-anchor` a chain that verifies prints `VERIFIED, NOT ANCHORED`, exits 0, and its JSON carries `keyTrust.status: "no_anchor"`: the signatures were checked against keys nobody pinned, and a key planted on the Server alone would pass. A run with `--trust-anchor` that verified no signature under an anchored key (unsigned history) is also `VERIFIED, NOT ANCHORED`, with `keyTrust.status: "no_anchored_signature"`. Both carry `verdict: "unanchored"`. Only `PASS` (`verdict: "trusted"`, `keyTrust.status: "walked"`) says the keys are linked to one you trust.

**What verification checks:**
- Every entry's signature verifies under a key listed in the export (or supplied via `--keys`) and valid at the time the entry was written, and, with `--trust-anchor`, that key is linked by signed key statements to the one you pinned (else `CHAIN_SIGNING_KEY_UNANCHORED`).
- Payloads match what was signed (the SHA-256 recomputation equals the hash the entry records for the signed COSE_Sign1 bytes).
- The hash chain is contiguous from the first entry to the last: no entries inserted, removed, or reordered between positions.
- On failure, `brokenAt.code` is a canonical SCREAMING_SNAKE failure code (e.g. `CHAIN_HASH_MISMATCH`, `CHAIN_SIGNATURE_INVALID`, `CHAIN_SIGNING_KEY_UNANCHORED`, and `KEY_STATEMENT_INVALID`, `KEY_CLOSURE_INVALID`, `CHAIN_KEY_WINDOW_DRIFT`, which are listed under `keyTrust.findings` and are `brokenAt` at position 0 only when the chain itself is intact). A `CHAIN_KEY_WINDOW_DRIFT` whose detail names a `--distrusted-key sha256:<digest>@<instant>` is the export saying the Server distrusts that key from that instant (`distrustedFrom`): its unsigned word, so confirm the instant with the operator before rerunning with that flag.

## Agent-native patterns
- `--json` on every command (auto when piped)
- `--quiet` for exit-code-only operation
- `--dry-run` on `agledger api` shows the request without sending
- `--paginate` on GET follows cursors, streams NDJSON
- `--output <file>` writes the response body to a file; a text response (`format=html|csv|ndjson` audit export) is written exactly as the Server sent it, and printed raw to stdout when no file is given
- Structured errors on stderr: the CLI's own are `{code, message, suggestion, ...}`; an API error is the Server's RFC 9457 body, verbatim, with its text in `detail`
- Semantic exit codes (0-10)

## Credentials
- `agledger login --api-key <key> [--profile NAME]`: verifies key, stores in `~/.agledger/config.json` (0600). After login, plain `agledger api ...` calls authenticate from the stored profile (no flag/env needed).
- `agledger login --oidc --oidc-token-cmd <command> | --oidc-token-file <path> [--oidc-agent-id ID] [--profile NAME]`: stores the source (never a token, cert or key). A command is verified first with one exchange; a file is only checked to hold a JWT, since exchanging it would spend the token until the file rotates.
- `agledger config use <profile>`: set the active profile; `agledger api ... --profile NAME` uses a specific one per-invocation.
- `agledger logout [--profile NAME | --all]`: removes the active profile unless `--profile` names another; exits 2 `MISSING_INPUT` when there is no such profile (`--all` with nothing stored included). Removing the active profile leaves none active (`activeProfile: null`); choose another with `config use`
- `agledger config list | get | use <profile> | path`
- `agledger auth`: check login state and identity, including the OIDC cert (exit 0 when nothing is configured)
