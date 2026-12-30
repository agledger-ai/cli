# Changelog

All notable changes to the AGLedger CLI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [4.1.0] - 2026-12-24

Built for AGLedger Server 4.2.0. Permits need a 4.2.0 Server; everything else works with the same Servers as 4.0.1.

### Added

- `agledger verify` on a permit's audit export reports the permit's evidence beside the chain result: the action digest, who asked, who decided and when, each use of the approval, and the named checks `GET /v1/records/{id}/permit-evidence` runs, computed offline from the signed entries. `--json` carries it as `permit`. A failed check reads `FAIL` (`verdict: "failed"`, `valid: false`, exit 1), on a chain whose signatures verify under the pin too. A pin that is not met exits 3 with `permit.overall: "unproven"`. `permit.status` is given when the export meets the `--expected-entry-count` you give, or an entry ended the permit (a denial, a revocation, an expiry or its last redemption); `permit.lastEntryStatus` is what the last entry held sets. Both are read from a chain that verifies and are `null` on one that does not.

### Fixed

- A configured delegation (`AGLedger-On-Behalf-Of`) is sent on a permit's `approve`, `deny`, `revoke` and `redeem` routes, which the Server seals it on. The CLI left the header off those four, so the entry recorded the agent alone.
- An agent id given in uppercase (`AGLEDGER_OIDC_AGENT_ID`) is sent in lowercase on the cert exchange. A Server that takes a UUID in a JSON body in lowercase only refused the exchange with 400.
- An OIDC cert is refreshed on time against a Server that starts the cert's validity before its mint. The CLI measured the cert's lifetime from `cert.issuedAt`, which such a Server sets 30 seconds before the mint, so it could hold a cert up to 30 seconds past its end and pay a 401 and a second exchange. The lifetime is now measured from the `iat` the cert signs.

- `agledger logout` and `agledger logout --all` delete the cached OIDC cert and its private key when no profile is stored, the state a sign-in through `AGLEDGER_OIDC_TOKEN_CMD` alone leaves. They exited 2 with "No profiles are stored" and left `~/.agledger/oidc-certs` in place.

### Changed

- The entry-count line under a signed checkpoint reads the checkpoint as a floor: `at least N, held by the signed checkpoint at position N`, with the entries here newer than it, and says entries written after the last one are not ruled out. When the export's checkpoint failed, the line says so in place of `no signed checkpoint here holds the count`.
- npm keywords. The README says that `agledger verify` reads the HTML export as well as the JSON one. SKILL.md names the scope `GET /v1/records/{id}/permit-evidence` takes (`audit:read`).

## [4.0.1] - 2026-12-16

### Fixed

- A 408 from the Server (`REQUEST_BODY_TIMEOUT`, the request body did not finish arriving and nothing ran) exits 8, as the 503 a Server up to 4.0.0 answered for the same stall did. It exited 1.

## [4.0.0] - 2026-12-05

Built for AGLedger Server 4.0.0. API-key use works against a Server 2.0 or later; OIDC cert exchange needs a Server 4.0.0 or later (against an older Server, keep the previous major release for cert exchange).

### Added

