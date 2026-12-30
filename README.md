# @agledger/cli

The official CLI for the [AGLedger](https://agledger.ai) API: change control for AI agents. Agent memory, approvals, notifications, and audit trail: one API, one signed ledger, self-hosted.

Requires an AGLedger Server 2.0 or later for API-key use. OIDC cert exchange needs Server 4.0.0 or later; against an older Server, keep the previous major release for cert exchange. For a 1.x Server, use `npm i -g @agledger/cli@1.5.0`, the last release that supports it.

A thin pass-through to the API. The CLI sends your request to the API as written and forwards the response. It has no per-endpoint wrappers and does not translate flags into request bodies, so a route the API adds works without a CLI release. Every AGLedger API route is reachable via `agledger api <METHOD> <path>`. An agent skill file, `SKILL.md`, ships with the package.

**Learn more**

- [agledger.ai](https://agledger.ai): what AGLedger is and who needs it
- [How it works](https://agledger.ai/how-it-works): the record, completion, and verdict lifecycle
- [Glossary](https://agledger.ai/glossary): canonical definitions of Record, Completion, SCITT Receipt, Verdict, Settlement Signal
- [API reference](https://agledger.ai/api): every endpoint the CLI covers
- [Documentation](https://agledger.ai/docs): installation and integration guides

## Install

```bash
npm install -g @agledger/cli
```

## Quick Start

```bash
export AGLEDGER_API_KEY=agl_agt_...
export AGLEDGER_API_URL=https://your-agledger-instance

# Check health, identity, scopes, and get the quickstart workflow
agledger discover

# List Record types
agledger api GET /v1/schemas

# Create a record (raw JSON body). Types are customer-registered; a fresh org
# is seeded with `notarize-generic-v1` (and 4 other editable samples).
# `criteria` is validated against the JSON Schema you registered for the type.
agledger api POST /v1/records --data '{
  "type": "notarize-generic-v1",
  "criteria": { "summary": "summarize Q3 filings" }
}'

# Or build the body with typed fields. Use -f for a value that must stay a
# string: the Server does not coerce a JSON body, so an all-digit identifier
# passed with -F is sent as a number and refused.
agledger api POST /v1/records \
  -F type=notarize-generic-v1 \
  -F criteria.summary='summarize Q3 filings' \
  -f externalTaskId=4821

# A type with a completion phase, such as the seeded principal-gate-generic-v1,
# takes a Completion once the record is ACTIVE; autoActivate gets it there on
# create. Note the `id` it returns.
agledger api POST /v1/records \
  -F type=principal-gate-generic-v1 \
  -F criteria.summary='deliver 500x copper wire' \
  -F autoActivate=true

# Submit a completion. Note the `id` it returns.
agledger api POST /v1/records/<record-id>/completions \
  --data '{"evidence":{"summary":"delivered 500x copper wire","evidenceUrl":"https://orders.example.com/CW-500"}}'

# The principal agent renders the verdict (accept or reject) on that completion,
# using its own key. The Record becomes FULFILLED on accept.
agledger api POST /v1/records/<record-id>/verdict \
  --data '{"completionId":"<completion-id>","verdict":"accept"}'
```

## Provenance, search filters and the HTML export

These are request fields and query parameters a Server offers from 3.0.0, sent through `agledger api` like any other.

```bash
# Say which model and software produced a record or a completion. Every key is
# optional; digests are sha256:, sha384: or sha512: hex.
agledger api POST /v1/records/<record-id>/completions \
  --data '{"evidence":{"summary":"done"},"producedBy":{"modelProvider":"acme","modelId":"m-1","agentSoftware":"runner","agentSoftwareVersion":"2.4.0"}}'

# Filter by trace id, by producer, or by a numeric bound (-F writes the bracket form
# criteriaGte[amount]=500; the same pattern covers criteriaGt/Lt/Lte and metadataGt/Gte/Lt/Lte)
agledger api GET /v1/records/search -F criteriaGte.amount=500 -F producedBy.modelId=m-1
agledger api GET /v1/records/search -F traceId=<32 lowercase hex> -F originRecordId=<record-id>

# Count records instead of listing them, grouped by up to two comma-joined dimensions
agledger api GET /v1/records/counts -F groupBy=status,type

# A verdict signed by a named person: `signatureMeaning` is authorship, review,
# approval or responsibility. It is taken only on an ephemeral OIDC cert; the Server
# refuses it with 422 on an API key.
agledger api POST /v1/records/<record-id>/verdict \
  --data '{"completionId":"<completion-id>","verdict":"accept","signatureMeaning":"approval"}'

# The audit export as a self-contained HTML page, written as the Server sent it
agledger api GET /v1/records/<record-id>/audit-export -F format=html --output audit.html
```

A text response (the `html`, `csv` and `ndjson` exports) is printed or written as the Server sent it. `agledger verify` reads the default JSON export and the HTML export.

## Why a pass-through?

- **No per-route code.** The CLI holds no list of routes, so it does not need a release when the API adds, renames or removes one.
- **One mental model.** The API docs are the CLI docs. What you read in the OpenAPI spec is what you type.
- **Every API route.** `agledger api` reaches all of them, not a hand-picked subset.

## Ways to pass a body

| Flag | When to use |
|---|---|
| `--data '{...}'` | Agent-friendly: one JSON string |
| `--input file.json` | Complex payloads; reuse files |
| `--input -` | Pipe JSON from stdin |
| `-F key=value` (repeatable) | Shell-friendly; typed (`true`/`false`/`null`, and numbers that print back as typed, so `0123` and `-0` stay strings); nested via `a.b=v`; arrays via `arr[]=v`; JSON literals via `k={...}` / `k=[...]` |
| `-f key=value` (repeatable) | Same, but the value is taken verbatim as a string |

Merging order (low → high): `--data` → `--input` → `-F`/`-f` → `--query`. Later sources override earlier keys.

### `-F` types the value; `-f` does not

The Server does not coerce the fields of a JSON body, so a field declared
`string` refuses a number. `publisher`, `platformRef`, `projectRef`,
`externalTaskId` and `correlationId` are plain strings that carry identifiers
minted by other systems, and those are frequently all digits:

```bash
agledger api POST /v1/records -F type=notarize-generic-v1 -F criteria.summary=x -F externalTaskId=4821   # sends 4821, refused
agledger api POST /v1/records -F type=notarize-generic-v1 -F criteria.summary=x -f externalTaskId=4821   # sends "4821"
```

Reach for `-f` rather than quoting. Shell quotes that survive into the value
(`-F externalTaskId='"4821"'`) reach the Server as a string with the quote
characters inside it, and the Server accepts that: the Record is notarized,
signed and tamper-evident, with an identifier no other system will match.

## Verifying an export offline

`agledger verify` checks a Record's audit export with no network and no API
key: the hash chain, every COSE_Sign1 envelope signature (ML-DSA, ES384, ES256 or Ed25519),
and the bindings between the signed bytes and the fields beside them.

```bash
# Save a Record's audit export
agledger api GET /v1/records/<record-id>/audit-export > audit-export.json

# Verify it against a vault key you pinned
agledger verify audit-export.json --trust-anchor sha256:<digest>
```

The HTML export (`?format=html`) verifies the same way: `agledger verify`
reads the JSON export the page embeds.

For a permit (a Record of a Type whose lifecycle is `permit`, from Server
4.2.0), the report
also carries the permit's evidence, read off the same verified entries: the
action digest, who asked, who decided and when, each use of the approval, and
named checks under the names `GET /v1/records/<id>/permit-evidence` uses
(`chain_intact`, `decider_is_separate`, `action_digest_consistent`,
`redemptions_within_approval`, `redemption_numbers_complete`,
`no_redemption_after_end`). It is the `permit` object in the JSON report.

A permit's export is judged as a permit. A failed check reads `FAIL`
(`verdict: "failed"`, `valid: false`) and exits 1, on a chain whose every
signature verifies under your pin too: that is the export a holder of the
vault key can write, and the checks are what read it. A pin that is not met
exits 3 as on any export, with `permit.overall: "unproven"`.

The permit's status is reported when the export's end is held: give
`--expected-entry-count <n>` (the number of entries the Server reports for the
record). A signed checkpoint shows the chain was at least that long, not that
it ends there. A
chain cut from its end still verifies entry by entry, so without either the
report gives the status at the last entry it holds and says a later entry,
such as a revocation, is not ruled out; `permit.status` is `null` and
`permit.lastEntryStatus` carries that last status. An entry that ends a permit
is a denial, a revocation, an expiry or its last redemption. A status is read
from a chain that verifies: on one that does not, both fields are `null`.

An export is held to more when you give it more:

```bash
# Hold the record's chain to the Server's anchor bucket: a file, or a directory
# walked for .json files (aws s3 cp --recursive of s3://<bucket>/vault-anchors/ gives one)
agledger verify audit-export.json --trust-anchor sha256:<digest> --anchor-doc ./vault-anchors

# Give the time you read the export: an anchor signed after it is set aside as newer than your read
agledger verify audit-export.json --trust-anchor sha256:<digest> --anchor-doc ./vault-anchors --as-of 2026-12-04T09:30:00Z

# Hold a compliance record's body to the contentHash its COMPLIANCE_ATTESTATION entry signs
agledger api GET /v1/records/<record-id>/compliance-records/<compliance-record-id> > compliance-record.json
agledger verify audit-export.json --trust-anchor sha256:<digest> --compliance-record compliance-record.json
```

`--anchor-doc` (repeatable) compares the checkpoint each anchor document signs
with the record's chain, when its signature verifies under the export's keys
with its signed `iat` inside the key's window. A document above the last entry
fails `ANCHOR_CHAIN_CUT`, one whose tip is not the entry at its position
`ANCHOR_CHAIN_REWRITTEN`, and two at one position over different tips
`ANCHOR_FORK`, unless a verified acknowledgement of lost history the export
carries covers it (a `RESTORE_EPOCH` entry on the platform-ops chain, signed
after the anchor; its link in that chain is established only by a dump of the
chain, with `agledger-verify`). Every other document is listed as not comparable
with its reason; those of other chains are counted on one line (`--list-anchors`
lists each), and a directory that holds no `.json` file is exit 2. Anchors are
judged through `--as-of` less one second, else the export's own read time
(`anchorsJudgedThroughIat`), which nothing signs: an anchor above the last entry
held that is set aside on that time, or with no read time at all, holds the
verdict at `VERIFIED, NOT ANCHORED` (exit 3 under a pin) until `--as-of` is
given, and one signed before `--as-of` above the last entry fails
`ANCHOR_CHAIN_CUT`. `--as-of` takes precedence over the times the export states
about itself; a time earlier than a signed time the export holds is exit 2
naming the entry, and a time the export states that is earlier than one it holds
fails `EXPORT_READ_TIME_INVALID`. `--acknowledgements <file|dir>` (repeatable)
gives acknowledgements of lost history the export does not carry: another
record's export (its `checkpointEvidence.acknowledgedRewinds`), the pages of a
bulk walk under a platform key, or a JSON array of `acknowledgedRewinds` items;
each is verified from its own envelope. The bucket key is read from each path, and
the document must name it. `--compliance-record` (repeatable; a `GET` response,
an array of them, or the list response) binds each compliance record by its id
to the entry that names it: its attestation must hash (SHA-256 over RFC 8785) to
the signed `contentHash` (`CONTENT_HASH_MISMATCH`) and its fields must be the
signed ones (`CONTENT_FIELD_DRIFT`); one of this record that no entry names fails
`CONTENT_ROW_UNSIGNED`. The output's `Coverage:`, `Lost history:`, `Anchors:` and
`Attestations:` lines say what each showed, and `--json` carries
`checkpointCoverage`, `acknowledgedRewinds`, `anchors` and `attestations`. An
acknowledgement that does not verify fails `REWIND_ACKNOWLEDGEMENT_INVALID`, and
coverage fields that are not the ones the checkpoint and entries give fail
`CHECKPOINT_COVERAGE_MISMATCH`. The Server's own `integrity.contentBinding` is
printed beside each attestation as its unsigned answer, outside the verdict.

### Walks of the bulk and schema-chain exports

`agledger verify` also verifies a walk of `GET /v1/audit-vault/export` (the
bulk export) or `GET /v1/audit-vault/schema-chain/export`: the pages of one
query, the last with a `nextCursor` of null, each saved to its own file, JSON or
NDJSON (`?format=ndjson`). Give the page files, or the directory that holds
them and nothing else, in any order: verify-core puts the pages in walk order by
what they hold, not by their names (by the `exportMetadata.cursor` each page
states from Server 4.0.0, else by its first entry; a page with no entry, as a
held-back retry can be, sits after the page whose `nextCursor` it carries).
Several targets are read only as the pages of one walk: record exports are
verified one per run, and a run given several of them names each.

```bash
# Save each page of the walk to its own file: the first page, then each next
# one from the nextCursor of the page before, until a page's nextCursor is null
mkdir bulk-pages
agledger api GET /v1/audit-vault/export > bulk-pages/page-01.json
agledger api GET /v1/audit-vault/export -f cursor=<nextCursor> > bulk-pages/page-02.json

# Verify the directory that holds them
agledger verify bulk-pages --trust-anchor sha256:<digest>
```

A held-back page (`heldBack: true`) is part of the walk: save it, wait its
`retryAfterSeconds` (1 to 300), and request its `nextCursor` again. Its `heldBy`
names the database session holding it back. `agledger api --paginate` waits
that long itself, prints `heldBy` on stderr, and stops with `STREAM_HELD_BACK`
past 300 seconds or 20 waits in a row; it prints the entries without the pages'
key material, so save the pages themselves for `agledger verify`.

Each chain is verified as a record export of its entries would be, with the
keys every page carries merged; bytes that differ between pages under one id
fail `EXPORT_PAGE_CONFLICT`. A page states where it ends and, from Server 4.0.0,
the cursor it was requested with; a page missing between two pages given shows
where a cursor does not resume, or through a chain (one that starts above
position 1 on a walk with no `from` bound, or a gap inside one), or through
`--checkpoints` or `--anchor-doc` naming a chain the walk holds no entry of
(`CHECKPOINT_ROW_MISSING`, `ANCHOR_CHAIN_CUT`, inside the walk's query and under
a trusted key). A walk that does not end at a null `nextCursor`, or shows a page
missing (the `Walk:` line lists each reason), reads `VERIFIED, NOT ANCHORED` at
best whatever its chains read, with or without `--checkpoints`. A chain the
walk holds from position 1 to the end of the walk gets the full verdict. A chain it holds from a later position (a
`from` filter, or a walk begun past its first page), one in a walk that stops
before its end (a last page with a `nextCursor`, a held-back page, pages missing
or from another query), and every chain of a query with a `to` bound, or whose
filter the pages do not establish, is held in part: its entries and links are verified and it reads `VERIFIED, NOT ANCHORED`
at best, exit 3 under a `--trust-anchor`, and the output lists each such chain
with why. A schema-chain walk is also held to the org id its entries sign and to
the checkpoint key derived from it. The verdict is the worst chain's, with the
same headline words and exit codes as an export; a walk that holds no entries
reaches no verdict (`EMPTY_WALK`, exit 2). Each page states when the Server read
it (`exportMetadata.exportDate`), and a batched entry served on a page without
its inclusion proof is judged against that page's own read time: written within
300 seconds before it, the entry reads as waiting for its batch head; written
earlier, it fails `BATCH_UNATTESTED`. `--as-of <RFC 3339>` is when you read the
last page: it dates the pages that state no read time (a Server before 4.0.0
serves those) and takes precedence over the unsigned read time a page states for
anchors and listed checkpoints; with no read time, each such entry fails
`BATCH_UNATTESTED` and the output names the flag. The `Read time:` line says which source dated the walk. `--expected-entry-count`
holds a schema-chain walk, and `--keys`, `--require-key-id`,
`--require-supplied-keys`, `--agent-keys` and `--federation-key` apply as on an
export. `--json` carries verify-core's walk result (`walk`, `chains`, `findings`,
`readTime`, `anchors`, `query`, `chainSet`, `capped`, `serverStatement`) and `files`
in walk order. `capped` lists each reason a walk that would read `trusted` reads
`VERIFIED, NOT ANCHORED`, each with its sentence (`walk_not_read_to_end`,
`chain_set_undecided`, `read_time_not_given`), and `chainSet` says whether the set
of chains the walk holds was held to a listing or anchor documents.
`--compliance-record`, and `--expected-entry-count` on a bulk walk, are refused
(exit 2), as `--checkpoints` is on an export.

The `Query:` line says which filter the pages establish (from the walk's cursors,
or from the `bulkExport.queryHash` of a page an org admin read), and the
`Chain ends:` line what holds each chain's last position: the page content, or a
signed checkpoint. Save a page of `GET /v1/audit-vault/checkpoints` and pass it
with `--checkpoints` (repeatable; a page, or a JSON array of pages): each signed
checkpoint filed under a chain the walk holds is verified and held to the entry
at its position, so a different `payloadHash` fails `CHECKPOINT_HASH_MISMATCH`,
and one signed before the walk's read time above the last entry of a chain the
walk holds to its tip fails `CHECKPOINT_ROW_MISSING`. A chain held from position 1 to a
position a checkpoint signs is whole through it. `chains[].heldTo` in `--json`
gives each chain's held position and what holds it.

`--anchor-doc` on a walk compares each anchor document with the chain it signs,
judged through `--as-of` less one second, else the latest page read time less one
second (a schema-chain walk through its checkpoint block when it applies one). A
page's own read time is unsigned, so an anchor above the last entry the walk
holds of its chain that is set aside on it, or with no read time, holds the walk
at `VERIFIED, NOT ANCHORED` until `--as-of` is given. Where more than one
failure applies to a chain, the first failure named is an acknowledgement that
does not verify, then a fork, then a cut or a rewrite.
On a chain held in part, an anchor outside the run held reads
`chain_held_in_part`. A document of a chain the walk holds no entry of is held to
the walk's query as a listed checkpoint is: inside it, signed before the read and
verifying under a trusted key, it fails `ANCHOR_CHAIN_CUT`; outside it, it is not
compared. The acknowledgements of lost history come from the platform-ops chain
when the walk holds it whole (a walk under a platform key), from the
`exportMetadata.acknowledgedRewinds` each page of a Server 4.0.0 walk carries
(read automatically, served to every caller, so an org admin's walk of an
acknowledged rewind is accounted for), and from `--acknowledgements`.
The `Anchors:` lines name each document's chain and verdict.

```bash
agledger api GET /v1/audit-vault/checkpoints > checkpoints.json
agledger verify bulk-pages --trust-anchor sha256:<digest> --checkpoints checkpoints.json \
  --anchor-doc ./vault-anchors
```

The keys an export embeds, and the ones `GET /v1/verification-keys` serves,
come from the Server, so a key planted on the Server alone
would verify against them. `--trust-anchor` takes the SPKI digest of a vault
key you took out of band (the installer prints the first vault key's) and walks
the signed key statements the export carries from it:

- `PASS` means the chain verifies, every key is linked to your anchor, and at
  least one signature verified under an anchored key.
- `VERIFIED, NOT ANCHORED` means nothing failed, but it is not a trusted
  verdict. Either no `--trust-anchor` was given, so nothing links the keys to
  one you trust (`keyTrust.status` is `no_anchor`), or the anchor was walked
  but no signature verified under a key it anchors, as for an export of
  unsigned history (`no_anchored_signature`). It exits 0 with no
  `--trust-anchor` and 3 with one, and `--json` output carries
  `verdict: "unanchored"` for both. Treat it as unverified provenance, not as
  a clean pass.
- `NOT ANCHORED` exits 3: the `--trust-anchor` reaches none of the export's
  keys, so every signed entry reads `CHAIN_SIGNING_KEY_UNANCHORED`, but the
  export verifies without the pin. That is an export from another Server than
  the one pinned, or one re-signed wholesale under keys of its own; check the
  pin. `verdict` is `unanchored` and `valid` is false. This command makes no
  network call, so here 3 never means an auth failure.
- `NOT ANCHORED` also exits 3 for a pin held since before the Server moved to
  ML-DSA: the old Ed25519, ES256 or ES384 key does not reach the ML-DSA key it
  handed over to, so that key, what it signed and the retirement it signed for
  the old key fail from the old pin alone, and everything verifies with the
  handed-over key pinned as well. The output says so, names the key under
  `Handed to:`, and lists the findings as following from the old pin; `--json`
  carries `verdict: "unanchored"`, `valid: false` and
  `keyTrust.successorPins`. Confirm the Server's current pin with its operator
  before using it, since the key named comes from the export, and run again
  with it. Anything else wrong beside the old pin is still `FAIL`, exit 1.
- `FAIL` exits 1. An entry signed by a key the walk does not reach, beside
  entries the pin does anchor, is `CHAIN_SIGNING_KEY_UNANCHORED`; a key statement that does not hold is
  `KEY_STATEMENT_INVALID`, `KEY_CLOSURE_INVALID` or `CHAIN_KEY_WINDOW_DRIFT`.
  Those are listed under `keyTrust.findings`, and are `brokenAt` at position 0
  only when the chain itself is intact; when the chain also breaks, `brokenAt`
  is the chain failure.
- `COULD NOT VERIFY` exits 4: the export was read, this host refused to
  compute some of its signatures under an algorithm this verifier supports
  (`CHAIN_UNSUPPORTED_ALGORITHM`), such as an Ed25519 signature on a host whose
  OpenSSL FIPS provider is active, or an ML-DSA one on a Node.js build without
  ML-DSA, and the export would be valid if the checks this host refused had
  verified. The signatures this host refused were not verified, so this is not a verified result. Under a
  `--trust-anchor` this host computes, a key is trusted only through
  signatures this host computed: only refused signatures over data are
  assumed (`uncomputable.assumed` is `"data"`), and a succession with one
  refused half carries only the edge whose own half this host computed. So
  the Ed25519 history of a Server that moved to ES384 reads `COULD NOT
  VERIFY` under the ES384 pin, while an export re-signed under
  another key with a forged succession whose Ed25519 half this host cannot
  check reads `FAIL`, exit 1. With no such pin (none, or only one of an
  algorithm this host refused, such as the Ed25519 pin of a Server that moved
  to ES384) the key statements this host could not check are assumed too
  (`"data-and-key-statements"`): the output names the pin given and its
  algorithm, or that none was given, marks the other findings
  (`KEY_CLOSURE_INVALID`, `CHAIN_SIGNING_KEY_UNANCHORED`) as resting on key
  statements this host could not check, and names the two ways out: pin the
  Server's current key of an algorithm this host computes (confirm it with
  the Server's operator), or verify the same export on a host whose runtime
  computes the algorithm. Checks that need no computation read the same on
  every host: a signature of the wrong length is `CHAIN_SIGNATURE_INVALID`.
  The verdict is reserved for a refusal the
  verifier establishes on this host by its own known-answer test, which nothing
  in the export can change, so on a host that computes every algorithm the
  verifier supports no export reads `COULD NOT VERIFY`. A check under a key of
  a type the verifier cannot compute is asserted by the export alone, and
  reads `FAIL`, exit 1, with the detail saying to upgrade the verifier. A
  `FAIL` names as `Broken at` the first failure that is not a check this host
  could not compute, and sums those up on their own line.
  `--json` carries `verdict: "unverifiable"`, `valid: false`, every failure in
  `entries`, and `uncomputable` (the count and the algorithms, each with its
  cause). Anything else failing beside them is `FAIL`, exit 1. With a
  `--trust-anchor` on the ES384 key of a Server that moved from Ed25519, the
  Ed25519 history is undecided on such a host and the run reads `COULD NOT
  VERIFY` too. This command makes no network call, so here 4 never means
  forbidden.

`--distrusted-key sha256:<digest>[@<RFC 3339 instant>]` mirrors the operator's
`VAULT_DISTRUSTED_KEYS` and needs `--trust-anchor`: what such a key signed from
that instant counts for nothing, and a key statement it signed counts for
nothing at any instant, because the write times an export carries are not
signed. A dated `--distrusted-key` may name a key also given to
`--trust-anchor`, as the Server documentation's key-compromise guidance does: the pin then
vouches for what the key signed before the instant. An export accounts for
nothing a distrusted key signed; such entries fail here, and only a full dump
verified with `@agledger/verify` lists them as accounted for. An export from a Server 2.0 or later lists a key the Server's `VAULT_DISTRUSTED_KEYS` names with
`distrustedFrom`, the entry's instant, and where that instant is earlier than
the retirement the key's closures sign, lists the key retired at it. A run
not given the same entry still fails `CHAIN_KEY_WINDOW_DRIFT` on that window
(`KEY_CLOSURE_INVALID` where no closure retires the key), but the finding names
the entry, as `--distrusted-key sha256:<digest>@<distrustedFrom>`, and says so
when the entry you gave carries another instant; one at an earlier instant
draws no finding on the window and is a `Key note:`, though entries the key
signed after that instant still fail. The listing is the Server's unsigned word, so confirm the instant
with its operator before passing that entry. Findings and notes name the flags
in human and `--json` output alike. `--keys <file>` supplies
keys (a saved `GET /v1/verification-keys` response works as is, and its
statements are walked too), `--require-supplied-keys` refuses the export's
embedded keys, `--agent-keys <file>` re-verifies the agent signatures an
OIDC cert sealed on the chain (the file holds a JWK, a list of them or a
`{"keys":[...]}` JWK Set, and an entry may wrap its key as
`{"publicKeyJwk":{...}}` beside its `certId`, as `AGLEDGER_AGENT_KEYS_FILE`
records it), and `--federation-key <hubId>=<key>` re-verifies
the messages a federated peer signed and this Server sealed on its
`FEDERATION_*` entries (`payload.wire`), under the peer's federation key as its
operator gives it; a sealed message that does not hold fails
`CHAIN_FEDERATION_WIRE_INVALID`. After a peer changes its federation key,
`--federation-key-history <file>` (the JSON its
`GET /.well-known/agledger-federation-keys.json` serves) beside the
`--federation-key` for that hub trusts every key the history links to yours, so
the entries sealed before the change verify too. Federation key histories need a Server 2.2 or later on the peer. A message the peer signed more than 300 seconds after its key's retirement fails `CHAIN_FEDERATION_WIRE_INVALID`; `--allow-after-retirement` accepts it and counts it, for a peer that kept signing briefly after rotating. The entry counts an export states about itself are unsigned, so an export cut from the end with them deleted still passes; `--expected-entry-count <n>` holds it to a count you took out of band, and a different number of entries fails `CHAIN_POSITION_GAP`. `--trust-anchor`, `--distrusted-key` and
`--federation-key` are given once per key. A malformed value, a distrusted key named twice,
`--distrusted-key` without `--trust-anchor`, a pinned key distrusted with no
instant (the Server refuses to start with that pair), and a
file that does not exist are each a usage error (exit 2), refused before the
export is read. A `--keys` file whose shape or key window (RFC 3339) is wrong
is `INVALID_FIELD`, exit 2. A file that is valid JSON but neither a record's
audit export nor a page of an export walk, pages that are not one walk, and a
page piped to `-` (a walk is read from files) are `INVALID_EXPORT`, exit 2, with
a message naming what was given, as `agledger_verify` in the MCP server returns it. The flags,
these refusals and their messages, the headline words and the exit codes are
the same as `@agledger/verify`'s `agledger-verify` and the Python
`agledger-verify`'s, and `--json` output carries their `verdict` (`trusted`,
`unanchored`, `unverifiable` or `failed`).

### The org-read log

Every read an org admin makes of another party's record is a leaf of a
per-org RFC 9162 Merkle tree, and the Server signs a tree head over it on a
schedule. `agledger verify` takes what the read-log API serves, detected by
what each file holds:

```bash
agledger api GET /v1/verification-keys > keys.json
agledger api GET /v1/audit/org-reads/checkpoints > checkpoints.json
agledger api GET /v1/audit/org-reads -F limit=200 > org-reads.json

# One tree head: an item of the checkpoint listing, or the cosign response
jq '.data[0]' checkpoints.json > checkpoint.json
agledger verify checkpoint.json --keys keys.json --trust-anchor sha256:<64 hex>

# A read is in it: the proof for one leaf, walked from that leaf's row
agledger api GET "/v1/audit/org-reads/checkpoints/$(jq -r .id checkpoint.json)/proof" -F leaf=0 > proof.json
agledger verify checkpoint.json --proof proof.json --leaf org-reads.json --keys keys.json --trust-anchor sha256:<64 hex>

# Both listings, walked together: every signed root the leaves reach is recomputed
agledger verify org-reads.json checkpoints.json --keys keys.json --trust-anchor sha256:<64 hex>
```

- A **tree head**'s signed claim is held to the tree size, root, org, log,
  key id and `checkpointAt` served beside it, and its signature to the key
  `--keys` gives (required: a tree head carries no key), walked from
  `--trust-anchor` and placed in the key's window at `checkpointAt`.
- **`--proof`** is held to that tree head (index, tree size, root) and its
  audit path walked from the leaf to the signed root
  (`TENANT_READ_PROOF_INVALID`). **`--leaf`** takes a row of
  `GET /v1/audit/org-reads`, or a page holding the row at the proof's index:
  the listing serves no envelope, so the row's leaf hash is placed in the tree
  and its other columns are bound to nothing signed (`leaf.fieldsBound:
  false`). A dump's `org_admin_reads` row saved as JSON carries its envelope:
  its leaf hash is recomputed from those bytes and its columns are held to its
  signed claim.
- A **walk** of both listings recomputes the root of every tree head the
  leaves reach from index 0 (`TENANT_CHECKPOINT_ROOT_MISMATCH`). `heldTo`
  names the largest tree head that holds the leaves, and the leaves after it
  that only the listing holds.
- **`--cosign-key <witnessKeyId>=<base64 SPKI>`** verifies a witness
  co-signature over the tree head's envelope bytes (the decoded
  `coseSign1Base64`), read as hex or base64;
  `--require-cosignature` fails a tree head without one
  (`TENANT_CHECKPOINT_COSIGNATURE_INVALID`).

The verdicts and exit codes are the ones an export gets. `--json` carries a
`kind` of `org-read-checkpoint`, `org-read-proof` or `org-read-log`.

## Agent-native DX

- `--json` on every command (auto when stdout is piped)
- `--quiet` suppresses output (exit code only)
- `--dry-run` on `agledger api` shows the request without sending
- `--verbose` on every command reports which credential was used, and each OIDC cert exchange, as JSON lines on stderr; it never prints a key, token or cert. A POST also reports the `Idempotency-Key` it goes out under (`{"event":"request",...}`)
- `--paginate` on GET follows cursor pagination and streams NDJSON
- Every POST carries a generated `Idempotency-Key`, so one invocation is replay-safe on its own. Retrying a call that may already have reached the Server? Pass `--idempotency-key` with the first attempt's key and the Server replays the original result instead of recording the work twice. When a POST times out (exit 10, `TIMEOUT`) or its connection drops after the request went out (exit 9, `NETWORK_ERROR`), the error carries the key it sent as `idempotencyKey` and the suggestion is the rerun: `agledger api POST ... --idempotency-key <key>`. A plain rerun mints a new key and can record the work twice. A GET has no key, and neither does a connection that was refused or never resolved, since nothing was sent
- Structured errors on stderr: the CLI's own are `{error: true, code, message, suggestion, ...}`; an API error passes through verbatim as the Server's RFC 9457 body, whose human-readable text is `detail`
- Semantic exit codes: 0 (OK), 1 (general), 2 (usage), 3 (auth), 4 (forbidden), 5 (not found), 6 (conflict), 7 (rate limit), 8 (server: a 5xx, or a 408 when the request body did not finish arriving), 9 (network), 10 (timeout). **1 is the catch-all**: an API error whose status maps to nothing more specific (a 400, for example) exits 1, as does a chain that fails `agledger verify`. `agledger verify` makes no network call and uses 3 for a `--trust-anchor` that was not met and 4 for an export whose signatures this host could not compute (see above). Read the `code` field on stderr to tell them apart, and treat any non-zero as failure rather than keying on 1 alone.
- `NO_COLOR` supported per [no-color.org](https://no-color.org)

## Discovery

```bash
agledger list-commands --json          # The CLI-local commands
agledger help-json api --json          # Schema for `api` (args + flags)
agledger discover                       # Health + identity + quickstart; exit 9 when no connection is made (refused, unresolved, or a connect that never completes), 10 when a connection is accepted and no answer comes
agledger api GET /openapi.json          # Full API route catalog
```

## CLI-local commands (everything else is `agledger api`)

| Command | Purpose |
|---|---|
| `api` | Call any API endpoint |
| `discover` | Health + identity + scopes + quickstart; prints the report and exits 9 when no connection to the Server is made, including a connect that never completes, and 10 when a connection is accepted and `/health` does not answer |
| `login` | Verify an API key (or, with `--oidc`, an OIDC token source) and store it in `~/.agledger/config.json` (0600) |
| `logout` | Remove the active profile, the one named by `--profile`, or all of them with `--all`; exits 2 `MISSING_INPUT` when there is no such profile to remove. Removing the active profile leaves none active (`activeProfile: null` in the output): pick another with `config use` |
| `auth` | Check current login state and show the identity, including the OIDC cert (exit 0 when nothing is configured) |
| `config` | `list` / `get` / `use <profile>` / `path` |
| `verify` | Offline verification of a record's audit export, or of a walk of the bulk or schema-chain export (COSE_Sign1, RFC 9052; ML-DSA, ES384, ES256 or Ed25519; no network). `--trust-anchor sha256:<digest>` anchors the keys to one you pinned; see [Verifying an export offline](#verifying-an-export-offline) |
| `docs` | Fetch the API's agent-oriented narrative (`llms.txt` / `--full`) |
| `list-commands` | Inventory (this list) |
| `help-json` | Per-command schema |

## Authentication

```bash
# Verifies the key against the API, then stores it under ~/.agledger/config.json (0600)
agledger login --api-url https://your-agledger-instance --api-key agl_agt_... --profile prod

# Switch the active profile; subsequent commands use its key automatically
agledger config use prod

# Run a one-off against a specific stored profile
agledger api GET /v1/records --profile prod

# Or pass credentials per-invocation via env or flags (no stored profile needed)
AGLEDGER_API_KEY=... AGLEDGER_API_URL=... agledger api GET /v1/records
```

### OIDC: no stored secret

An agent can authenticate with a token from your own identity provider instead
of an API key. The CLI runs a token source you name, exchanges the token at
`POST /v1/auth/oidc/cert` for a short-lived cert the Server signs, and sends
that cert as the bearer. Your operator first registers the IdP as a trusted
issuer on the Server.

**The token decides which agent the cert binds to**, never the CLI. An
administrator binds an agent to the token's identity in one of two ways:
`PATCH /v1/agents/{id}` with `oidcIss` and `oidcSub` (the token's issuer and
subject), or a `claimMapping` of `agent_id` on the trusted issuer, which reads
the agent id from a claim in the token. An issuer that auto-provisions agents
creates one for an unbound subject instead. A token that binds no agent is
refused, and the Server's `recoveryHint` says which binding is missing. A
token bound to a federation shadow agent (one listed at `GET /v1/peer-agents`)
is refused with 403 `SHADOW_AGENT_CERT_FORBIDDEN`: that agent authenticates on
its own Server.

| Variable | What it holds |
|---|---|
| `AGLEDGER_OIDC_TOKEN_CMD` | A shell command whose stdout is an OIDC JWT, run on every exchange: `gcloud auth print-identity-token`, `az account get-access-token`, `vault`, `kubectl create token`, or your own script |
| `AGLEDGER_OIDC_TOKEN_FILE` | A file holding an OIDC JWT, read on every exchange, such as a projected service-account token that Kubernetes rotates on disk. The Server exchanges each token once, so one file token yields one cert, which later commands reuse from the cert cache until its refresh point; past that, the file must have rotated, so for long runs prefer a command that mints a new token |
| `AGLEDGER_AGENT_KEYS_FILE` | Optional. A JWK Set file each cert exchange adds its public key to before the cert is used (`--agent-keys-file` on `login --oidc` stores it in the profile). Each exchange binds a key pair of its own, which every command reusing that cert signs under, so this file is how the agent signatures it seals are re-verified offline: `agledger verify export.json --agent-keys <file>`. Commands running at once can share one file: each takes `<file>.lock` while it adds its key. It holds public keys only |
| `AGLEDGER_OIDC_CERT_CACHE` | Optional. `0`, `false` or `off` keeps the cert and its key in memory, so each command makes its own exchange and nothing is written to disk. By default they are cached between commands (below) |
| `AGLEDGER_OIDC_AGENT_ID` | Optional. An assertion of the agent id the token binds to, sent on the exchange. It never chooses the agent: when it names a different one, or the token binds none, the Server refuses the exchange with 403 `CERT_AGENT_BINDING_MISMATCH` rather than issue a cert for an agent you did not expect. Leave it unset unless you want that check |

```bash
unset AGLEDGER_API_KEY   # an API key outranks a token source
export AGLEDGER_API_URL=https://your-agledger-instance
export AGLEDGER_OIDC_TOKEN_CMD='gcloud auth print-identity-token --audiences=agledger'

# Shows the account and the cert the Server issued: agent, issuer, subject, scopes, expiry
agledger auth

# The first call exchanges a fresh token for a cert; later calls reuse it until its refresh point
agledger api POST /v1/records -F type=notarize-generic-v1 -F criteria.summary='nightly reconciliation'

# Or store the token source (never a token) in a profile
agledger login --oidc --oidc-token-cmd 'gcloud auth print-identity-token --audiences=agledger' --profile work
```

What the CLI does with it:

- **A fresh token per exchange.** The Server accepts each token id once, so the source is called again for every exchange and a token is never reused or cached.
- **A key per cert.** Each exchange generates an ECDSA P-384 key pair and proves possession of it. The public key goes to `AGLEDGER_AGENT_KEYS_FILE` when you set one, and `login --oidc` and `auth` print it as `publicKeyJwk`; `login --oidc` stores only the command or the file path. A token command is verified at login with one exchange; a token file is only checked to hold a JWT, because exchanging it would spend the token the next command needs until the file rotates.
- **The cert is cached between commands.** The cert and the private key it binds are kept in `~/.agledger/oidc-certs/` (directory 0700, each file 0600), one file per Server, token source, agent id and keys file, and reused by later commands until half the cert's lifetime has passed (600 seconds is the Server's default lifetime), as the AWS CLI, gcloud and kubectl cache short-lived credentials. A cache file that others can read or write, or that another user owns, is ignored, and so is one an earlier release wrote with an Ed25519 key: the next command exchanges again and replaces it. `logout` deletes the cache; `AGLEDGER_OIDC_CERT_CACHE=0` turns it off.
- **Signed writes.** Every request with a body carries `X-Agent-Signature` over the SHA-256 of the exact bytes sent, so the chain entry records the agent's own signature in `on_behalf_of.agent_signature`, not only the Server's.
- **The exchange budget.** The Server budgets exchanges per source address (by default 30 a minute; the operator sets `RATE_LIMIT_POST_OIDC_CERT`, and `RATE_LIMIT_EXEMPT_IPS` lifts it), shared by every OIDC caller behind that address. The cert cache keeps a run of commands to one exchange per cert; with the cache off, each command makes its own and a burst from one host can meet 429.
- **Refresh.** The cert is re-exchanged once half its lifetime has passed, and once more if the Server answers 401 to it (a cached cert the Server refuses is deleted), before the error is reported.
- **Failures name the source.** A token command that exits non-zero fails with `OIDC_TOKEN_SOURCE_FAILED` (exit 3), naming the variable and carrying the command's stderr. A refused exchange fails with `OIDC_EXCHANGE_FAILED` and forwards the Server's error, including its `recoveryHint`.
- **`--verbose`** prints which credential a command used, each exchange (cert id, agent, subject, expiry) and each reuse of a cached cert as JSON lines on stderr. It never prints a key, token or cert.

### Working on behalf of someone

When the work is done for a person or another party rather than for the agent itself, give the CLI the RFC 8693 delegation token your IdP's token exchange issued (it must carry an `act` claim naming the agent). The CLI sends it as `AGLedger-On-Behalf-Of`, beside its own credential, on each write the Server seals a delegation on (record create, bulk create and PATCH, transition, cancel, revision, accept, reject, decline, performer response, a permit's approve, deny, revoke and redeem, references, completions, verdict, the dispute writes, compliance records, AI impact assessments and A2A), and the Server seals the delegation into the signed chain entry: `bound` when the CLI authenticates through an OIDC cert whose subject is the token's `act`, `unbound` on an API key.

| Variable | What it holds |
|---|---|
| `AGLEDGER_ON_BEHALF_OF_CMD` | A shell command whose stdout is the delegation token |
| `AGLEDGER_ON_BEHALF_OF_FILE` | A file holding the delegation token |

The command wins over the file. The Server never deduplicates a delegation token, so one is reused until shortly before its `exp` and then read again; one with no `exp` is read again for every request, and one already expired is refused before it is sent. If the Server refuses the delegation token, the source is read once more and the request retried. It never appears in output, errors or `--verbose`, which names only the variable in use.

```bash
export AGLEDGER_ON_BEHALF_OF_CMD='your-idp-token-exchange --subject alice@example.com --actor my-agent'
agledger api POST /v1/records -F type=notarize-generic-v1 -F criteria.summary='expense report for alice'
```

**Credential precedence** (highest first), applied per command:

- **Credential:** `--api-key` flag → `AGLEDGER_API_KEY` env → `AGLEDGER_OIDC_TOKEN_CMD` → `AGLEDGER_OIDC_TOKEN_FILE` → stored profile (`--profile <name>`, else the active profile), whose API key or OIDC token source is used. `AGLEDGER_OIDC_AGENT_ID` overrides a profile's stored agent id (an assertion, as above).
- **Timeout:** `AGLEDGER_TIMEOUT`, in seconds (default 30), is how long each API response is awaited. It must be a positive number up to 2147483, or the call exits 2 `CONFIG_ERROR` naming the variable. A POST that times out may still have been applied: see the `idempotencyKey` its `TIMEOUT` error carries, above.
- **API URL:** `--api-url` flag → `AGLEDGER_API_URL` env → stored profile URL. There is no default: AGLedger is self-hosted, so a call with no URL from any of those three sources exits 2 with `CONFIG_ERROR` rather than guessing a host. A URL that is not an absolute `http` or `https` URL (`not-a-url`, or `localhost:3000` with no scheme) also exits 2 with `CONFIG_ERROR`, naming where it came from. The URL is checked before the credential, so a call with neither exits 2 `CONFIG_ERROR`, not 3 `AUTH_REQUIRED`. The one check that comes earlier is a `--profile` naming no stored profile, which exits 3 `AUTH_REQUIRED` and says the profile was not found, on every command but `login`, whose `--profile` names the profile it writes.

So once you `agledger login`, plain `agledger api ...` calls authenticate from the stored profile with no flags or env. `--dry-run` echoes the resolved auth (URL, source, masked key, or the name of the OIDC token source, which it does not run) so you can confirm which credentials a call would use without sending it; when no URL is configured it reports `apiUrl: null` and names the error the real call would raise.

Agent keys (`agl_agt_*`) and admin keys (`agl_adm_*`) are both accepted; the API routes them appropriately.

## Requirements

- Node.js >= 24.6.0, the first release that computes ML-DSA, the Server's default signing algorithm. On an older Node.js `agledger verify` reaches no verdict (`RUNTIME_BELOW_FLOOR`, exit 2, nothing checked)
- A running [AGLedger API](https://www.agledger.ai) instance

## License

Proprietary. Copyright (c) 2026 AGLedger LLC. All rights reserved. See [LICENSE](LICENSE).

AGLedger is a trademark of AGLedger LLC. All other trademarks are the property of their respective owners. Patent pending.