- **`agledger verify --as-of <instant>` on a record export, and `--acknowledgements <file|dir>`, `--list-anchors`.** `--as-of` is the time you read the artifact and takes precedence over the read times it states about itself, which nothing signs: an anchor or listed checkpoint above the last entry held is set aside as signed after the read only on a time you gave, and otherwise the verdict reads `VERIFIED, NOT ANCHORED` (exit 3 under a pin) with the reason listed under `Not anchored because:`. A time earlier than a signed time the artifact holds is exit 2 naming the entry, and a read time the artifact states earlier than a signed time it holds fails `EXPORT_READ_TIME_INVALID`. `--acknowledgements` (repeatable; a record export, the pages of a bulk walk under a platform key, or `acknowledgedRewinds` items) gives acknowledgements of lost history the artifact does not carry, each verified from its own envelope; `--list-anchors` lists the documents of other chains one by one, which the report otherwise counts on one line.
- **A walk is no longer called complete on its pages' word.** The report says whether the walk ends at a null `nextCursor` and nothing shows a page missing (the `Walk:` lines list each reason, including a page whose `exportMetadata.cursor` does not follow the one before), and a walk that does not reads `VERIFIED, NOT ANCHORED` at best, with or without `--checkpoints`. A signed checkpoint or anchor document of a chain the walk holds no entry of, inside the walk's query and verifying under a trusted key, fails `CHECKPOINT_ROW_MISSING` or `ANCHOR_CHAIN_CUT`; one outside the query is not compared. The `Chain set:` line and `chainSet` in `--json` say what the set of chains was held to.
- **An org admin's walk of an acknowledged rewind accounts for it.** Each page of a Server 4.0.0 walk carries the acknowledgements naming its chains (`exportMetadata.acknowledgedRewinds`), and the walk reads them.
- A payload key on a schema-chain row that the Server neither signed nor wrote unsigned fails `CHAIN_PAYLOAD_BINDING_MISMATCH`; the unsigned ones are listed as `payload.<key>`.
- `agledger api GET <path> --paginate` prints on stderr how long it waits on a held-back page and the database session holding it (`heldBy`), repeats it in `STREAM_HELD_BACK`, and honours a `retryAfterSeconds` up to 300. A 409 with `retryable: false` from the read-log proof route is final: one request, the Server's body as the error.
- **`agledger verify` verifies a walk of the bulk or schema-chain export.** Give the page files of a walk of `GET /v1/audit-vault/export` or `GET /v1/audit-vault/schema-chain/export`, JSON or NDJSON, or the directory that holds them: the pages are put in walk order by what they hold (a page with no entry, as a held-back retry can be, where its `nextCursor` resumes), and every chain is verified through verify-core's `verifyBulkExport` and `verifySchemaChainExport`, each as a record export of its entries would be. A chain held only in part (from a later position, in a walk that stops early, or under a `to` bound) reads `VERIFIED, NOT ANCHORED` at best, exit 3 under a `--trust-anchor`, and the output lists each with why. Bytes that differ between pages under one id fail `EXPORT_PAGE_CONFLICT`. `--as-of <RFC 3339>` dates the pages that state no read time; a page that states one (`exportMetadata.exportDate`) is read at its own, so a batched entry served without its proof is judged against its own page's read time, `--expected-entry-count` holds a schema-chain walk, and the key-policy flags apply as on an export. A walk that holds no entries reaches no verdict (`EMPTY_WALK`, exit 2). The output names the walk's completeness, every chain's extent and verdict, the findings on the pages and the Server's own statements beside the verdict; `--json` carries verify-core's walk result and `files` in walk order. The same headline words, sections and exit codes as `agledger-verify`. `FILE` is now `FILE...`, and `help-json verify` marks it `multiple`.
- **`agledger verify` verifies the org-read log.** A signed tree head of `GET /v1/audit/org-reads/checkpoints` (or the cosign response) is held to its signed claim and its signature to an anchored key in its window, with `--keys` (a saved `GET /v1/verification-keys`) and `--trust-anchor`. `--proof <file>` verifies an inclusion proof against it, walked from the leaf `--leaf <file>` names: a row of `GET /v1/audit/org-reads` (its leaf hash placed in the tree, its other columns bound to nothing signed), a page holding it, or a dump's `org_admin_reads` row (leaf hash recomputed from its envelope, columns held to its signed claim). Pages of both listings given together are walked, and every signed root the leaves reach is recomputed. `--cosign-key <witnessKeyId>=<key>` verifies a witness co-signature and `--require-cosignature` demands one. Same verdicts and exit codes as an export, in the words `agledger-verify` uses; `--json` carries `kind`.
- **`agledger verify --checkpoints <file>` and `--anchor-doc` on export walks.** `--checkpoints` (repeatable; a page of `GET /v1/audit-vault/checkpoints` or a JSON array of pages, walks only) holds each chain the walk holds to the signed checkpoints listed for it: each is verified and held to the entry at its position (`CHECKPOINT_HASH_MISMATCH`, `CHECKPOINT_ROW_MISSING`), and a `Chain ends:` line, with `chains[].heldTo` in `--json`, says whether the page content or a signed checkpoint holds each chain's last position. `--anchor-doc` on a walk compares each document with the chain it signs, judged through the latest page read time (a schema-chain walk through its checkpoint block when it applies one; `--as-of` for pages that state no read time); where more than one failure applies to a chain, an acknowledgement that does not verify is named first, then a fork, then a cut or a rewrite; an anchor outside the run of a chain held in part reads `chain_held_in_part`, and the `Anchors:` lines name each document's chain. A bulk walk's `Query:` line (`query` in `--json`) says which filter the pages establish, from their cursors or a page's `bulkExport.queryHash`; when none is established every chain is held in part. `--checkpoints` on an audit export is refused (exit 2).
- **`agledger verify --anchor-doc <file|dir>`** holds a record's audit export to the Server's anchor bucket: each anchor document, a file or a directory walked for `.json` files with the bucket key read from its path, is compared with the chain when its checkpoint verifies under the export's keys with its signed `iat` inside the key's window. An unaccounted cut, rewrite or fork fails `ANCHOR_CHAIN_CUT`, `ANCHOR_CHAIN_REWRITTEN` or `ANCHOR_FORK` (exit 1); a verified acknowledgement of lost history the export carries accounts for what it covers; every other document is listed as not comparable with its reason. The output's `Anchors:` and `Lost history:` lines, and `anchors` and `acknowledgedRewinds` in `--json`, say what each showed.
- **`agledger verify --compliance-record <file>`** holds the body of each compliance record given (the `GET /v1/records/{id}/compliance-records/{complianceRecordId}` response, an array of them, or the list response) to the `COMPLIANCE_ATTESTATION` entry that names it: `CONTENT_HASH_MISMATCH`, `CONTENT_FIELD_DRIFT` and `CONTENT_ROW_UNSIGNED`. The Server's `integrity.contentBinding` is printed beside each entry as its unsigned answer.
- An export's checkpoint coverage fields and its acknowledgements of lost history are verified (`CHECKPOINT_COVERAGE_MISMATCH`, `REWIND_ACKNOWLEDGEMENT_INVALID`) and printed on `Coverage:` and `Lost history:` lines.
- `agledger verify` verifies an export from a Server that signs entries in batches: an entry with the batch marker is checked through its inclusion proof and the signed batch head. The text output says how many entries were signed that way, and names any written just before the export that no head covers yet. Those are not counted as verified, and `signatureCoverage` in the JSON output gains `batched` and `pending`.
- `agledger verify --federation-key` takes an ML-DSA-87 or ES384 federation key, the keys a Server from 4.0.0 holds. An Ed25519 key is still taken, for messages an earlier Server sealed.
- ML-DSA and ES384 vault keys verify, and `SKILL.md` lists them among the envelope signatures `agledger verify` checks.
- `agledger verify` holds the entries an Ed25519, ES256 or ES384 key signed to the history seal an ML-DSA key signed at that key's retirement, when the `--trust-anchor` reaches an ML-DSA key. The text output counts the sealed entries and names each key no seal covers with what seals it; an export with such a key reads VERIFIED, NOT ANCHORED and exits 3, never PASS. The JSON output carries `historySeal` and `optionalChecks.history_seal`.
- `agledger verify --agent-keys` takes ML-DSA-87, ML-DSA-65 and P-384 cert keys (`{"kty":"AKP","alg","pub"}` and `{"kty":"EC","crv":"P-384","x","y"}`), the keys a Server from 4.0.0 binds to a cert. Ed25519 cert keys verify as before.
- The export conformance corpus is regenerated from Server 4.0.0, with its `SPEC.md`, and every vector runs through the built `agledger verify` command by that spec: a vector is skipped only when this host cannot compute an algorithm it names, a pinned vector is given each of its `--trust-anchor` pins, a failing vector's first failure carries its code at its position, and a pass reads the verdict the vector names, or `trusted` when it is pinned. The `bulk`, `schema-chain`, `anchor` and `attestation` kinds run the same way: each walk through `agledger verify` with its page files and no `--as-of`, with the chains it holds, whether it is complete and the chain a failure is on asserted, and each `anchor/fork` bucket directory given as its own `--anchor-doc`. A manifest or a kind no runner here reads fails the suite.
- `agledger verify` holds an `/audit-export` to the checkpoint it embeds and verifies the Receipts of a `?receipts=true` export. A cut below the checkpoint fails `CHECKPOINT_ROW_MISSING` whatever the export's stated counts say; a Receipt that does not prove its entry fails `RECEIPT_INVALID`. The report prints a `Checkpoint:` and a `Receipts:` line, and `--json` carries `checkpointEvidence` and `receipts`.
- `agledger api GET <path> --paginate` waits out a held-back page of the bulk audit export (`heldBack: true`) for its `retryAfterSeconds` and resends the same cursor, instead of reading the empty page that follows as the end of the stream. Past 300 seconds, or 20 waits in a row, it stops with `STREAM_HELD_BACK` (exit 1) and the cursor to resume from.
- A delegation token (`AGLEDGER_ON_BEHALF_OF_CMD` / `_FILE`) is sent on the writes the Server seals a delegation on, PATCH of a record included, and no longer on other POSTs, which the Server now refuses with 400 when they carry it.
- OIDC certs are reused across commands. The Server budgets cert exchanges per source address, and every command used to make its own, so a burst of commands from one host met 429. The cert and the private key it binds are now kept in `~/.agledger/oidc-certs/` (directory 0700, files 0600) and reused until half the cert's lifetime has passed; a cached cert the Server refuses with 401 is deleted and exchanged again. `logout` deletes the cache, `login --oidc` always exchanges, and `AGLEDGER_OIDC_CERT_CACHE=0` keeps the old memory-only behaviour.
- A 429 on the OIDC cert exchange explains that the Server budgets exchanges per source address and how to get past it (the cert cache, an agent API key, or the operator's `RATE_LIMIT_POST_OIDC_CERT` and `RATE_LIMIT_EXEMPT_IPS`).
- `agledger verify <file>` reads the HTML audit export (`?format=html`): it verifies the JSON export the page embeds. A page with no embedded export, or with more than one, is refused with `INVALID_JSON_INPUT` (exit 2).

### Changed

- **A walk's pages are put in walk order by verify-core**, in any order given, by the cursor each page states it was requested with, else by what it holds; `files` in `--json` is in that order. The command keeps no ordering of its own.
- **The entry-count line no longer cites an unsigned count as held.** A record export with no signed checkpoint says the count it states is unsigned and that a chain cut from the end would pass; only a verified checkpoint is named as holding the count.
- **A directory given to `--anchor-doc` that holds no `.json` file is exit 2**, where it read as none given. Several targets that are not the pages of one walk name every file they refuse and every one that is missing, with a line saying each record export is verified on its own. The text report of a record export names the compliance records that belong to another record.
- **Node.js 24.6.0 is the floor** (`engines.node` is `>=24.6.0`, was `>=24.0.0`): the Server's default signing algorithm is ML-DSA, which Node.js computes from 24.6.0. On an older Node.js `agledger verify` reaches no verdict: it names the running version, says 24.6.0 or later is needed and that nothing was checked, and exits 2 with `RUNTIME_BELOW_FLOOR`.
- **`agledger verify --help` lists its exit codes**, and `agledger help-json verify` carries them as `exitCodes`: 0 verified, 1 failed (the only code that is evidence of tampering), 2 no verdict, 3 not anchored, 4 could not verify.
- **`agledger verify` reads `COULD NOT VERIFY`, exit 4, where the export would be valid had the checks this host refused verified.** On a host whose OpenSSL FIPS provider is active an Ed25519 export used to read `FAIL`, exit 1, under any pin, over findings that each said they were not tamper evidence. When this host refused signature checks under an algorithm the verifier supports and the export would be valid if those checks had verified, the output now says how many signature checks could not be computed and under which algorithms, that the signatures this host refused were not verified so this is not a verified result, and what to do, and marks the findings that follow from those checks; `--json` carries `verdict: "unverifiable"`, `valid: false` and `uncomputable`, whose `assumed` says what was taken as verified. Under a `--trust-anchor` this host computes, a key is trusted only through signatures this host computed (a succession with one refused half carries only the edge whose own half this host computed, so the Ed25519 history of a Server that moved to ES384 reads `COULD NOT VERIFY` under the ES384 pin), so a forged succession whose Ed25519 half this host cannot check admits nothing and the forgery reads `FAIL`, exit 1; with no such pin the output names the pin given (or that none was) and the two ways out, pinning the Server's current key of an algorithm this host computes or verifying on a host that computes the algorithm, and says nothing about what was found. A signature of the wrong length is `CHAIN_SIGNATURE_INVALID` on every host. Anything else failing is still `FAIL`, exit 1, and so is a check under a key of a type the verifier cannot compute: the verdict is reserved for a refusal the verifier establishes on this host by its own known-answer test, which nothing in the export can change. A `FAIL` names as `Broken at` the first failure that is not a check this host could not compute, and sums those up on their own line. The same verdict and exit code as `agledger-verify`.
- **A pin held since before the Server moved to ML-DSA reads `NOT ANCHORED`, exit `3`, where it read `FAIL`.** A `--trust-anchor` on an Ed25519, ES256 or ES384 key does not reach the ML-DSA key it handed over to, so that key, what it signed and the retirement it signed for the old key fail from the old pin alone. When everything verifies with the handed-over key pinned as well, the output says so (verify-core's `pinPredatesDetail`), names the key under `Handed to:`, lists the findings as following from the old pin, and exits `3`; `--json` carries `verdict: "unanchored"` and `keyTrust.successorPins`. Anything else wrong beside the old pin still fails, exit `1`. A key note that names a key to pin now adds that the key comes from the export and is confirmed with the operator first.
- **A file that is neither a record's audit export nor a page of an export walk is `INVALID_EXPORT`**, exit 2, where it was `INVALID_JSON_INPUT`, the code `agledger_verify` in the MCP server returns. A page piped to `-` is refused by name with verify-core's sentence: a walk is read from files.
- The README says which forms `--agent-keys` reads: a JWK, a list of them or a JWK Set, with an entry wrapped as `{"publicKeyJwk":{...}}` read by its key.
- **A key-history statement that does not verify takes no part.** `--federation-key-history` used to refuse a history holding any statement that does not verify. It now leaves that statement out, with the keys it alone links, and refuses the history only when it admits none of the keys given by `--federation-key` for that hub.
- The OIDC cert key is now ECDSA P-384 (ES384): the proof of possession and `X-Agent-Signature` are its 96-byte `r||s` signature, and the public key sent at exchange and added to `AGLEDGER_AGENT_KEYS_FILE` is `{"kty":"EC","crv":"P-384","x","y"}`. A Server from 4.0.0 refuses the Ed25519 key earlier releases sent, and a Server before 4.0.0 accepts only an Ed25519 key, so cert exchange needs a Server 4.0.0 or later. A cached cert an earlier release wrote with an Ed25519 key is ignored and replaced by a new exchange on next use.
- The README's Quick Start counts the five sample Types a Server from 4.0.0 seeds in a new org (`work-context-v1` is the fifth).
- `LICENSE` section 7 names AGLedger as the only trademark of AGLedger LLC.

### Fixed

- `agledger verify --help` states exit 4 as the signatures this host refused not being verified, so the result is not a verified result.
- `agledger discover` documents exit 9 as no connection made, including a connect that never completes, and exit 10 as a connection accepted with no answer.
- `agledger verify --help` no longer lists `--api-key`, `--api-url`, `--profile` or `--verbose`, which a command that makes no network call has no use for; they stay accepted and hidden, as on `logout` and `config`. Its usage and argument list both show `FILE...` as required, and the `--federation-key` example is an ES384 key rather than an Ed25519 one.
- `agledger discover` prints its report and exits `9` when the Server does not answer `/health` (`10` on a timeout, the code of the status otherwise), where it exited `0`. Its quickstart says a completion belongs to a type with a completion phase, and that `nextSteps` is on most responses but not on listing pages, `GET /v1/schemas` or `GET /v1/admin/orgs`; `SKILL.md` says the same. `agledger list-commands` describes `login` and `verify` as `--help` does.
- The package ships `CHANGELOG.md`.
- **`agledger api` prints an NDJSON response as the Server sent it.** A `?format=ndjson` audit export or bulk export page (`application/x-ndjson`) was read as one JSON document and failed with `UNKNOWN_ERROR`, exit 1. Only `application/json` and a `+json` type are parsed now; every other response is printed or written with `--output` as sent.
- `agledger help-json <command>` lists the flags `--help` lists: `login` now carries `--api-url` and `--api-key`, and the retired `verify` flags kept only to name their replacements are gone from it.
- **`agledger` keeps the exit code it earned when the reader closes a pipe.** A closed stdout could end the run with `0` before its own code was set, and a closed stderr ended it with `1` on an unhandled `EPIPE`; both now end with the run's own code (`3` for a pin not met, `2` for a refusal).

## [2.2.0] - 2026-11-23

### Added

- **`--output <file>` on `agledger api`.** A text response, such as the `html`, `csv` or `ndjson` audit export, is now printed or written exactly as the Server sent it. It was printed as a JSON object wrapping an escaped string. The `format=html` audit export of AGLedger Server 3.0.0 comes out as the page itself.
- **`agledger verify --allow-after-retirement`.** A sealed federation message signed more than 300 seconds after its key's retirement now fails `CHAIN_FEDERATION_WIRE_INVALID`, as verify-core 2.2.0 holds it; the flag accepts and counts it, as `agledger-verify` does.
- **`agledger verify --expected-entry-count <n>`.** Holds an export to an entry count taken out of band. The counts an export states are unsigned, so an export cut from the end with them deleted used to exit 0; with the flag it fails `CHAIN_POSITION_GAP`. The `Entry count` line names the count, and suggests the flag when there was none.
- **`--agent-keys-file` on `login --oidc`, and `AGLEDGER_AGENT_KEYS_FILE`.** Each command exchanges for a cert under a key pair of its own, and only the public half of that pair re-verifies the agent signature it seals, so a CLI agent's signatures could never be verified offline. Every exchange now adds its `publicKeyJwk` (with the cert id, agent and lifetime) to the named JWK Set before the cert is used; pass the file to `agledger verify --agent-keys`. A file that is not a `{"keys":[...]}` set is left alone and the command exits 1 `FILE_WRITE_ERROR` before anything is signed. Commands running at once can share one file: each adds its key under `<file>.lock`, and one that cannot take the lock within 15 seconds exits 1 `FILE_WRITE_ERROR` naming it. `login --oidc` and `auth` also print the cert's `publicKeyJwk`.
- The README shows the request fields and filters of AGLedger Server 3.0.0 through `agledger api`: `producedBy` on a record or completion, `traceId`, `originRecordId`, `producedBy[...]` and the numeric `criteriaGt/Gte/Lt/Lte` and `metadataGt/Gte/Lt/Lte` bounds on search, `GET /v1/records/counts`, and `signatureMeaning` on a verdict (accepted only on an ephemeral OIDC cert; an API key gets a 422).

### Changed

- **`agledger verify` exits with the codes `agledger-verify` uses.** A run given a `--trust-anchor` that ends `unanchored` exits 3 instead of 0, and an untampered export checked against another Server's pin exits 3 (`NOT ANCHORED`, `verdict: "unanchored"`) instead of 1. Exit 1 is kept for a `failed` verdict. The command makes no network call, so 3 here is never an auth failure.
- A malformed `--idempotency-key`, and `--paginate` with `--output`, exit 2 with `INVALID_FIELD` (they reported `MISSING_INPUT` and `INVALID_METHOD`).
- **`agledger verify` runs on `@agledger/verify-core` 2.2.0 and allows 300 seconds at each edge of a key's window for a sealed federation message.** A message signed within that margin of a key change was failed or reported as after retirement; it now verifies on the key it names. The `--federation-key-history` help says so.
- **The CLI no longer depends on oclif.** Commands, flags, aliases, defaults, environment fallbacks and exit codes are unchanged. Argument parsing is Node's own `util.parseArgs`, and the runtime dependency tree went from 41 packages to 2 (`@agledger/verify-core` and its `cborg`).
- **A command line the parser refuses is a JSON error on stderr, exit 2**: an unknown flag, a flag missing its value, a missing or extra argument, a value outside the allowed list. The body is `{"error":true,"code":"USAGE_ERROR","message":...,"suggestion":...}`, the same shape as every other CLI error, and `--quiet` still writes nothing.
- `--help` is laid out by the CLI itself: description, usage, arguments, every flag with its `[env: ...]` and `[default: ...]`, and examples, wrapped at the terminal width. `--version` prints the platform as Node reports it (`linux-x64`).
- Help and README text no longer point at tooling or documents that are not published.
- **`agledger verify` fails an export cut from the end.** Fewer entries than `exportMetadata.expectedEntries` is `CHECKPOINT_ROW_MISSING`, and fewer than `exportMetadata.totalEntries` is `CHAIN_POSITION_GAP`. The human report has an `Entry count` line, and `--json` carries `entryCount`. An export that verified on 2.1.0 with its tail removed now fails.
- Commands that make no API call (`config`, `logout`, `list-commands`, `help-json`) no longer list the credential flags in `--help`; the flags are still accepted.
- `--idempotency-key` help says what a 409 `IDEMPOTENCY_KEY_IN_FLIGHT`, a 409 `IDEMPOTENT_WRITE_COMMITTED` and a 503 `SERVER_SHUTTING_DOWN` ask of the caller.

### Fixed

- **A query parameter nested below the bracket form is refused, and nothing is sent.** `-F a.b=v` becomes `a[b]=v`; `-F a.b.c=v` or an object inside an array was sent as `[object Object]`. It now exits 2 with `INVALID_FIELD`.
- **Global flags before the command work.** `agledger --json api GET /health` and `agledger --quiet api ...` used to fail.
- **A corrupt `~/.agledger/config.json` is an error, not an empty store.** It was read as having no profiles, so the next `login` overwrote the file and lost every profile. A file that does not parse now exits 2 `CONFIG_ERROR` and is left alone. The file is written through a temporary file and a rename, and the directory is set to 0700 even when it already existed.
- `login --api-key NEW` without `--api-url` keeps the stored profile's URL instead of dropping it.
- A profile name such as `toString` or `__proto__` names no profile.
- `--paginate` on a response with no `data` array exits 2 `NOT_PAGINATED` instead of printing nothing and exiting 0; `--paginate` with `--output` is refused.
- **`--output` is checked before the request is sent.** An unwritable path, a directory or an empty value exits 2 without sending, so a POST is no longer applied and then lost to a failed file write. If the write still fails afterwards, the response body is printed to stdout and the error carries the `idempotencyKey`.
- A reader that closes the pipe (`agledger api GET /v1/records --paginate | head -1`) ends the command quietly with code 0 instead of printing a stack trace.
- **`-F` types a number only when it prints back as typed.** `0123`, `-0`, `1.0` and `12345678901234567890` stay strings; they used to reach the Server as `123`, `0`, `1` and `12345678901234567000`. Use `-f` for an identifier that must stay a string.
- A query the request cannot carry is refused, and `--dry-run` shows what is sent: `-F status=null` on a GET and a non-object `--data` on a GET or DELETE exit 2 `INVALID_FIELD`.
- **`-F a=1 GET /health` parses.** `-F` and `-f` take following words only while they are shaped `key=value`, and a flag such as `--dry-run` ends the run.
- An API URL with a user name or password (`http://user:pw@host`) exits 2 `CONFIG_ERROR` with the URL redacted; the password used to be echoed.
- `--idempotency-key` with a newline, a non-printable character, no characters or more than 256 is a usage error (exit 2).
- `-h` and `agledger help [command]` print help. `--help` is not read as a request for help when it is the value of a flag (`--data --help`) or follows `--`.
- **`npm pack` on an installed copy of the package no longer deletes its `dist/`.** Packing an installed copy (to vendor it, or to mirror it for an air-gapped install) left the package without its code. `prepack` now builds only in a source checkout.

## [2.1.0] - 2026-11-05

### Added

- **`--federation-key <hubId>=<key>` on `verify`.** Each sealed peer message is held to its body hash and its entry, and a message from a hub whose federation key you give is also re-verified under it. A bad value is a usage error before the export is read; a sealed message that does not hold fails `CHAIN_FEDERATION_WIRE_INVALID`. `--json` carries `federationWire: { present, verified, failed }`, and the human output's `Peer messages` line counts failures apart from messages sent by a hub with no key.
- **`--federation-key-history <file>`**, a peer's `GET /.well-known/agledger-federation-keys.json`, used beside `--federation-key` for its hub. It trusts every key the history links to it, so entries sealed before the peer changed its federation key verify. `federationWire.afterRetirement` counts messages signed under a key the peer had already retired; each message is placed by its signed `wire.timestamp`.
- **`verify` re-binds inlined evidence.** On an export taken with `?evidence=true`, each completion's evidence body and each dispute's filed payload is hashed (SHA-256 over RFC 8785) against the hash its entry signs. An edited body fails `CHAIN_EVIDENCE_BINDING_MISMATCH` where it used to pass; the report gains an `Evidence:` line, and `--json` carries `evidenceBinding`. Needs `@agledger/verify-core` 2.1.0.

### Fixed

- **`--quiet` is exit code only, as the README, SKILL.md and `--help` say.** The error body used to still go to stderr. Under `--quiet` nothing is written on any failure, and the exit code carries the outcome.

### Changed

- The README says the package needs an AGLedger Server 2.0 or later and names the last release for a 1.x Server.

## [2.0.0] - 2026-10-05

Targets AGLedger Server 2.0 only.

### Breaking

- **`--require-out-of-band-keys` is `--require-supplied-keys`.** Behaviour is unchanged. In `--json` output, `keyProvenance.outOfBand` is `keyProvenance.supplied`, `optionalChecks` carries `key_anchoring`, and every result carries `keyTrust`.
- **A chain that verifies without `--trust-anchor` prints `VERIFIED, NOT ANCHORED`, not `PASS`.** It still exits 0, and its JSON carries `verdict: "unanchored"` and `keyTrust.status: "no_anchor"` (a trusted pass is `verdict: "trusted"`, a failure `"failed"`), matching `@agledger/verify` and the Python `agledger-verify`. A run with `--trust-anchor` that verified no signature under an anchored key is also `VERIFIED, NOT ANCHORED` (`keyTrust.status: "no_anchored_signature"`). The human report says nothing failed but this is not a trusted verdict, and without an anchor it names the key the export claims as its Server's and says how to pin one. `PASS` is printed only when every key is linked to your anchor and a signature verified under one.

### Added

- **`agledger verify --trust-anchor sha256:<digest>`** (repeatable) anchors the vault keys to one you obtained out of band: the signed key statements the export carries, plus the `statements` on keys passed with `--keys`, are walked from it. An entry signed by a key the walk does not reach fails `CHAIN_SIGNING_KEY_UNANCHORED`. A key statement that does not hold is reported as `KEY_STATEMENT_INVALID`, `KEY_CLOSURE_INVALID` or `CHAIN_KEY_WINDOW_DRIFT` under `keyTrust.findings`, and the human report prints each finding and says how many keys were anchored.
- **`--distrusted-key sha256:<digest>[@<RFC 3339 instant>]`** (repeatable) mirrors the operator's `VAULT_DISTRUSTED_KEYS`: what such a key signed from the instant counts for nothing. Without `--trust-anchor` it is refused (`MISSING_INPUT`, exit 2). A malformed value, a key named twice, or a key given to both flags with no instant is `INVALID_FIELD`, exit 2. A `--keys` or `--agent-keys` file with a value verify-core refuses is `INVALID_FIELD`; a file that does not exist is `FILE_READ_ERROR`, exit 2. The export path may come before or after these flags, and a missing path is `MISSING_INPUT`. `--distrusted-keys` and `--require-out-of-band-keys` are refused, naming the flag that replaced them.
- **`agledger verify` names the distrust entry an export says the Server applied.** Where a Server's distrusted-key entry cut a key's listed retirement and the run was not given the same `--distrusted-key`, the finding names the entry to confirm with the Server's operator, says when your entry carries another instant, and an earlier instant you gave is a `Key note:`. Verdict and exit code are as before.
- **Findings and notes name the CLI flags** (`--distrusted-key`, `--trust-anchor`, `--require-key-id`, `--require-supplied-keys`) in both human and `--json` output.
- **`agledger verify` reports an unsigned entry written while the vault was signing.** An entry with no signing key fails `CHAIN_ENTRY_UNSIGNED` when an earlier entry in its chain names a key, or when it was written at or after the earliest activation time among the keys the verifier holds. Unsigned history from before the first key stays reduced coverage. An entry that names a key but carries an all-zero signature fails `CHAIN_SIGNATURE_INVALID`. An entry with a missing `createdAt` where the check needs one, or a null payload or key, fails with a code such as `CHAIN_MALFORMED_ENTRY`.
- **`agledger verify` names the entries that carry no signature.** A pass over a chain with unsigned entries prints `Unsigned: N of M entries carry no signature (written before the install registered its first key), so they are covered by the hash chain only.`

### Changed

- **`agledger logout` with no flags removes the active profile.** It used to act on the profile named `default`. `--profile <name>` still names one explicitly. Removing nothing is now an error: a missing profile, or no active profile, exits 2 with `MISSING_INPUT` (was exit 0 with `loggedOut: false`).
- **`--profile` naming no stored profile exits 3 `AUTH_REQUIRED` whatever else is set,** `--dry-run` included. Before, a call with `AGLEDGER_API_KEY` or `--api-key` and a URL ran and ignored the mistyped profile. `login` is the exception, since its `--profile` names the profile it writes.
- **`agledger logout` leaves no profile active after removing the active one.** The output carries `activeProfile: null` and a `note` naming the profiles left and `config use`. `logout --all` with nothing stored exits 2 `MISSING_INPUT`.
- **A POST that times out or loses its connection names the key it sent.** The `TIMEOUT` error, and a `NETWORK_ERROR` after the request went out, carry `idempotencyKey`, and the suggestion is to rerun with `--idempotency-key <key>` so the Server replays the first attempt instead of creating a second record. `--verbose` reports the key every POST goes out under. The wait is `AGLEDGER_TIMEOUT` (seconds, default 30); a value that is not a positive number up to 2147483 exits 2 `CONFIG_ERROR`.
- **A malformed API URL is a configuration error.** A URL from `--api-url`, `AGLEDGER_API_URL` or a stored profile that is not an absolute `http` or `https` URL exits 2 `CONFIG_ERROR`, naming where it came from (was exit 1 `UNKNOWN_ERROR`). `login --oidc` refuses one before running the token source.
- **The API URL is checked before the credential.** A call with neither a URL nor a credential exits 2 `CONFIG_ERROR` (was exit 3 `AUTH_REQUIRED`). A `--profile` naming no stored profile is still reported first.
- `agledger verify` walks an export's key statements in write order, so key-anchoring findings name the statement and a trusted key's later admissions date its window as the Server does. A statement that counts for nothing only because its signer was distrusted after it was written is a `Key note:` rather than a finding, so an honest rotation away from a later-distrusted key still passes pinned on its successor.
- **Error bodies are read through `detail`.** Server 2.0 removed the top-level `message` from error bodies. The CLI's 401 classification and the OIDC exchange error now read `detail` only. API errors still pass through to stderr verbatim; the CLI's own errors keep their `message`.
- **`AGLEDGER_OIDC_AGENT_ID` and `login --oidc-agent-id` are documented as an assertion, not a choice of agent.** The Server binds a cert to the agent the token names. When the id names a different agent, or the token binds none, the exchange is refused with 403 `CERT_AGENT_BINDING_MISMATCH`; a token bound to a federation shadow agent is refused with 403 `SHADOW_AGENT_CERT_FORBIDDEN`. The flag help, README and `SKILL.md` say so and point at binding the agent instead (`PATCH /v1/agents/{id}` with `oidcIss` and `oidcSub`, or `claimMapping.agent_id` on the trusted issuer). A refusal fails with `OIDC_EXCHANGE_FAILED` (exit 4 on a 403) carrying the Server's error body and `recoveryHint` under `apiError`.
- The conformance corpus is regenerated from Server 2.0.0: 35 export vectors, with three new ones covering unsigned entries.

## [1.5.0] - 2026-09-21

### Added

- **`agledger verify` refuses a re-attributed export.** The `actorId`, `actorRole` and `actorOwnerId` an export displays are now cross-checked against the signed actor claim, so an export re-attributed to another actor fails with the new `CHAIN_ACTOR_ATTRIBUTION_MISMATCH`. Requires `@agledger/verify-core` 1.5.0.
- **`agledger verify --agent-keys <file>` re-verifies sealed agent signatures offline.** The file holds the Ed25519 public keys of agent certs (a JWK, a list of JWKs, a `{keys:[...]}` JWK Set, or entries wrapping one as `{publicKeyJwk}`). A mismatch fails the chain as `CHAIN_AGENT_SIGNATURE_INVALID`. The JSON result reports `agentSignatures {present, verified}`. Requires `@agledger/verify-core` 1.5.0.
- **Delegation: `AGLEDGER_ON_BEHALF_OF_CMD` / `AGLEDGER_ON_BEHALF_OF_FILE`.** When set, the CLI sends the RFC 8693 delegation token they yield as `AGLedger-On-Behalf-Of` on every POST, beside its own credential, and the Server seals the delegation into the signed chain entry. The token is reused until shortly before its `exp` and never printed.
- **OIDC token sources: an agent can authenticate with its own identity provider instead of an API key.** Set `AGLEDGER_OIDC_TOKEN_CMD` to a shell command whose stdout is an OIDC JWT (`gcloud auth print-identity-token`, `az account get-access-token`, `vault`, `kubectl create token`, or any script), or `AGLEDGER_OIDC_TOKEN_FILE` to a file holding one, such as a rotated Kubernetes service-account token. `AGLEDGER_OIDC_AGENT_ID` optionally names the agent the cert binds to. The CLI exchanges the token at `POST /v1/auth/oidc/cert` for a short-lived cert and sends it as the bearer. The source is called again for every exchange, because the Server accepts each token id only once, so a token file serves one run until it rotates. Each invocation generates an Ed25519 key pair in memory; neither the key nor the cert is ever written to disk.
- **Signed writes under a cert.** Every request with a body carries `X-Agent-Signature-Content-Hash` and `X-Agent-Signature`, an Ed25519 signature over the SHA-256 of the exact bytes sent, so the chain entry records the agent's own signature.
- **Refresh and retry.** A cert is re-exchanged once half its lifetime has passed. A 401 to a cert bearer triggers one re-exchange and one retry of the same request (same body, same `Idempotency-Key`); a second 401 is reported as the Server sent it.
- **`agledger login --oidc`** verifies a token source with one exchange and a `GET /v1/auth/me`, then stores the source in the profile (`--oidc-token-cmd` or `--oidc-token-file`, each also read from its environment variable, and optionally `--oidc-agent-id`). A token, cert or key is never stored. `config list` and `config get` report which kind of credential a profile holds.
- **`agledger auth` shows the cert identity** when a token source is in use: id, agent, issuer, subject, scopes, and issue and expiry times, beside the `GET /v1/auth/me` account.
- **`--verbose` on every command** reports which credential a command used and each OIDC exchange as JSON lines on stderr. It never prints a key, token or cert.

### Changed

- **Credential precedence** is now: `--api-key` or `AGLEDGER_API_KEY`, then `AGLEDGER_OIDC_TOKEN_CMD`, then `AGLEDGER_OIDC_TOKEN_FILE`, then the stored profile's API key or token source. The no-credential error (`AUTH_REQUIRED`, exit 3) names all three sources.
- `--dry-run` names an OIDC token source (`credential: "oidc-cert"`, `oidcTokenSource`) without running it.
- `discover` checks `/health` without a credential, so a token source or identity provider that is down does not hide whether the Server is up.
- README: the Quick Start uses an agent key, creates the record it completes with `principal-gate-generic-v1` and `autoActivate`, passes `--api-url` in the `login` example, and includes the required fields in the `-F`/`-f` example. Every block was run against a 1.8.0 Server.

### Fixed

- **`--paginate` under an OIDC token source exchanged once per page.** With `AGLEDGER_OIDC_TOKEN_FILE` the second page failed 409. One client now serves the whole invocation.
- **A 401 is renewed according to what it is about.** One naming the delegation token re-reads the delegation source and retries once. One naming `X-Agent-Signature` is reported as it came. Any other 401 on a cert bearer triggers one re-exchange.
- **Cert refresh is timed from local receipt,** so a local clock ahead of the Server no longer re-exchanges on every request. A refresh that fails while the cert is still valid keeps the current cert, backs off, and is reported under `--verbose`.
- **Delegation tokens:** one with no `exp` is read again for every request; one already expired is refused before sending, naming the variable; one with no `sub` gets a delegation-specific error.
- **A token command that times out is killed with its whole process group,** and output past 64 KiB is refused as not one token.
- **`login --oidc --oidc-token-file` no longer spends the token.** It checks the file holds a JWT and saves the profile without exchanging it.

### Security

- **Tokens stay out of output.** A token command that fails exits 3 with `OIDC_TOKEN_SOURCE_FAILED`, naming the variable and carrying the command's stderr with anything shaped like a JWT redacted. Output that is not a JWT is reported by length, never echoed. A refused exchange exits with `OIDC_EXCHANGE_FAILED` and forwards the Server's error body (its `recoveryHint` included) with the token scrubbed out.

## [1.4.1] - 2026-09-10

### Changed

- Upgraded the CLI framework to oclif 5. Commands, flags, help text and exit codes (2 usage, 3 no credentials, 9 unreachable Server) are unchanged.
- LICENSE section 6 names the ciphers this package line ships: Ed25519 (EdDSA), ECDSA P-256 with SHA-256, HMAC-SHA-256, AES-256-GCM, HKDF-SHA-256 and SHA-256.

## [1.4.0] - 2026-08-21

### Added

- **`-f` / `--raw-field` takes a value verbatim as a string.** `-F externalTaskId=4821` typed the value as a number, which the Server refuses for a string field, and quoting it sent the quote marks as part of the value. `-f` sends exactly what you type. `-F` and `-f` can be mixed, so `-F a.b=1 -f a.c=2` builds one object.
- **`--idempotency-key` on `agledger api`, and a generated key on every POST.** A write retried after a timeout or a dropped connection no longer creates a second record. Pass `--idempotency-key` to reuse the first attempt's key when retrying a call that may already have reached the Server: the Server returns the original result. The key binds to method, route and body, so a retry that changes the body is rejected. `--dry-run` names the key it would send.

### Fixed

- **Object query parameters reached the wire as `[object Object]`,** so `agledger api GET /v1/records/search` with a `criteria` or `metadata` filter returned 400. Objects now expand into bracket notation (`metadata[state]=blocked`), and a `Date` serializes as ISO-8601.

### Changed

- `@agledger/verify-core` moves to `^1.4.0`.

## [1.3.1] - 2026-08-07

### Fixed

- **`--dry-run` no longer reports a server the real call refuses to use.** With no URL configured, `agledger api GET /v1/records --dry-run` reported a placeholder `apiUrl` and exited 0, while the same call without `--dry-run` exited 2 with `CONFIG_ERROR`. It now reports `apiUrl: null` plus an `apiUrlSource` line naming the error the real call raises.
- **The documentation no longer promises a default API URL.** The README and `SKILL.md` said the API-URL chain ended in a default. There is none: a call with nothing configured exits 2.

### Changed

- `Dry run:` replaces the dash form in the non-JSON header line. `--json` output is unaffected.

### Packaging

- Source maps are no longer published; they pointed at sources not in the tarball.

## [1.3.0] - 2026-08-07

### Changed

- **Public discovery paths no longer require a key.** `docs`, `discover`, and `agledger api GET` against `/health`, `/llms.txt`, `/llms-full.txt`, `/openapi.json`, `/docs`, `/v1/conformance` and `/.well-known/*` send the request with no Authorization header instead of failing with `AUTH_REQUIRED`. Only GET qualifies.
- **No placeholder API URL.** A missing URL now fails immediately with `CONFIG_ERROR` (exit 2) and says what to pass, instead of failing with a DNS error against a placeholder host.
- **`NETWORK_ERROR` names the URL it tried and the underlying cause,** with a suggestion tailored to `ENOTFOUND` and `ECONNREFUSED`.
- **`CHAIN_KEY_NOT_YET_ACTIVE`** is reported by `agledger verify` for an entry written before its signing key's activation, via `@agledger/verify-core` 1.3.0; `CHAIN_KEY_EXPIRED` now means the retirement side only.

### Fixed

- **README Quick Start and two `api --help` examples returned 400.** They built criteria as `task_description`; the seeded contracts require `summary`. Both are fixed and verified against a live instance.
- **`verify` no longer suggests `--input` and `--data`** in its read and parse failures; it has neither flag.
- **An unknown command gives a nearest match and a way forward:** a did-you-mean, a pointer to `list-commands`, and a note that `agledger api` reaches every route.

### Documentation

- Exit code 1 is documented as the catch-all: an API error whose status maps to nothing more specific (a 400) exits 1, as does a chain that fails `verify`. Read the `code` field to tell them apart.

## [1.2.0] - 2026-08-05

Signing-algorithm agility.

### Added

- **`verify` handles ES256 chains** via `@agledger/verify-core` 1.2.0. Unsupported algorithms still fail closed as `CHAIN_UNSUPPORTED_ALGORITHM`.

## [1.1.0] - 2026-08-05

### Changed

- **`agledger verify` takes `@agledger/verify-core` `^1.1.0`.** Algorithm dispatch binds to the trusted verification key rather than the unverified header. Tampered or missing header `alg` values fail as `CHAIN_ALG_MISMATCH`, a key algorithm beyond the build fails closed as `CHAIN_UNSUPPORTED_ALGORITHM`, the signed key id is cross-checked against `signingKeyId` (`CHAIN_SIGNING_KEY_DRIFT`), and untagged COSE_Sign1 is rejected. Legitimate Ed25519 exports verify identically.

## [1.0.6] - 2026-07-20

### Fixed

- `help-json <command>` now surfaces a flag's short alias as `char`, so `-F` on `agledger api --field` appears in the discovery schema.

## [1.0.5] - 2026-07-16

Docs only. No command, output, or behavior change.

### Changed

- README corrections: removed the drift-prone route-count claim and stale naming history, and the quickstart string now leads with notarize.

## [1.0.4] - 2026-06-29

### Changed

- Maintenance release. No user-visible change.

## [1.0.3] - 2026-06-22

### Fixed

- **`agledger auth` reported not-authenticated right after a successful `login`.** It looked only at `--api-key` and `AGLEDGER_API_KEY`, ignoring the stored profile in `~/.agledger/config.json`. It now resolves the key with the same precedence as every other command (flag, then env, then active stored profile) and reports the `source` (and `profile`, when applicable).

## [1.0.2] - 2026-06-20

### Changed

- Bumped `@agledger/verify-core` to `^1.0.0`. No CLI behavior change.

## [1.0.1] - 2026-06-10

### Changed

- Updated the `LICENSE` text to the current AGLedger SDK license template. No code changes.

## [1.0.0] - 2026-06-08

General-availability release, tracking AGLedger API v1.0.0. The CLI is a thin pass-through over the API.

### Fixed

- Fixes carried in from the unreleased 0.8.10 build ship for the first time in this release.

Releases before 1.0.0 are listed on npm (https://www.npmjs.com/package/@agledger/cli?activeTab=versions).
