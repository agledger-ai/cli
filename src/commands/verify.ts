import { existsSync, readFileSync } from 'node:fs';
import { Args, Flags } from '../cli/index.js';
import {
  NOT_A_RECORD_EXPORT,
  verifyBulkExport,
  verifySchemaChainExport,
  assertNotPinnedAndDistrusted,
  auditVaultExportKind,
  parseDistrustedKeys,
  parseTrustAnchors,
  pinPredatesDetail,
  uncomputableNote,
  unverifiableDetail,
  belowFloorNotice,
  runtimeBelowFloor,
  verifyAuditExport,
  verifyPermitEvidence,
  isPermitExport,
  verifyOrgReadCheckpoint,
  verifyOrgReadLog,
  verifyOrgReadProof,
  orgReadDocumentKind,
  normalizeFederationKey,
  type AgentKeyEntry,
  type AgentPublicKeyJwk,
  type FederationKeyEntry,
  type FederationKeyHistoryDocument,
  type AnchorDocumentInput,
  type KeyTrustReport,
  type PermitEvidence,
  type PermitEvidenceActor,
  type SuppliedKeyEntry,
  type Uncomputable,
  type Verdict,
  type VerifyExportResult,
  type RecordAuditExportInput,
  type OrgReadCheckpointInput,
  type OrgReadProofInput,
  type VerifyOrgReadOptions,
} from '@agledger/verify-core';
import { BaseCommand, ErrorCode, ExitCode } from '../base.js';
import { capLines, capSummary, checkAsOf, exportEvidenceLines, loadAcknowledgements, loadAnchorDocuments, loadCheckpointPages, loadComplianceRecords, type InputRefusal } from '../util/anchor-inputs.js';
import { exportWalkFiles, isDirectory, walkReportLines, walkWhat, type PageFile, type VerdictSentences, type WalkResult } from '../util/export-walk.js';
import { embeddedAuditExportJson, looksLikeHtml } from '../util/html-export.js';
import { COSIGN_KEY_SHAPE, logLines, parseCosignKeys, proofLines, readLogFiles, readLogWithFlags, readLogWording, treeHeadLines, type ReadLogFile, type ReadLogResult } from '../util/read-log.js';

/** A --trust-anchor was given and the run did not anchor to it; the code `agledger-verify` gives. */
export const EXIT_NOT_ANCHORED = 3;

/**
 * The export was read, and it would be valid had the signature checks this
 * host refused, under algorithms this verifier supports, verified: no entry
 * was refuted and none was verified. The code `agledger-verify` gives.
 */
export const EXIT_UNVERIFIABLE = 4;

/**
 * verify-core words a finding, note or failure for a library caller, so its
 * advice names options (`give distrustedKeys sha256:<hex>@<instant>`, `pin
 * sha256:<hex> in trustAnchors`). Here they are flags, so the report names the flag, in the
 * words `@agledger/verify` prints; verify-core's own result is left as it is.
 */
const OPTION_FLAGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\badd (sha256:[0-9a-f]{64}) to distrustedKeys\b/g, 'add --distrusted-key $1'],
  [/\bis in distrustedKeys\b/g, 'is given as a --distrusted-key'],
  [/\bin trustAnchors\b/g, 'with --trust-anchor'],
  [/\bNo trustAnchors were given\b/g, 'No --trust-anchor was given'],
  [/\bdistrustedKeys\b/g, '--distrusted-key'],
  [/\btrustAnchors\b/g, '--trust-anchor'],
  [/\brequireSuppliedKeys\b/g, '--require-supplied-keys'],
  [/\brequireKeyId\b/g, '--require-key-id'],
  [/\bagentKeys\b/g, '--agent-keys'],
  [/\bfederationKeys\[\d+\]\.history\b/g, '--federation-key-history'],
  [/\bfederationKeys\[\d+\]/g, '--federation-key'],
  [/\bfederationKeys\b/g, '--federation-key'],
  [/\ballowAfterRetirement\b/g, '--allow-after-retirement'],
  [/\bexpectedEntryCount\b/g, '--expected-entry-count'],
  [/\banchorDocuments\b/g, '--anchor-doc'],
  // The caller's read time is --as-of here; a page's own exportMetadata.exportDate keeps its name.
  [/\bas exportDate\b/g, 'with --as-of'],
  [/(?<![.\w])exportDate\b/g, '--as-of'],
  [/\backnowledgements\[(\d+)\]/g, '--acknowledgements[$1]'],
  [/\backnowledgements must be\b/g, '--acknowledgements must be'],
  [/\(acknowledgements\)/g, '(--acknowledgements)'],
  [/\bcomplianceRecords\b/g, '--compliance-record'],
];

/**
 * A note that tells the reader to pin a key names a key the export itself
 * carries, and an export re-signed under someone else's keys names theirs, so
 * the report adds that the key is confirmed with the operator first.
 */
export function confirmBeforePinning(detail: string): string {
  return /\bPin sha256:[0-9a-f]{64}\b/.test(detail)
    ? `${detail} That key is named by the export: confirm it is the Server's pin with its operator before pinning it.`
    : detail;
}

/** What the report says beside a finding that follows from a pin older than the move to ML-DSA. */
const FROM_STALE_PIN = 'follows from the old pin, as above; not evidence of tampering';

/** What an unverifiable result says beside a finding that follows from the checks this host refused. */
const FROM_REFUSED = 'follows from the checks this host could not compute, as above; not evidence of tampering';

/** The same, where no pin this host computes was given and the key statements this host could not check were assumed. */
const ON_UNCHECKED_STATEMENTS = 'rests on key statements this host could not check, as above';

/** One prose string from a result, its option names given as this command's flags. */
export function flagWording(text: string): string {
  return OPTION_FLAGS.reduce((s, [pattern, flag]) => s.replace(pattern, flag), text);
}

/**
 * A result with its prose worded by {@link flagWording} (or `word`):
 * `brokenAt.detail`, each entry's detail, each unsealed key's, and the
 * key-trust detail and each finding, note and accounted-for detail. Ids,
 * digests and instants are data and pass through.
 */
export function resultWithFlags(result: VerifyExportResult, word: (text: string) => string = flagWording): VerifyExportResult {
  const detail = <T extends { detail?: string }>(item: T): T => (item.detail === undefined ? item : { ...item, detail: word(item.detail) });
  const prose = <T extends { detail: string }>(item: T): T => ({ ...item, detail: word(item.detail) });
  return {
    ...result,
    ...(result.brokenAt ? { brokenAt: detail(result.brokenAt) } : {}),
    entries: result.entries.map(detail),
    capped: result.capped.map(prose),
    suppliedAcknowledgements: { ...result.suppliedAcknowledgements, items: result.suppliedAcknowledgements.items.map(prose) },
    anchors: { ...result.anchors, verdicts: result.anchors.verdicts.map(prose), capped: result.anchors.capped.map(word) },
    historySeal: { ...result.historySeal, unsealedKeys: result.historySeal.unsealedKeys.map(prose) },
    keyTrust: keyTrustWithFlags(result.keyTrust, word),
  };
}

/** A key-trust report with its detail and each finding, note and accounted-for detail worded by `word`. */
function keyTrustWithFlags(trust: KeyTrustReport, word: (text: string) => string): KeyTrustReport {
  const prose = <T extends { detail: string }>(item: T): T => ({ ...item, detail: word(item.detail) });
  return {
    ...trust,
    detail: word(trust.detail),
    findings: trust.findings.map(prose),
    notes: trust.notes.map(prose),
    accounted: trust.accounted.map(prose),
  };
}

/** verify-core's prose on a walk, worded for this command's flags (its `exportDate` is `--as-of`). */
export function walkWording(text: string): string {
  return flagWording(text);
}

/** A walk result with every prose string in it worded by {@link walkWording}. */
export function walkWithFlags<R extends WalkResult>(r: R): R {
  return {
    ...r,
    walk: { ...r.walk, incomplete: r.walk.incomplete.map(walkWording), notes: r.walk.notes.map(walkWording) },
    findings: r.findings.map((f) => ({ ...f, detail: walkWording(f.detail) })),
    ...(r.brokenAt?.detail !== undefined ? { brokenAt: { ...r.brokenAt, detail: walkWording(r.brokenAt.detail) } } : {}),
    keyTrust: r.keyTrust === null ? null : keyTrustWithFlags(r.keyTrust, walkWording),
    chains: r.chains.map((c) => ({
      ...c,
      ...(c.sliceReason !== undefined ? { sliceReason: walkWording(c.sliceReason) } : {}),
      heldTo: { ...c.heldTo, detail: walkWording(c.heldTo.detail), checkpoints: c.heldTo.checkpoints.map((o) => ({ ...o, detail: walkWording(o.detail) })) },
      result: resultWithFlags(c.result, walkWording),
    })),
    readTime: { ...r.readTime, ...(r.readTime.detail !== null ? { detail: walkWording(r.readTime.detail) } : {}) },
    capped: r.capped.map((c) => ({ ...c, detail: walkWording(c.detail) })),
    ...('chainSet' in r
      ? {
        chainSet: { ...r.chainSet, detail: walkWording(r.chainSet.detail) },
        suppliedAcknowledgements: { ...r.suppliedAcknowledgements, items: r.suppliedAcknowledgements.items.map((i) => ({ ...i, detail: walkWording(i.detail) })) },
      }
      : {}),
    anchors: {
      ...r.anchors,
      acknowledgements: { ...r.anchors.acknowledgements, detail: walkWording(r.anchors.acknowledgements.detail) },
      verdicts: r.anchors.verdicts.map((v) => ({ ...v, detail: walkWording(v.detail) })),
    },
    ...('query' in r ? { query: { ...r.query, detail: walkWording(r.query.detail) } } : {}),
  };
}

const CHECKPOINTS_SUGGESTION =
  'Pass the JSON `agledger api GET /v1/audit-vault/checkpoints` returns, one page per file or a JSON array of its pages.';

const ANCHOR_DOC_SUGGESTION =
  'Pass an anchor document file or a directory of them (aws s3 cp --recursive of s3://<bucket>/vault-anchors/ gives one), each the JSON the Server wrote to the anchor bucket.';

/** Whether a result reads not anchored only because its pin predates the move to ML-DSA. */
function stalePin(verdict: Verdict | null, keyTrust: KeyTrustReport, valid: boolean): boolean {
  return verdict === 'unanchored' && !valid && keyTrust.successorPins.length > 0;
}

/** The mark beside a finding that is not one on its own, or the empty string. */
function consequenceMark(verdict: Verdict | null, keyTrust: KeyTrustReport, valid: boolean, uncomputable: Uncomputable): string {
  if (stalePin(verdict, keyTrust, valid)) return FROM_STALE_PIN;
  if (verdict !== 'unverifiable') return '';
  return uncomputable.assumed === 'data-and-key-statements' ? ON_UNCHECKED_STATEMENTS : FROM_REFUSED;
}

/** The sentences a walk's human output shares with an export's. */
const WALK_SENTENCES: VerdictSentences = {
  unverifiable: (u) =>
    `${unverifiableDetail(u)} The first failure is shown below, and any finding that is not CHAIN_UNSUPPORTED_ALGORITHM is marked as ${u.assumed === 'data-and-key-statements' ? 'resting on key statements this host could not check' : 'following from those checks'}; the --json result lists each one.`,
  stalePin: (pins) => `${pinPredatesDetail([...pins])} The findings below follow from the old pin alone and are listed as such.`,
  mark: (r) => consequenceMark(r.verdict, r.keyTrust, r.valid, r.uncomputable),
  note: (detail) => confirmBeforePinning(detail),
};

/**
 * Offline verification of a record audit export (format 2.0, COSE_Sign1), or
 * of a walk of the bulk or schema-chain export read from its page files.
 * Runs entirely offline: no network calls, no API key required. The
 * verification core is `@agledger/verify-core` (one dep, no network), shared
 * with the SDK, MCP server, and `@agledger/verify`; parity with the independent
 * Python port is enforced via the shared conformance corpus.
 */
export default class Verify extends BaseCommand {
  static override description =
    'Verify a record audit export, a walk of the bulk or schema-chain export, or the org-read log (a signed tree head, an inclusion proof, or pages of its listings), offline (COSE_Sign1 envelope, RFC 9052; ML-DSA, ES384, ES256 or Ed25519).';

  static override exitCodes = [
    [0, 'verified, no failures (read the verdict: trusted with a --trust-anchor, unanchored without one)'],
    [1, 'verification FAILED: the chain, the read log or the key statements do not hold up. The only code that is evidence of tampering'],
    [2, "no verdict: a file is missing or unreadable, it is neither a record's audit export nor a page of the bulk or schema-chain export, a flag is wrong, an export walk holds no entries (EMPTY_WALK), a --as-of is earlier than a signed time the artifact holds, or this Node.js is older than 24.6.0 (RUNTIME_BELOW_FLOOR: nothing is checked)"],
    [EXIT_NOT_ANCHORED, 'NOT ANCHORED: a --trust-anchor was given and did not anchor the run (an export from another Server, or a pin from before the Server moved to ML-DSA), entries rest on an Ed25519, ES256 or ES384 key no history seal covers, an export walk holds a chain only in part, does not end at a null nextCursor, or shows a page missing, or an anchor or listed checkpoint signs a position above the last entry held and no --as-of was given (each is listed with why)'],
    [EXIT_UNVERIFIABLE, 'COULD NOT VERIFY: the export was read, this host refused to compute some of its signatures under algorithms this verifier supports, and it would be valid if the checks this host refused had verified. The signatures this host refused were not verified, so this is not a verified result'],
  ] as const;

  static override examples = [
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex>',
    'agledger verify audit-export.json',
    'agledger verify audit-export.json --keys vault-keys.json',
    'agledger verify audit-export.json --agent-keys agent-jwks.json',
    'agledger verify audit-export.json --federation-key hub-b=MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE...',
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex> --expected-entry-count 12',
    'agledger verify audit-export.json --json',
    'cat audit-export.json | agledger verify -',
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex> --anchor-doc ./vault-anchors',
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex> --anchor-doc ./vault-anchors --as-of 2026-12-04T09:30:00Z',
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex> --anchor-doc ./vault-anchors --acknowledgements ./acknowledgements',
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex> --compliance-record compliance-record.json',
    'agledger verify ./bulk-export-pages --trust-anchor sha256:<64 hex>',
    'agledger verify page-01.ndjson page-02.ndjson --trust-anchor sha256:<64 hex> --as-of 2026-12-04T09:30:00Z',
    'agledger verify ./bulk-export-pages --trust-anchor sha256:<64 hex> --checkpoints checkpoints.json --anchor-doc ./vault-anchors',
    'agledger verify org-read-checkpoint.json --keys vault-keys.json --trust-anchor sha256:<64 hex>',
    'agledger verify org-read-checkpoint.json --proof proof.json --leaf org-read.json --keys vault-keys.json --trust-anchor sha256:<64 hex>',
    'agledger verify org-reads.json org-read-checkpoints.json --keys vault-keys.json --trust-anchor sha256:<64 hex>',
  ];

  // FILE is required, but checked in run() rather than by the parser, which
  // would name the missing argument without the stdin form.
  static override usage = 'verify FILE... [--trust-anchor <value>...] [--distrusted-key <value>...] [--keys <value>] [--agent-keys <value>] [--federation-key <value>...] [--federation-key-history <value>...] [--allow-after-retirement] [--expected-entry-count <value>] [--anchor-doc <value>...] [--acknowledgements <value>...] [--list-anchors] [--checkpoints <value>...] [--compliance-record <value>...] [--as-of <value>] [--require-key-id <value>] [--require-supplied-keys] [--proof <value>] [--leaf <value>] [--cosign-key <value>...] [--require-cosignature] [--json] [--quiet]';

  static override args = {
    file: Args.string({
      multiple: true,
      shownRequired: true,
      description:
        'Path to a record\'s audit export file, JSON or the HTML export (or "-" for stdin). Or the pages of a walk of ' +
        'GET /v1/audit-vault/export (the bulk export) or GET /v1/audit-vault/schema-chain/export: one or more page files, ' +
        'JSON or NDJSON (?format=ndjson), or the directory that holds them. A walk is the pages of one query, the last ' +
        'with a null nextCursor, each saved to its own file; verify-core puts the pages in walk order by what they hold ' +
        '(the cursor each states it was requested with, else entry id on the bulk export and chain position on the ' +
        'schema chain; a page with no entry, as a held-back retry can be, after the page whose nextCursor it carries), ' +
        'whatever the files are named or the order they are given in. Several targets are read only as the pages of one ' +
        'walk: record exports are verified one per run. It is verified ' +
        'chain by chain, each chain as a record export of its entries would be, with the keys every page carries merged; ' +
        'bytes that differ between pages under one id fail EXPORT_PAGE_CONFLICT. A chain the walk holds from position 1 ' +
        'to the end of the walk gets the full verdict; one it holds from a later position, one in a walk that stops ' +
        'before its end, and every chain of a query with a to bound, is held in part and reads VERIFIED, NOT ANCHORED at ' +
        'best. Pages from Server 4.0.0 state the cursor each was requested with, so a page missing before or between ' +
        'the pages given breaks that link. The cursors are unsigned, so a page removed with every cursor rewritten to ' +
        'hide it, or one missing from pages that state no cursor, shows only through a chain (one that starts above position 1 ' +
        'on a walk with no from bound, or a gap inside one), or through --checkpoints or --anchor-doc naming a chain ' +
        'the walk holds no entry of. A walk that does not end at a null nextCursor, or shows a page missing, reads ' +
        'VERIFIED, NOT ANCHORED at best, whatever holds its chains. Each page states when the Server read it (exportMetadata.exportDate): a batched entry served on a page ' +
        'without its inclusion proof reads as waiting for its batch head when written within 300 seconds before that ' +
        'page\'s read time, and fails BATCH_UNATTESTED when written earlier. The verdict is the worst chain\'s. ' +
        'Or the org-read log as the API serves it: one tree head (an item of GET /v1/audit/org-reads/checkpoints, or the ' +
        'cosign response), whose signed claim is held to the fields served beside it and whose signature to the key ' +
        '--keys gives, placed in the key\'s window at checkpointAt; or pages of GET /v1/audit/org-reads and of its ' +
        'checkpoints, any number in any order, walked together: the root of every tree head the leaves reach from index ' +
        '0 is recomputed and held to its signed root.',
    }),
  };

  static override flags = {
    ...BaseCommand.offlineFlags,
    keys: Flags.string({
      description:
        'Path to a JSON file holding public keys you supply. Accepts a ' +
        '{keyId: SPKI-DER-base64} map, a [{keyId, publicKey, ...}] list, or the ' +
        'raw GET /v1/verification-keys response envelope ({data:[...], ...}, the ' +
        '.data array is unwrapped automatically, and each key\'s signed statements ' +
        'are walked with --trust-anchor). Merged over any keys embedded in the export. ' +
        'Where a key came from is not whether it is trusted: that is --trust-anchor.',
    }),
    'trust-anchor': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'sha256:<64 hex> SPKI digest of a vault key you took out of band (the installer prints the ' +
        'first vault key\'s; the Server\'s signing-key-digest.js derives one from any key you hold). ' +
        'The signed key statements the export carries are walked from it: an entry signed by a key ' +
        'the walk does not reach fails CHAIN_SIGNING_KEY_UNANCHORED, and a statement that does not ' +
        'hold fails KEY_STATEMENT_INVALID, KEY_CLOSURE_INVALID or CHAIN_KEY_WINDOW_DRIFT. Without ' +
        'one, a pass rests on keys nobody pinned. Repeatable.',
    }),
    'distrusted-key': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'sha256:<64 hex>, optionally @<RFC 3339 instant>: a key the operator distrusts, as in the ' +
        'Server\'s VAULT_DISTRUSTED_KEYS. What it signed from that instant (with none, from its ' +
        'retirement) counts for nothing in the walk. Requires --trust-anchor. A dated entry may name a ' +
        'key also given to --trust-anchor, which then vouches for what it signed before the instant. Where an ' +
        'export lists a key retired at the instant the Server distrusts it from (distrustedFrom), earlier than ' +
        'its signed retirement, a run without the same entry fails on that window, and the finding names the ' +
        '--distrusted-key to confirm with the Server\'s operator. Repeatable.',
    }),
    'agent-keys': Flags.string({
      description:
        'Path to a JSON file holding public keys of agent certs (ML-DSA-87, ML-DSA-65 or P-384; Ed25519 for a cert issued before Server 4.0.0): a JWK, a list of JWKs, ' +
        'or a {keys:[...]} JWK Set (an entry may wrap its key as {publicKeyJwk:{...}}). Each is the publicKeyJwk an agent sent at cert exchange ' +
        '(also the cnf.jwk claim in its certJws). An entry whose sealed agent signature names one ' +
        'of them by thumbprint has that signature re-verified offline, and fails ' +
        'CHAIN_AGENT_SIGNATURE_INVALID if it does not verify.',
    }),
    'federation-key': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        '<hubId>=<key>: a peer Server\'s federation key as its operator gives it ' +
        '(ML-DSA-87 or ES384 as base64 SPKI DER; for a Server before 4.0.0 its Ed25519 key as base64 SPKI DER or base64 of the raw 32 bytes). A receiving Server seals each peer message ' +
        'it accepts on the chain entry it writes (payload.wire), as the peer signed it. Every sealed message is ' +
        'held to its body hash and to its entry; one from a hub given here also has its signature re-verified ' +
        'under that key, which checks what the peer asserted from this export alone. A failure is ' +
        'CHAIN_FEDERATION_WIRE_INVALID. Repeatable, once per peer; name a hub twice to pin a second key ' +
        'no succession links to the first: one its history lists linked: false, or one it does not list at all.',
    }),
    'federation-key-history': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'Path to a peer\'s federation key history, the JSON its GET /.well-known/agledger-federation-keys.json serves ' +
        '(no auth). Needs a --federation-key for the same hub: every key the history links to that key through ' +
        'successions both keys signed is trusted inside its window, so entries sealed before the peer changed its ' +
        'federation key verify. Each message is placed by its signed wire.timestamp, never by the unsigned ' +
        'createdAt, with 300 seconds allowed at each edge of the window: one signed under a key earlier than that ' +
        'before the key\'s activation fails, and so does one signed later than that after its retirement unless ' +
        '--allow-after-retirement is given. Repeatable.',
    }),
    'allow-after-retirement': Flags.boolean({
      description:
        'A sealed peer message signed under a key after that key\'s retirement fails CHAIN_FEDERATION_WIRE_INVALID ' +
        'by default. This flag accepts it and counts it as after retirement, for a peer that kept signing briefly ' +
        'after rotating because its process had not restarted.',
      default: false,
    }),
    'expected-entry-count': Flags.string({
      description:
        'The number of entries the export must hold, taken out of band (the record\'s entry count from the Server ' +
        'or an earlier export). The counts an export states about itself are unsigned, so a chain cut from the end ' +
        'with them deleted verifies; with this flag it fails CHAIN_POSITION_GAP. Audit-export files and schema-chain walks.',
    }),
    'anchor-doc': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'An anchor document from the Server\'s anchor bucket, or a directory of them, walked for .json files ' +
        '(aws s3 cp --recursive of s3://<bucket>/vault-anchors/ gives one). Repeatable. The checkpoint each document signs ' +
        'is compared with the record\'s chain when its signature verifies under the export\'s keys, with its signed iat ' +
        'inside the key\'s window (300 seconds of skew at each edge). A document above the last entry fails ' +
        'ANCHOR_CHAIN_CUT, one whose tip is not the entry at its position fails ANCHOR_CHAIN_REWRITTEN, and two documents ' +
        'at one position over different tips fail ANCHOR_FORK, unless a verified acknowledgement of lost history the ' +
        'export carries (a RESTORE_EPOCH entry on the platform-ops chain, signed after the anchor) covers it. Every other ' +
        'document is listed as not comparable with its reason and changes no verdict; those of other chains are counted on ' +
        'one line (--list-anchors lists each). Anchors are judged through --as-of less one second, else the artifact\'s ' +
        'own read time (an export\'s anchorsJudgedThroughIat, a walk\'s latest page read time), which is unsigned: an ' +
        'anchor above the last entry held that is set aside on it, or with no read time, reads VERIFIED, NOT ANCHORED at ' +
        'best until --as-of is given. A directory that holds no .json file is exit 2. The bucket key a document was stored under is read from its ' +
        'path, and the document must name it. A plain sync copies the current version of each key; fetch every object ' +
        'version to see a fork. A path that cannot be read, or a file that is not JSON, is exit 2. An export walk judges ' +
        'a chain it holds in part only at the positions it holds (chain_held_in_part), reads acknowledgements from the ' +
        'platform-ops chain when it holds that chain whole, and holds a document of a chain it holds no entry of to its query.',
    }),
    acknowledgements: Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'Acknowledgements of lost history the artifact does not carry: a record export (its ' +
        'checkpointEvidence.acknowledgedRewinds, for a record the rewind covers), the pages of a bulk export walk under a ' +
        'platform key (the RESTORE_EPOCH entries of its platform-ops chain), or a JSON array of acknowledgedRewinds items; ' +
        'a directory is read for .json files. Repeatable. Each is verified from its own envelope, as an export\'s own are, ' +
        'and only its signed coveredFindings are read. A page of a bulk export walk carries the acknowledgements naming ' +
        'its chains (exportMetadata.acknowledgedRewinds) and the walk reads them; for an older Server\'s walk, an org ' +
        'admin\'s walk holds no platform-ops chain, so a rewind it shows reads as a cut until one is given. ' +
        'Audit-export files and export walks.',
    }),
    'list-anchors': Flags.boolean({
      description: 'List every anchor document\'s line, those of chains other than the artifact\'s included.',
      default: false,
    }),
    checkpoints: Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'A page of GET /v1/audit-vault/checkpoints, or a JSON array of its pages. Repeatable. Export walks only. Each ' +
        'signed checkpoint filed under a chain the walk holds is verified (claim, key, signature, key window) and held ' +
        'to the entry at its position: a different payloadHash fails CHECKPOINT_HASH_MISMATCH, and one signed before ' +
        'the walk\'s read time above the last entry of a chain the walk holds to its tip fails CHECKPOINT_ROW_MISSING. A walk verifies ' +
        'each chain through the last position it holds; a checkpoint of that position holds the chain\'s end there, and a ' +
        'chain held from position 1 to it is whole through it.',
    }),
    'compliance-record': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        'A compliance record as GET /v1/records/{id}/compliance-records/{complianceRecordId} serves it, an array of ' +
        'them, or the list response. Repeatable. Each is bound by its id to the COMPLIANCE_ATTESTATION entry that ' +
        'names it: its attestation must hash (SHA-256 over RFC 8785) to the contentHash the entry signs ' +
        '(CONTENT_HASH_MISMATCH), and its fields must be the signed ones (CONTENT_FIELD_DRIFT). A compliance record of ' +
        'this record that no entry names fails CONTENT_ROW_UNSIGNED. Audit-export files only.',
    }),
    'as-of': Flags.string({
      description:
        'When you read the audit export, or the last page of an export walk, as RFC 3339. Anchors and listed ' +
        'checkpoints signed after it are listed and not judged; one signed before it above a chain\'s last entry fails. ' +
        'It takes precedence over the read time the artifact states about itself, which is unsigned. A time earlier than ' +
        'the signed iat of an entry the artifact holds is exit 2, naming the entry. On an export walk, a page that ' +
        'states its own exportMetadata.exportDate dates its batched entries by it, and --as-of dates the pages that ' +
        'state none (a Server before 4.0.0 serves those). A batched entry with no inclusion proof on such a page, written ' +
        'within 300 seconds before it, reads as waiting for its batch head; with neither, every such entry fails ' +
        'BATCH_UNATTESTED, and the output lists them. A schema-chain page that states no read time is dated by the ' +
        'pages\' checkpoint blocks when --as-of is not given.',
    }),
    proof: Flags.string({
      description:
        'An org-read inclusion proof (GET /v1/audit/org-reads/checkpoints/{id}/proof?leaf=<n>), verified against the ' +
        'tree head given as the file: index, tree size and root against the tree head, then the audit path from the leaf ' +
        'to the signed root. A failure is TENANT_READ_PROOF_INVALID.',
    }),
    leaf: Flags.string({
      description:
        'The org-read leaf --proof is walked from: a row of GET /v1/audit/org-reads (or a page holding the row at the ' +
        'proof\'s index), whose leaf hash is placed in the tree and whose other columns are bound to nothing signed, since ' +
        'the listing serves no envelope; or a dump\'s org_admin_reads row as JSON, whose leaf hash is recomputed from its ' +
        'envelope bytes (TENANT_READ_LEAF_HASH_MISMATCH) and whose columns are held to its signed claim. Without it the ' +
        'proof\'s own leafHash is walked.',
    }),
    'cosign-key': Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      description:
        '<witnessKeyId>=<key>: a witness public key, as base64 SPKI DER (Ed25519, ECDSA P-256 or P-384, or ML-DSA), for ' +
        'the witnessKeyId an org-read tree head carries. The co-signature is verified over the tree head\'s envelope bytes ' +
        '(the decoded coseSign1Base64), read as hex or base64, ECDSA as raw r||s or DER; one that does not verify fails ' +
        'TENANT_CHECKPOINT_COSIGNATURE_INVALID. Repeatable.',
    }),
    'require-cosignature': Flags.boolean({
      description: 'An org-read tree head without a co-signature verified under a --cosign-key fails TENANT_CHECKPOINT_COSIGNATURE_INVALID.',
      default: false,
    }),
    'require-key-id': Flags.string({
      description:
        'Require every entry to reference this keyId. Rejects otherwise-valid exports ' +
        'signed by a retired or unexpected key.',
    }),
    // Refused by name, as @agledger/verify and the Python agledger-verify
    // refuse them, rather than as an unknown flag.
    'distrusted-keys': Flags.string({ hidden: true }),
    'require-out-of-band-keys': Flags.boolean({ hidden: true, default: false }),
    'require-supplied-keys': Flags.boolean({
      description:
        'Refuse keys embedded in the export: an entry whose only key is export-embedded fails ' +
        'CHAIN_KEY_POLICY_VIOLATION, so every signature is checked against a key from --keys.',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(Verify);

    // A Node.js older than the floor does not compute ML-DSA, so a verdict
    // reached there on a current Server's export is not one to act on: say so
    // before reading anything, and reach none.
    const belowFloor = runtimeBelowFloor();
    if (belowFloor !== null) {
      this.failWith(
        ErrorCode.RUNTIME_BELOW_FLOOR,
        `NO VERDICT: ${belowFloorNotice(belowFloor)} Nothing was checked.`,
        ExitCode.USAGE_ERROR,
        `Run agledger verify on Node.js ${belowFloor.floor} or later. Every other agledger command works on this runtime.`,
      );
    }

    if (flags['distrusted-keys'] !== undefined) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        '--distrusted-keys is now --distrusted-key, given once per key: --distrusted-key sha256:<hex>[@<RFC 3339 instant>].',
        ExitCode.USAGE_ERROR,
      );
    }
    if (flags['require-out-of-band-keys']) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        '--require-out-of-band-keys is now --require-supplied-keys: a key fetched from the Server is supplied, not independent of it. Pin --trust-anchor for that.',
        ExitCode.USAGE_ERROR,
      );
    }

    // Checked in the order @agledger/verify and the Python agledger-verify
    // check them, with the same messages and exit code, and before the export
    // is read: a mistyped pin is a usage error, never a verdict.
    const trustAnchors = flags['trust-anchor'] ?? [];
    const distrustedKeys = flags['distrusted-key'] ?? [];
    try {
      parseTrustAnchors(trustAnchors);
      parseDistrustedKeys(distrustedKeys);
    } catch (err) {
      if (err instanceof TypeError) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          err.message
            .replace(/^trustAnchors entry /, '--trust-anchor ')
            .replace(/^distrustedKeys entry /, '--distrusted-key ')
            .replace(/^distrustedKeys names /, '--distrusted-key names '),
          ExitCode.USAGE_ERROR,
          'Pass --trust-anchor sha256:<64 hex> and --distrusted-key sha256:<64 hex>[@<RFC 3339 instant>], once per key.',
        );
      }
      throw err;
    }
    // verify-core reads distrusted keys only during the walk, so without an
    // anchor they would be dropped without a word.
    if (distrustedKeys.length > 0 && trustAnchors.length === 0) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        '--distrusted-key acts only inside the key-statement walk, which runs from --trust-anchor; pass the pin as well.',
        ExitCode.USAGE_ERROR,
        'Pass --trust-anchor sha256:<64 hex> with the digest of a vault key you took out of band.',
      );
    }
    // The Server refuses to start with a key in VAULT_TRUST_ANCHORS that
    // VAULT_DISTRUSTED_KEYS names with no instant, so that pair is a usage
    // error. A dated entry beside a pin is taken.
    try {
      assertNotPinnedAndDistrusted(trustAnchors, distrustedKeys);
    } catch (err) {
      if (err instanceof TypeError) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          err.message.replace(/^(sha256:[0-9a-f]{64}) is a trust anchor and a distrusted key with no instant,/, '$1 is a --trust-anchor and a --distrusted-key with no instant,'),
          ExitCode.USAGE_ERROR,
          'Keep the pin and give the leaked key its instant: --distrusted-key sha256:<64 hex>@<RFC 3339 instant>. Or, if you vouch for nothing it signed, drop its --trust-anchor.',
        );
      }
      throw err;
    }
    let expectedEntryCount: number | undefined;
    const countFlag = flags['expected-entry-count'];
    if (countFlag !== undefined) {
      if (!/^\d+$/.test(countFlag) || !Number.isSafeInteger(Number(countFlag))) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          `--expected-entry-count must be a non-negative integer (got ${countFlag})`,
          ExitCode.USAGE_ERROR,
          'Pass the number of entries the record holds, as a whole number.',
        );
      }
      expectedEntryCount = Number(countFlag);
    }
    const targets = args.file;
    if (targets.length === 0) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        'Missing the audit export to verify.',
        ExitCode.USAGE_ERROR,
        'Pass the path to an audit-export JSON or HTML file, or `-` to read it from stdin, before or after the flags; ' +
          'or the page files of a walk of the bulk or schema-chain export, or the directory that holds them.',
      );
    }
    const missing = targets.filter((t) => t !== '-' && !existsSync(t));
    if (missing.length > 0) {
      this.failWith(
        ErrorCode.FILE_READ_ERROR,
        missing.length === 1 ? `Cannot read ${missing[0]}: no such file or directory.` : `Cannot read ${missing.length} of the ${targets.length} targets, no such file or directory:\n${missing.map((m) => `  ${m}`).join('\n')}`,
        ExitCode.USAGE_ERROR,
        'Pass the path to an audit-export JSON or HTML file, or `-` to read it from stdin. ' +
          'Obtain one with `agledger api GET /v1/records/{id}/audit-export`.',
      );
    }

    // The org-read log: a tree head, an inclusion proof against one, or pages of its two listings.
    const readLog = readLogFiles(targets);
    if (readLog !== null) {
      this.verifyReadLog(readLog, flags, trustAnchors, distrustedKeys);
      return;
    }
    this.refuseReadLogFlags(flags);

    const agentKeys = flags['agent-keys']
      ? this.unwrapAgentKeys(
          this.readJsonSource(
            flags['agent-keys'],
            'agent keys',
            'The --agent-keys file must be an agent cert key JWK, a list of them, or a {keys:[...]} JWK Set.',
          ),
        )
      : undefined;

    const federationKeys = this.attachFederationKeyHistories(
      this.parseFederationKeys(flags['federation-key'] ?? []),
      flags['federation-key-history'] ?? [],
    );

    // Read before the target is: an anchor path that cannot be read is a
    // usage error whatever it was given with.
    const anchorDocuments = flags['anchor-doc'] === undefined ? undefined : this.loaded(loadAnchorDocuments(flags['anchor-doc']), ANCHOR_DOC_SUGGESTION);

    const acknowledgements = flags.acknowledgements === undefined
      ? undefined
      : this.loaded(
        loadAcknowledgements(flags.acknowledgements),
        'Pass a record export (GET /v1/records/{id}/audit-export), the pages of a bulk export walk under a platform key, or a JSON array of acknowledgedRewinds items; a directory is read for .json files.',
      );

    // The page files of a walk of the bulk or schema-chain export, or the directory that holds them.
    const walk = exportWalkFiles(targets);
    if (walk !== null && !Array.isArray(walk)) {
      this.failWith(
        ErrorCode[walk.code],
        walk.message,
        ExitCode.USAGE_ERROR,
        'Give one record\'s audit export, or the page files of one walk of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export, or the directory that holds them and nothing else.',
      );
    }
    if (walk !== null) {
      this.verifyWalk(walk, flags, { trustAnchors, distrustedKeys, agentKeys, federationKeys, expectedEntryCount, anchorDocuments, acknowledgements });
      return;
    }
    if (flags.checkpoints !== undefined) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        '--checkpoints applies to export walks (pages of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export); an /audit-export embeds its chain\'s latest checkpoint.',
        ExitCode.USAGE_ERROR,
        'Drop --checkpoints: the export is held to the checkpoint it embeds.',
      );
    }

    // One target that is no page: a record's audit export.
    const [file] = targets as [string];
    if (isDirectory(file)) {
      this.failWith(
        ErrorCode.INVALID_EXPORT,
        `${file} is a directory that holds no page of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export.`,
        ExitCode.USAGE_ERROR,
        'Give one record\'s audit export file, or the page files of one export walk or the directory that holds them. ' +
          'A full-vault dump directory is verified with agledger-verify (@agledger/verify).',
      );
    }
    const asOf = flags['as-of'];
    const asOfError = asOf === undefined ? null : checkAsOf(asOf);
    if (asOfError !== null) {
      this.failWith(ErrorCode.INVALID_FIELD, asOfError, ExitCode.USAGE_ERROR, 'Give the instant you read the export, as RFC 3339, such as 2026-12-04T09:30:00Z.');
    }
    const complianceRecords = flags['compliance-record'] === undefined
      ? undefined
      : this.loaded(
          loadComplianceRecords(flags['compliance-record']),
          'Pass the JSON `agledger api GET /v1/records/{id}/compliance-records/{complianceRecordId}` returns, an array of them, or the list response.',
        );

    const exportSuggestion =
      'Pass the path to an audit-export JSON or HTML file, or `-` to read it from stdin. ' +
      'Obtain one with `agledger api GET /v1/records/{id}/audit-export`.';
    let exportText = this.readTextSource(file, 'audit export', exportSuggestion);
    if (looksLikeHtml(exportText)) {
      try {
        exportText = embeddedAuditExportJson(exportText);
      } catch (err) {
        this.failWith(
          ErrorCode.INVALID_JSON_INPUT,
          `Cannot read audit export ${file === '-' ? 'stdin' : file}: ${(err as Error).message}.`,
          ExitCode.USAGE_ERROR,
          exportSuggestion,
        );
      }
    }
    const exportData = this.parseJsonInput(
      exportText,
      file === '-' ? 'stdin' : `audit export ${file}`,
      exportSuggestion,
    ) as RecordAuditExportInput;
    // A read-log document on stdin is read as one given by path is.
    const readLogKind = orgReadDocumentKind(exportData);
    if (readLogKind !== null) {
      this.verifyReadLog([{ path: 'stdin', kind: readLogKind, value: exportData }], flags, trustAnchors, distrustedKeys);
      return;
    }
    // A page file is read as a walk above. A page that reaches here came on
    // stdin: refused by name, with verify-core's sentence, and no verdict.
    const otherExport = auditVaultExportKind(exportData);
    if (otherExport !== null) {
      this.failWith(
        ErrorCode.INVALID_EXPORT,
        NOT_A_RECORD_EXPORT[otherExport],
        ExitCode.USAGE_ERROR,
        'Save each page of the walk to its own file and give the files, or the directory that holds them, as the targets. ' +
          'Use `agledger api GET /v1/records/{id}/audit-export` to obtain one record\'s export.',
      );
    }
    if (!exportData || typeof exportData !== 'object' || !('entries' in exportData)) {
      this.failWith(
        ErrorCode.INVALID_EXPORT,
        `${file === '-' ? 'stdin' : file} is not a record's audit export (exportMetadata + entries), nor a page of a walk of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export.`,
        ExitCode.USAGE_ERROR,
        'Use `agledger api GET /v1/records/{id}/audit-export` to obtain a record\'s export, or save each page of a walk to its own file and give the files or their directory.',
      );
    }

    const publicKeys = flags.keys
      ? this.unwrapKeys(
          this.readJsonSource(
            flags.keys,
            'public keys',
            'The --keys file must be a {keyId: SPKI-DER-base64} map or the .data list from ' +
              '`agledger api GET /v1/verification-keys`.',
          ),
        )
      : undefined;

    // verify-core throws TypeError at the supplied-key boundary when the
    // file's shape is wrong (e.g. {keyId: 42}, [null], "...") or a key window
    // in it is not RFC 3339: valid JSON, a value refused. Catch it so the
    // CLI emits its structured-error envelope rather than a raw
    // exception trace; agents parsing stderr need {code, message, suggestion},
    // not a stack frame.
    let result: VerifyExportResult;
    // A permit's export also answers who asked for the action, who decided
    // and each use, read off the same verified chain.
    let permit: PermitEvidence | null = null;
    try {
      const verify = (data: RecordAuditExportInput, options: Parameters<typeof verifyAuditExport>[1]): VerifyExportResult => {
        permit = isPermitExport(data) ? verifyPermitEvidence(data, options) : null;
        return permit?.chain ?? verifyAuditExport(data, options);
      };
      result = verify(exportData, {
        publicKeys,
        requireKeyId: flags['require-key-id'],
        requireSuppliedKeys: flags['require-supplied-keys'],
        ...(trustAnchors.length > 0 ? { trustAnchors, distrustedKeys } : {}),
        agentKeys,
        federationKeys,
        allowAfterRetirement: flags['allow-after-retirement'],
        ...(expectedEntryCount !== undefined ? { expectedEntryCount } : {}),
        ...(anchorDocuments !== undefined ? { anchorDocuments } : {}),
        ...(complianceRecords !== undefined ? { complianceRecords } : {}),
        ...(asOf !== undefined ? { exportDate: asOf } : {}),
        ...(acknowledgements !== undefined ? { acknowledgements } : {}),
      });
    } catch (err) {
      if (err instanceof TypeError) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          flagWording(err.message).replace(/^verify\w+: /, ''),
          ExitCode.USAGE_ERROR,
          'The --keys file must be a {keyId: SPKI-DER-base64} map or a list of ' +
            '{keyId, publicKey, activatedAt?, retiredAt?} entries with RFC 3339 windows (the /v1/verification-keys body works as is); ' +
            'the --agent-keys file must hold agent cert key JWKs ({"kty":"AKP","alg":"ML-DSA-87","pub":"..."}, {"kty":"EC","crv":"P-384","x":"...","y":"..."}, or for a cert issued before Server 4.0.0 {"kty":"OKP","crv":"Ed25519","x":"..."}); ' +
            'a --federation-key-history file must be the peer\'s served document, unaltered, and reach the --federation-key given for its hub.',
        );
      }
      throw err;
    }
    // Findings, notes and suggestions name the flags, in JSON and text alike.
    result = resultWithFlags(result);
    // A permit's export is judged as a permit: the chain can hold while what
    // it says about the permit does not (a decision by the party that asked,
    // a use the approval did not cover), and that reads FAIL, not PASS. An
    // unmet pin stays a pin that was not met.
    const evidence = permit as PermitEvidence | null;
    if (evidence !== null) result = { ...result, verdict: evidence.verdict, valid: evidence.valid };

    if (this.isJson) {
      // verify-core's result, plus the verdict @agledger/verify reports:
      // `valid` alone is true on a run that anchored nothing.
      const { verdict, ...rest } = result;
      this.output({ verdict, ...rest, ...(evidence !== null ? { permit: permitReport(evidence) } : {}) });
    } else {
      this.renderHuman(result, agentKeys !== undefined, federationKeys !== undefined, expectedEntryCount, flags['list-anchors'], evidence?.failedChecks ?? []);
      if (evidence !== null && !this.isQuiet) process.stdout.write(permitLines(evidence).join('\n') + '\n');
    }

    this.exitForVerdict(result.verdict, trustAnchors.length > 0);
  }

  /**
   * The exit codes of @agledger/verify: 1 only for a failed verdict, 3 when
   * a pin was given and not met (nothing fails without it, nothing fails
   * with the keys an older classical pin handed over to pinned beside it, or
   * a walk holds a chain only in part), and 4 when it would be valid had the
   * checks this host refused, under algorithms this verifier supports,
   * verified (a check under a key type it cannot compute is 1). This command
   * makes no network call, so 3 here never means an auth failure and 4 never
   * means forbidden.
   */
  private exitForVerdict(verdict: Verdict, pinned: boolean): void {
    if (verdict === 'failed') this.exit(ExitCode.GENERAL_ERROR);
    if (verdict === 'unverifiable') this.exit(EXIT_UNVERIFIABLE);
    if (verdict === 'unanchored' && pinned) this.exit(EXIT_NOT_ANCHORED);
  }

  /** The read-log flags, refused by name on any other input. */
  private refuseReadLogFlags(flags: { proof?: string; leaf?: string; 'cosign-key'?: string[]; 'require-cosignature': boolean }): void {
    const given = [
      flags.proof !== undefined ? '--proof' : null,
      flags.leaf !== undefined ? '--leaf' : null,
      flags['cosign-key'] !== undefined ? '--cosign-key' : null,
      flags['require-cosignature'] ? '--require-cosignature' : null,
    ].filter((f): f is string => f !== null);
    if (given.length > 0) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        `${given.join(', ')} ${given.length === 1 ? 'applies' : 'apply'} to the org-read log: a tree head of GET /v1/audit/org-reads/checkpoints as the file.`,
        ExitCode.USAGE_ERROR,
        'Give the tree head as the file: agledger verify <checkpoint.json> --proof <proof.json> --leaf <entry.json> --keys <keys.json>.',
      );
    }
  }

  /**
   * Verify the org-read log: one tree head, an inclusion proof against it
   * (--proof, --leaf), or pages of the two listings walked together, as
   * `agledger-verify` verifies them, with the same exit codes.
   */
  private verifyReadLog(
    files: ReadLogFile[],
    flags: {
      keys?: string; proof?: string; leaf?: string; 'cosign-key'?: string[]; 'require-cosignature': boolean;
      'require-key-id'?: string; 'require-supplied-keys': boolean; 'agent-keys'?: string; 'federation-key'?: string[]; 'federation-key-history'?: string[];
      'allow-after-retirement': boolean; 'expected-entry-count'?: string; 'anchor-doc'?: string[]; acknowledgements?: string[]; 'list-anchors': boolean;
      checkpoints?: string[]; 'compliance-record'?: string[]; 'as-of'?: string;
    },
    trustAnchors: string[],
    distrustedKeys: string[],
  ): void {
    const usage = 'agledger verify <checkpoint.json> --keys <keys.json> [--proof <proof.json> [--leaf <entry.json>]], or agledger verify <org-reads.json>... <checkpoints.json>... --keys <keys.json>.';
    const stray = [
      flags['require-key-id'] !== undefined ? '--require-key-id' : null,
      flags['require-supplied-keys'] ? '--require-supplied-keys' : null,
      flags['agent-keys'] !== undefined ? '--agent-keys' : null,
      flags['federation-key'] !== undefined ? '--federation-key' : null,
      flags['federation-key-history'] !== undefined ? '--federation-key-history' : null,
      flags['allow-after-retirement'] ? '--allow-after-retirement' : null,
      flags['expected-entry-count'] !== undefined ? '--expected-entry-count' : null,
      flags['anchor-doc'] !== undefined ? '--anchor-doc' : null,
      flags.acknowledgements !== undefined ? '--acknowledgements' : null,
      flags['list-anchors'] ? '--list-anchors' : null,
      flags.checkpoints !== undefined ? '--checkpoints' : null,
      flags['compliance-record'] !== undefined ? '--compliance-record' : null,
      flags['as-of'] !== undefined ? '--as-of' : null,
    ].filter((f): f is string => f !== null);
    if (stray.length > 0) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        `${stray.join(', ')} ${stray.length === 1 ? 'does' : 'do'} not apply to the org-read log.`,
        ExitCode.USAGE_ERROR,
        'The org-read log takes --keys, --trust-anchor, --distrusted-key, --cosign-key, --require-cosignature, --proof and --leaf.',
      );
    }
    const cosignerKeys = parseCosignKeys(flags['cosign-key'] ?? []);
    if (!Array.isArray(cosignerKeys)) {
      this.failWith(ErrorCode.INVALID_FIELD, `Invalid --cosign-key ${JSON.stringify(cosignerKeys.invalid)}.`, ExitCode.USAGE_ERROR, COSIGN_KEY_SHAPE);
    }
    const anyCheckpoint = files.some((f) => f.kind === 'org-read-checkpoint' || f.kind === 'org-read-checkpoints');
    if (anyCheckpoint && flags.keys === undefined) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        'A tree head of the org-read log carries no key of its own: pass --keys with the GET /v1/verification-keys document, and pin it with --trust-anchor.',
        ExitCode.USAGE_ERROR,
        'Save `agledger api GET /v1/verification-keys` to a file and pass it as --keys.',
      );
    }
    const proofFile = files.find((f) => f.kind === 'org-read-proof');
    if (proofFile !== undefined) {
      this.failWith(
        ErrorCode.INVALID_EXPORT,
        `${proofFile.path} is an inclusion proof. Give the tree head it is for as the file and the proof with --proof.`,
        ExitCode.USAGE_ERROR,
        usage,
      );
    }
    const single = files.length === 1 && files[0]?.kind === 'org-read-checkpoint' ? files[0] : null;
    if ((flags.proof !== undefined || flags.leaf !== undefined) && single === null) {
      this.failWith(ErrorCode.INVALID_FIELD, '--proof and --leaf go with one tree head as the file.', ExitCode.USAGE_ERROR, usage);
    }
    if (flags.leaf !== undefined && flags.proof === undefined) {
      this.failWith(ErrorCode.MISSING_INPUT, '--leaf names the leaf an inclusion proof is walked from: give the proof with --proof.', ExitCode.USAGE_ERROR, usage);
    }
    const publicKeys = flags.keys === undefined
      ? undefined
      : this.readJsonSource(flags.keys, 'public keys', 'The --keys file is the GET /v1/verification-keys response, as served.') as VerifyOrgReadOptions['publicKeys'];
    const options: VerifyOrgReadOptions = {
      ...(publicKeys !== undefined ? { publicKeys } : {}),
      ...(trustAnchors.length > 0 ? { trustAnchors, distrustedKeys } : {}),
      ...(cosignerKeys.length > 0 ? { cosignerKeys } : {}),
      ...(flags['require-cosignature'] ? { requireCosignature: true } : {}),
    };
    const word = (t: string): string => readLogWording(t, flagWording);
    let kind: 'org-read-checkpoint' | 'org-read-proof' | 'org-read-log';
    let result: ReadLogResult;
    try {
      if (single !== null && flags.proof !== undefined) {
        const proof = this.readJsonSource(flags.proof, 'inclusion proof', usage);
        if (orgReadDocumentKind(proof) !== 'org-read-proof') {
          this.failWith(ErrorCode.INVALID_EXPORT, `--proof ${flags.proof} is not an inclusion proof (GET /v1/audit/org-reads/checkpoints/{id}/proof).`, ExitCode.USAGE_ERROR, usage);
        }
        const leaf = flags.leaf === undefined ? null : this.leafOf(this.readJsonSource(flags.leaf, 'leaf', usage), flags.leaf, (proof as OrgReadProofInput).leafIndex, usage);
        kind = 'org-read-proof';
        result = verifyOrgReadProof(proof as OrgReadProofInput, single.value as OrgReadCheckpointInput, leaf as Parameters<typeof verifyOrgReadProof>[2], options);
      } else if (single !== null) {
        kind = 'org-read-checkpoint';
        result = verifyOrgReadCheckpoint(single.value as OrgReadCheckpointInput, options);
      } else {
        kind = 'org-read-log';
        const entries = files.filter((f) => f.kind === 'org-read-entries' || f.kind === 'org-read-entry').map((f) => f.value);
        const checkpoints = files.filter((f) => f.kind === 'org-read-checkpoints' || f.kind === 'org-read-checkpoint').map((f) => f.value);
        result = verifyOrgReadLog(entries as Parameters<typeof verifyOrgReadLog>[0], checkpoints as Parameters<typeof verifyOrgReadLog>[1], options);
      }
    } catch (err) {
      if (err instanceof TypeError) {
        this.failWith(ErrorCode.INVALID_FIELD, word(err.message), ExitCode.USAGE_ERROR, usage);
      }
      throw err;
    }
    result = { ...readLogWithFlags(result, word), keyTrust: keyTrustWithFlags(result.keyTrust, flagWording) };
    if (this.isJson) {
      const { verdict, ...rest } = result;
      this.output({ kind, verdict, ...rest });
    } else if (!this.isQuiet) {
      this.renderReadLog(kind, result);
    }
    this.exitForVerdict(result.verdict, trustAnchors.length > 0);
  }

  /** The leaf --leaf names: one row, or the row at the proof's index on a page of them. */
  private leafOf(value: unknown, path: string, leafIndex: unknown, usage: string): unknown {
    const kind = orgReadDocumentKind(value);
    if (kind === 'org-read-entry') return value;
    if (kind === 'org-read-entries') {
      const rows: unknown[] = Array.isArray(value) ? (value as unknown[]) : (value as { data: unknown[] }).data;
      const row = rows.find((r) => ((r as { leafIndex?: unknown }).leafIndex ?? (r as { leaf_index?: unknown }).leaf_index) === leafIndex);
      if (row !== undefined) return row;
      this.failWith(ErrorCode.INVALID_EXPORT, `--leaf ${path} is a page of GET /v1/audit/org-reads with no row at leaf index ${String(leafIndex)}, the index the proof is for.`, ExitCode.USAGE_ERROR, usage);
    }
    this.failWith(ErrorCode.INVALID_EXPORT, `--leaf ${path} is not a row of GET /v1/audit/org-reads (nor a dump's org_admin_reads row), nor a page of them.`, ExitCode.USAGE_ERROR, usage);
  }

  /** The human output of a read-log run, in the words `agledger-verify` uses. */
  private renderReadLog(kind: 'org-read-checkpoint' | 'org-read-proof' | 'org-read-log', result: ReadLogResult): void {
    const out = process.stdout;
    const trust = result.keyTrust;
    const verdict = result.verdict;
    const pinNotMet = verdict === 'unanchored' && !result.valid;
    const icon = verdict === 'failed' ? 'FAIL' : verdict === 'unverifiable' ? 'COULD NOT VERIFY' : verdict === 'trusted' ? 'PASS' : pinNotMet ? 'NOT ANCHORED' : 'VERIFIED, NOT ANCHORED';
    const what = kind === 'org-read-checkpoint' ? 'Org-read tree head' : kind === 'org-read-proof' ? 'Org-read inclusion proof' : 'Org-read log';
    out.write(`${icon}  ${what}\n`);
    const mark = consequenceMark(verdict, trust, result.valid, result.uncomputable);
    if (verdict === 'unverifiable') {
      out.write(`       ${unverifiableDetail(result.uncomputable)}\n`);
    } else if (pinNotMet) {
      out.write("       The --trust-anchor you gave reaches no key that signed here. Without the pin, nothing fails. NOT a trusted verdict. Check that the pin is this Server's vault key.\n");
    } else if (verdict === 'unanchored') {
      out.write('       Nothing failed, but this is NOT a trusted verdict: no --trust-anchor was given, so the signing key was taken from --keys, which the Server serves. Re-run with --trust-anchor sha256:<hex>.\n');
    }
    const lines = kind === 'org-read-log'
      ? logLines(result as Parameters<typeof logLines>[0])
      : [...treeHeadLines((result as { checkpoint: Parameters<typeof treeHeadLines>[0] }).checkpoint), ...(kind === 'org-read-proof' ? proofLines(result as Parameters<typeof proofLines>[0]) : [])];
    for (const line of lines) out.write(`       ${line}\n`);
    if (trust.status === 'walked') {
      out.write(`       Keys: ${trust.anchoredKeyIds.length} anchored to --trust-anchor ${trust.anchors.join(', ')}${trust.unanchoredKeyIds.length > 0 ? `; not anchored: ${trust.unanchoredKeyIds.join(', ')}` : ''}.\n`);
    } else if (trust.status === 'no_anchor') {
      out.write('       Keys: not anchored (no --trust-anchor given), checked against keys nobody pinned.\n');
    } else {
      out.write(`       Keys: walked from --trust-anchor ${trust.anchors.join(', ')}; no signature verified under an anchored key.\n`);
    }
    for (const f of trust.findings) out.write(`       Key finding: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}${mark ? ` (${mark})` : ''}\n`);
    if (result.brokenAt !== undefined) {
      out.write(`       Broken at: ${result.brokenAt.code}${mark && result.brokenAt.code !== 'CHAIN_UNSUPPORTED_ALGORITHM' ? ` (${mark})` : ''}\n`);
      out.write(`       Detail: ${result.brokenAt.detail}\n`);
    }
    if (verdict === 'failed' && result.uncomputable.count > 0) out.write(`       ${uncomputableNote(result.uncomputable)}\n`);
    const rest = result.findings.filter((f) => f.detail !== result.brokenAt?.detail);
    for (const f of rest) out.write(`       Finding: ${f.code}: ${f.detail}\n`);
  }

  /** A flag's file input as read, or the usage error that says why it cannot be. */
  private loaded<T>(value: T | InputRefusal, suggestion: string): T {
    if (value !== null && typeof value === 'object' && 'code' in value && 'message' in value && !Array.isArray(value)) {
      this.failWith(ErrorCode[value.code], value.message, ExitCode.USAGE_ERROR, suggestion);
    }
    return value as T;
  }

  /**
   * Verify a walk of the bulk or schema-chain export: every chain the pages
   * hold, with the key policy and pins given, as `agledger-verify` verifies
   * one. The output names the walk's completeness, each chain's extent and
   * verdict, the findings on the pages, and the Server's own statements
   * beside the verdict; `--json` carries verify-core's result and the files
   * in walk order.
   */
  private verifyWalk(
    pages: PageFile[],
    flags: { keys?: string; 'require-key-id'?: string; 'require-supplied-keys': boolean; 'allow-after-retirement': boolean; checkpoints?: string[]; 'compliance-record'?: string[]; 'as-of'?: string; 'list-anchors': boolean },
    inputs: {
      trustAnchors: string[];
      distrustedKeys: string[];
      agentKeys: Array<AgentPublicKeyJwk | AgentKeyEntry> | undefined;
      federationKeys: FederationKeyEntry[] | undefined;
      expectedEntryCount: number | undefined;
      anchorDocuments: AnchorDocumentInput[] | undefined;
      acknowledgements: unknown[] | undefined;
    },
  ): void {
    const kind = pages[0]?.kind ?? 'bulk';
    const what = walkWhat(kind);
    // The inputs a walk does not read, refused by name before a verdict.
    if (flags['compliance-record'] !== undefined) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        '--compliance-record applies to /audit-export files only; give the record\'s GET /v1/records/{id}/audit-export document.',
        ExitCode.USAGE_ERROR,
        'Verify the record\'s audit export with --compliance-record, and the walk without it.',
      );
    }
    if (kind === 'bulk' && inputs.expectedEntryCount !== undefined) {
      this.failWith(
        ErrorCode.INVALID_FIELD,
        '--expected-entry-count holds one chain\'s length, and a walk of the bulk export holds many. It applies to a schema-chain walk and to /audit-export files: hold a record\'s chain to a count with its GET /v1/records/{id}/audit-export document.',
        ExitCode.USAGE_ERROR,
        'Drop --expected-entry-count from the walk, or verify the record\'s audit export with it.',
      );
    }
    const asOf = flags['as-of'];
    const asOfError = asOf === undefined ? null : checkAsOf(asOf);
    if (asOfError !== null) {
      this.failWith(ErrorCode.INVALID_FIELD, asOfError, ExitCode.USAGE_ERROR, 'Give the instant the last page was read, as RFC 3339, such as 2026-12-04T09:30:00Z.');
    }
    const checkpoints = flags.checkpoints === undefined ? undefined : this.loaded(loadCheckpointPages(flags.checkpoints), CHECKPOINTS_SUGGESTION);

    const publicKeys = flags.keys
      ? this.unwrapKeys(
          this.readJsonSource(
            flags.keys,
            'public keys',
            'The --keys file must be a {keyId: SPKI-DER-base64} map or the .data list from ' +
              '`agledger api GET /v1/verification-keys`.',
          ),
        )
      : undefined;
    const { trustAnchors, distrustedKeys, agentKeys, federationKeys, expectedEntryCount, anchorDocuments, acknowledgements } = inputs;
    const options = {
      publicKeys,
      requireKeyId: flags['require-key-id'],
      requireSuppliedKeys: flags['require-supplied-keys'],
      ...(trustAnchors.length > 0 ? { trustAnchors, distrustedKeys } : {}),
      agentKeys,
      federationKeys,
      allowAfterRetirement: flags['allow-after-retirement'],
      ...(asOf !== undefined ? { exportDate: asOf } : {}),
      ...(anchorDocuments !== undefined ? { anchorDocuments } : {}),
      ...(checkpoints !== undefined ? { checkpoints } : {}),
      ...(acknowledgements !== undefined ? { acknowledgements } : {}),
    };
    const texts = pages.map((p) => p.text);
    let result: WalkResult;
    try {
      result = kind === 'bulk'
        ? verifyBulkExport(texts, options)
        : verifySchemaChainExport(texts, { ...options, ...(expectedEntryCount !== undefined ? { expectedEntryCount } : {}) });
    } catch (err) {
      if (err instanceof TypeError) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          walkWording(err.message).replace(/^verify\w+: /, ''),
          ExitCode.USAGE_ERROR,
          'The --keys file must be a {keyId: SPKI-DER-base64} map or a list of {keyId, publicKey, ...} entries (the /v1/verification-keys body works as is), ' +
            'and each page file one page of the walk as the Server served it, JSON or NDJSON.',
        );
      }
      throw err;
    }
    // In walk order, when each file holds one page.
    const given = pages.map((p) => p.path);
    const files = result.walk.order.length === given.length ? result.walk.order.map((i) => given[i] ?? '') : given;
    result = walkWithFlags(result);
    const { verdict, ...rest } = result;
    if (verdict === null) {
      this.failWith(
        ErrorCode.EMPTY_WALK,
        `NO VERDICT: the walk of ${what} in ${files.length === 1 ? files[0] : `${files.length} page files`} holds no entries, so nothing was verified.`,
        ExitCode.USAGE_ERROR,
        'A query that matches no entry has nothing to verify. Check its filters (orgId, from, to), or verify a record\'s audit export.',
        // Rows that name no chain are no entry of one, and are listed here.
        rest.findings.length > 0 ? { findings: rest.findings } : undefined,
      );
    }
    if (this.isJson) {
      this.output({ verdict, ...rest, files });
    } else if (!this.isQuiet) {
      const [first, ...lines] = walkReportLines(result, files, WALK_SENTENCES, flags['list-anchors']);
      process.stdout.write(`${first}\n${lines.map((l) => `       ${l}\n`).join('')}`);
    }
    this.exitForVerdict(verdict, trustAnchors.length > 0);
  }

  /**
   * Accept the raw `GET /v1/verification-keys` response shape. That endpoint
   * returns an envelope `{ data: [{ keyId, publicKey, ... }], canonicalization, ... }`,
   * not the bare array its consumers expect, so unwrap `.data` so a file saved
   * straight from the endpoint verifies without hand-editing. A bare
   * `[{keyId, publicKey}]` list or a `{keyId: base64}` map passes through
   * untouched; verify-core then validates the shape and throws on anything else.
   */
  private unwrapKeys(raw: unknown): Record<string, string> | ReadonlyArray<SuppliedKeyEntry> {
    if (
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Array.isArray((raw as { data?: unknown }).data)
    ) {
      return (raw as { data: ReadonlyArray<SuppliedKeyEntry> }).data;
    }
    return raw as Record<string, string> | ReadonlyArray<SuppliedKeyEntry>;
  }

  /**
   * `--federation-key` values into the `[{ hubId, publicKey }]` list
   * verify-core takes, each checked here so a bad key is a usage error, not a
   * verdict. A hub named twice pins two keys.
   */
  private parseFederationKeys(values: readonly string[]): FederationKeyEntry[] {
    const out: FederationKeyEntry[] = [];
    const shape =
      'Each --federation-key is <hubId>=<key>: the peer\'s hub id, then its federation key as its operator gives it (ML-DSA-87 or ES384 as base64 SPKI DER; for a Server before 4.0.0 its Ed25519 key as base64 SPKI DER or base64 of the raw 32 bytes).';
    for (const value of values) {
      const at = value.indexOf('=');
      const hubId = at === -1 ? '' : value.slice(0, at).trim();
      const key = at === -1 ? '' : value.slice(at + 1).trim();
      if (hubId === '' || key === '') {
        this.failWith(ErrorCode.INVALID_FIELD, `Invalid --federation-key ${JSON.stringify(value)}.`, ExitCode.USAGE_ERROR, shape);
      }
      if (normalizeFederationKey(key) === null) {
        this.failWith(ErrorCode.INVALID_FIELD, `Invalid --federation-key for hub ${hubId}: the key is not a federation public key.`, ExitCode.USAGE_ERROR, shape);
      }
      out.push({ hubId, publicKey: key });
    }
    return out;
  }

  /**
   * Each `--federation-key-history` file attached to the `--federation-key`
   * entry for the hub it names, or undefined when neither flag was given. A
   * history needs a key for its hub: alone it is the peer's word.
   */
  private attachFederationKeyHistories(keys: FederationKeyEntry[], paths: readonly string[]): FederationKeyEntry[] | undefined {
    if (keys.length === 0 && paths.length === 0) return undefined;
    const out = keys.map((k) => ({ ...k }));
    for (const path of paths) {
      let doc: unknown;
      try {
        doc = JSON.parse(readFileSync(path, 'utf8'));
      } catch (err) {
        this.failWith(ErrorCode.INVALID_FIELD, `Cannot read --federation-key-history ${path}: ${(err as Error).message}`, ExitCode.USAGE_ERROR,
          'Pass the JSON the peer serves at GET /.well-known/agledger-federation-keys.json.');
      }
      const hubId = doc !== null && typeof doc === 'object' ? (doc as { hubId?: unknown }).hubId : undefined;
      if (typeof hubId !== 'string' || hubId === '') {
        this.failWith(ErrorCode.INVALID_FIELD, `--federation-key-history ${path} is not a key-history document naming its hub.`, ExitCode.USAGE_ERROR,
          'Pass the JSON the peer serves at GET /.well-known/agledger-federation-keys.json, with federation configured on the peer.');
      }
      const entry = out.find((k) => k.hubId === hubId && k.history === undefined) ?? out.find((k) => k.hubId === hubId);
      if (entry === undefined) {
        this.failWith(ErrorCode.INVALID_FIELD, `--federation-key-history ${path} is hub ${hubId}'s, and no --federation-key names that hub.`, ExitCode.USAGE_ERROR,
          'Give the key you hold for it with --federation-key <hubId>=<key> (the signingPublicKey your peer record holds, or one its operator confirmed): the history is trusted only from a key you pinned.');
      }
      if (entry.history !== undefined) out.push({ hubId, publicKey: entry.publicKey, history: doc as FederationKeyHistoryDocument });
      else entry.history = doc as FederationKeyHistoryDocument;
    }
    return out;
  }

  /**
   * A single JWK, a list of JWKs, or a `{keys: [...]}` JWK Set, as a list.
   * verify-core validates each, and reads an entry that wraps its key as
   * `{ publicKeyJwk: {...} }` (how an agent records the key it sent at cert
   * exchange) by that key.
   */
  private unwrapAgentKeys(raw: unknown): Array<AgentPublicKeyJwk | AgentKeyEntry> {
    if (Array.isArray(raw)) return raw as Array<AgentPublicKeyJwk | AgentKeyEntry>;
    if (raw && typeof raw === 'object' && Array.isArray((raw as { keys?: unknown }).keys)) {
      return (raw as { keys: Array<AgentPublicKeyJwk | AgentKeyEntry> }).keys;
    }
    return [raw as AgentPublicKeyJwk | AgentKeyEntry];
  }

  private renderHuman(
    result: VerifyExportResult,
    agentKeysGiven: boolean,
    federationKeysGiven: boolean,
    expectedEntryCount: number | undefined,
    listAnchors: boolean,
    permitFailedChecks: readonly string[] = [],
  ): void {
    if (this.isQuiet) return;

    const out = process.stdout;
    const trust = result.keyTrust;
    // PASS only when the walk from a pinned anchor verified at least one
    // signature. A chain that verifies against keys nobody pinned, or whose
    // anchors verified no signature at all, is not a clean result whatever
    // `valid` says, so it gets its own verdict word.
    const verdict = result.verdict;
    const anchored = trust.status === 'walked';
    // The same headline words as @agledger/verify and the Python agledger-verify.
    const pinNotMet = verdict === 'unanchored' && !result.valid;
    // The pin is a classical key from before the Server moved to ML-DSA, and
    // with the key it handed over to pinned as well nothing fails.
    const stalePin = pinNotMet && trust.successorPins.length > 0;
    const fromStalePin = stalePin ? ` (${FROM_STALE_PIN})` : '';
    // On an unverifiable result, a finding that is not itself a check this
    // host refused follows from one, and is marked so. With no pin this host
    // computes, the key statements this host could not check were assumed as
    // well, so the mark says the finding rests on them and claims no more.
    const statementsAssumed = result.uncomputable.assumed === 'data-and-key-statements';
    const refusedMark = statementsAssumed ? ON_UNCHECKED_STATEMENTS : FROM_REFUSED;
    const marked = (code: string): string =>
      stalePin ? fromStalePin : verdict === 'unverifiable' && code !== 'CHAIN_UNSUPPORTED_ALGORITHM' ? ` (${refusedMark})` : '';
    const icon = verdict === 'failed'
      ? 'FAIL'
      : verdict === 'unverifiable'
        ? 'COULD NOT VERIFY'
        : verdict === 'trusted' ? 'PASS' : pinNotMet ? 'NOT ANCHORED' : 'VERIFIED, NOT ANCHORED';
    out.write(`${icon}  Record: ${result.recordId}\n`);
    out.write(
      `       Entries: ${result.verifiedEntries}/${result.totalEntries} verified\n`,
    );

    if (verdict === 'failed' && permitFailedChecks.length > 0) {
      out.write(`       ${permitFailureLine(permitFailedChecks)}\n`);
    }
    if (verdict === 'unverifiable') {
      out.write(`       ${unverifiableDetail(result.uncomputable)} The first failure is shown below, and any finding that is not CHAIN_UNSUPPORTED_ALGORITHM is marked as ${statementsAssumed ? 'resting on key statements this host could not check' : 'following from those checks'}; the --json result lists each one.\n`);
    } else if (stalePin) {
      out.write(`       ${pinPredatesDetail(trust.successorPins)} The findings below follow from the old pin alone and are listed as such.\n`);
    } else if (pinNotMet) {
      out.write(
        '       The --trust-anchor you gave reaches none of the signing keys here, so every signed entry reads as ' +
          'unanchored. Without the pin, nothing fails: this is the result for an export from another Server than ' +
          'the one pinned, and equally for one re-signed wholesale under keys of its own. NOT a trusted verdict. ' +
          "Check that the pin is this Server's vault key.\n",
      );
    } else if (verdict === 'unanchored' && result.valid && result.capped.length > 0 && trust.status === 'walked') {
      out.write(`       Nothing failed, and every signature checked here verified under a key the --trust-anchor reaches, but this is NOT a trusted verdict: ${capSummary(result.capped)} Each is listed below.\n`);
    } else if (verdict === 'unanchored' && result.historySeal.unsealedKeys.length > 0) {
      out.write(
        '       Nothing failed, but this is NOT a trusted verdict: the --trust-anchor reaches an ML-DSA key, and ' +
          'entries here are signed by an Ed25519, ES256 or ES384 key that no history seal covers, so they rest on ' +
          'their classical signatures alone. Each such key is listed below with what seals it.\n',
      );
    } else if (verdict === 'unanchored') {
      out.write(
        trust.status === 'no_anchored_signature'
          ? '       Nothing failed, but this is NOT a trusted verdict: the --trust-anchor was walked, but no ' +
              'signature here verified under a key it anchors. An entry written before the install began ' +
              'signing carries no signature, and says nothing about who wrote it.\n'
          : '       Nothing failed, but this is NOT a trusted verdict: no --trust-anchor was given, so every ' +
              "signing key was taken on the word of the export itself, and a key planted on the Server " +
              'alone would verify. Ask the operator for the SPKI digest of a vault key (the ' +
              'installer prints it; signing-key-digest.js derives it from any key) and re-run with ' +
              '--trust-anchor sha256:<hex>.\n',
      );
    }
    if (anchored) {
      out.write(
        `       Keys: ${trust.anchoredKeyIds.length} anchored to --trust-anchor ${trust.anchors.join(', ')}` +
          (trust.unanchoredKeyIds.length > 0 ? `; not anchored: ${trust.unanchoredKeyIds.join(', ')}` : '') +
          (trust.undecidedKeyIds.length > 0 ? `; undecided on this host: ${trust.undecidedKeyIds.join(', ')}` : '') +
          '.\n',
      );
      if (trust.successorPins.length > 0) {
        out.write(`       Handed to: ${trust.successorPins.join(', ')} (ML-DSA, from a pinned key; a classical pin does not reach it).\n`);
      }
    } else if (trust.status === 'no_anchored_signature') {
      out.write(
        `       Keys: walked from --trust-anchor ${trust.anchors.join(', ')}; no signature verified under an anchored key` +
          (trust.undecidedKeyIds.length > 0 ? `; undecided on this host: ${trust.undecidedKeyIds.join(', ')}` : '') +
          '.\n',
      );
    } else {
      out.write('       Keys: not anchored (no --trust-anchor given), checked against keys nobody pinned.\n');
      if (trust.anchoredFrom) {
        out.write(`       The export names its Server's key as ${trust.anchoredFrom}: its own claim, not an anchor.\n`);
      }
    }
    for (const f of trust.findings) {
      out.write(`       Key finding: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}${marked(f.code)}\n`);
    }
    for (const n of trust.notes) {
      out.write(`       Key note: ${n.keyId ? `(${n.keyId}) ` : ''}${confirmBeforePinning(n.detail)}\n`);
    }

    // Agent signatures are checked only against keys the caller supplies, so
    // the lines below say exactly how many were, and the PASS line speaks for
    // the Server's signatures alone.
    out.write(`       ${entryCountLine(result.entryCount, result.totalEntries, expectedEntryCount, result.checkpointEvidence)}\n`);
    const checkpoint = checkpointLine(result.checkpointEvidence);
    if (checkpoint) out.write(`       ${checkpoint}\n`);
    if (result.receipts.present > 0) {
      out.write(`       Receipts: ${result.receipts.verified}/${result.receipts.present} verified.\n`);
    }
    for (const line of exportEvidenceLines(result, listAnchors)) out.write(`       ${line}\n`);
    for (const line of capLines(result.capped)) out.write(`       ${line}\n`);
    const peerLine = peerMessagesLine(result.federationWire, federationKeysGiven);
    if (peerLine) out.write(`       ${peerLine}\n`);
    const evidenceLine = evidenceBodiesLine(result.evidenceBinding);
    if (evidenceLine) out.write(`       ${evidenceLine}\n`);

    const { present, verified } = result.agentSignatures;
    const unchecked = present - verified;
    if (present > 0 && unchecked === 0) {
      out.write(`       Agent signatures: ${verified}/${present} re-verified offline against --agent-keys.\n`);
    } else if (present > 0 && agentKeysGiven) {
      out.write(
        `       Agent signatures: ${verified}/${present} re-verified offline; ${unchecked} name a key that is not in --agent-keys and were not checked.\n`,
      );
    } else if (present > 0) {
      out.write(
        `       Agent signatures: ${present} sealed on the chain, not checked. Pass --agent-keys with the agents' public keys to re-verify them.\n`,
      );
    }

    const { skipped, pending, batched } = result.signatureCoverage;
    if (result.valid && batched > 0) {
      out.write(`       Batched: ${batched} of ${result.totalEntries} entries are signed through a batch head, each verified by its inclusion proof.\n`);
    }
    if (result.valid && pending > 0) {
      out.write(
        `       Pending: ${pending} of ${result.totalEntries} entries were written just before this export and no signed batch head covers them yet. They are NOT verified. Export the record again and re-run.\n`,
      );
    }
    if (result.valid && skipped > 0) {
      out.write(
        `       Unsigned: ${skipped} of ${result.totalEntries} entries carry no signature (written before the install registered its first key), so they are covered by the hash chain only.\n`,
      );
    }
    for (const line of historySealLines(result.historySeal, result.totalEntries, result.valid)) out.write(`       ${line}\n`);

    if (result.valid) {
      // An entry still waiting for its batch head carries no signature yet, so
      // "every signature" would overstate what was checked.
      const every = pending > 0 ? `every Server signature the export carries (${result.verifiedEntries} of ${result.totalEntries} entries)` : 'every Server signature';
      const { unsealed } = result.historySeal;
      out.write(
        verdict === 'trusted'
          ? `       Hash chain contiguous, ${every} verified under a key linked to your trust anchor.\n`
          : unsealed > 0
            ? `       Hash chain contiguous and ${every} verifies under a key linked to your trust anchor, but ${unsealed} of ${result.totalEntries} entries rest on an Ed25519, ES256 or ES384 signature that no history seal vouches for.\n`
          : result.capped.length > 0 && trust.status === 'walked'
            ? `       Hash chain contiguous and ${every} verifies under a key linked to your trust anchor, but what is listed under "Not anchored because" holds the result at not anchored.\n`
          : trust.status === 'no_anchored_signature'
            ? '       Hash chain contiguous, but no Server signature verified under a key your trust anchor reaches.\n'
            : `       Hash chain contiguous and ${every} verifies, against keys nobody pinned.\n`,
      );
      return;
    }

    if (result.brokenAt) {
      out.write(`       Broken at position ${result.brokenAt.position}: ${result.brokenAt.code}${marked(result.brokenAt.code)}\n`);
      if (result.brokenAt.detail) {
        out.write(`       Detail: ${result.brokenAt.detail}\n`);
      }
    }
    // Beside the break named, the checks this host or build could not compute.
    if (verdict === 'failed' && result.uncomputable.count > 0) out.write(`       ${uncomputableNote(result.uncomputable)}\n`);

    const failures = result.entries.filter((e) => !e.valid);
    if (failures.length > 1) {
      out.write(
        verdict === 'unverifiable'
          ? `       ${failures.length} entries could not be checked on this host, or follow from those that could not; none was refuted.\n`
          : `       ${failures.length} entries failed verification${stalePin ? `, each of which ${FROM_STALE_PIN}` : ''}.\n`,
      );
    }
  }
}

/**
 * A permit's evidence as `--json` reports it: everything but the chain result
 * and the verdict, which are the report's own top level, with each check's
 * detail naming this command's flags.
 */
export function permitReport(permit: PermitEvidence): Omit<PermitEvidence, 'chain' | 'verdict' | 'valid'> {
  const { chain: _chain, verdict: _verdict, valid: _valid, ...report } = permit;
  return { ...report, checks: report.checks.map((c) => ({ ...c, detail: flagWording(c.detail) })) };
}

/** The line under a FAIL headline when a permit check is what failed. */
export function permitFailureLine(failedChecks: readonly string[]): string {
  const evidenceChecks = failedChecks.filter((name) => name !== 'chain_intact');
  if (evidenceChecks.length === 0) return 'The permit\'s chain does not verify, so what its entries say is not proven. The break is named below.';
  return `What the entries say about the permit does not hold: ${evidenceChecks.join(', ')} failed. Each is listed under "Permit" below.`;
}

/** The permit headline: its consistency, then its status where the export establishes one. */
function permitHeadline(permit: PermitEvidence): string {
  const overall = permit.overall === 'consistent' ? 'CONSISTENT' : permit.overall === 'inconsistent' ? 'INCONSISTENT' : 'NOT PROVEN';
  if (permit.status !== null) return `Permit: ${overall}, ${permit.status}`;
  if (permit.lastEntryStatus === null) return `Permit: ${overall}`;
  const last = permit.tail.lastPosition !== null ? ` (entry ${permit.tail.lastPosition})` : '';
  return `Permit: ${overall}, ${permit.lastEntryStatus} at the last entry this export holds${last}; a later entry is not ruled out`;
}

const CHECK_MARK = { passed: 'ok  ', failed: 'FAIL', not_established: '?   ' } as const;

/** Who wrote a permit entry, in one phrase. */
function actorPhrase(actor: PermitEvidenceActor | null): string {
  if (actor === null) return 'an actor the entry does not name';
  const who = actor.oidcSub !== null
    ? `${actor.oidcSub}${actor.oidcIss !== null ? ` (${actor.oidcIss})` : ''}`
    : `${actor.role ?? 'key'} ${actor.ownerId ?? actor.keyId ?? 'unknown'}`;
  return actor.onBehalfOf !== null ? `${who}, on behalf of ${actor.onBehalfOf.sub} (${actor.onBehalfOf.iss})` : who;
}

/**
 * The permit section of the text report: the action, who asked, who decided,
 * each use, and the named checks over the chain, with the same check names
 * as `GET /v1/records/{id}/permit-evidence`.
 */
export function permitLines(permit: PermitEvidence): string[] {
  const lines = ['', permitHeadline(permit)];
  if (permit.actionDigest !== null) lines.push(`       Action digest: ${permit.actionDigest}`);
  const requester = permit.requestedBy;
  if (requester !== null) {
    const subject = typeof requester['subject'] === 'string' ? requester['subject'] : JSON.stringify(requester);
    const issuer = typeof requester['issuer'] === 'string' ? ` (${requester['issuer']})` : '';
    lines.push(`       Requested by: ${subject}${issuer}`);
  }
  if (permit.request !== null) {
    lines.push(`       Created: ${permit.request.requestedAt ?? 'at a time the entry does not give'} by ${actorPhrase(permit.request.actor)}`);
  }
  const d = permit.decision;
  lines.push(
    d.outcome === 'none'
      ? '       Decision: none'
      : `       Decision: ${d.outcome}${d.decidedAt !== null ? ` ${d.decidedAt}` : ''} by ${actorPhrase(d.actor)}` +
          (d.statement !== null ? `: ${JSON.stringify(d.statement)}` : ''),
  );
  if (d.outcome === 'approved') {
    lines.push(`       Approval: ${d.redemptionsAllowed ?? 'an unstated number of'} use(s)${d.deadline !== null ? `, until ${d.deadline}` : ''}`);
  }
  for (const r of permit.redemptions) {
    lines.push(`       Use ${r.redemptionNumber ?? '?'}: ${r.redeemedAt ?? 'at a time the entry does not give'}, request ${r.requestId ?? 'unnamed'}`);
  }
  if (permit.revocation !== null) {
    lines.push(
      `       Revoked:${permit.revocation.revokedAt !== null ? ` ${permit.revocation.revokedAt}` : ''} by ${actorPhrase(permit.revocation.actor)}` +
        (permit.revocation.reason !== null ? `: ${JSON.stringify(permit.revocation.reason)}` : ''),
    );
  }
  if (permit.expiry !== null) {
    lines.push(`       Expired:${permit.expiry.expiredAt !== null ? ` ${permit.expiry.expiredAt}` : ''}${permit.expiry.previousStatus !== null ? ` (was ${permit.expiry.previousStatus})` : ''}`);
  }
  for (const c of permit.checks) lines.push(`       ${CHECK_MARK[c.outcome]}  ${c.name}: ${flagWording(c.detail)}`);
  for (const n of permit.notChecked) lines.push(`       --    ${n.name}: ${n.detail}`);
  return lines;
}

/**
 * The human lines on the history seal: how many entries an Ed25519, ES256 or
 * ES384 key signed sit under the seal an ML-DSA key signed at that key's
 * retirement, and each key no seal covers with what seals it. Empty when no
 * seal policy applied (no --trust-anchor, or a walk that reaches no ML-DSA key).
 */
export function historySealLines(
  seal: { sealed: number; unsealed: number; unsealedKeys: ReadonlyArray<{ keyId: string; detail: string }> },
  totalEntries: number,
  valid: boolean,
): string[] {
  const lines: string[] = [];
  if (valid && seal.sealed > 0) {
    lines.push(`Sealed: ${seal.sealed} of ${totalEntries} entries are signed by an Ed25519, ES256 or ES384 key and sit at or below their chain's tip in the history seal an ML-DSA key signed at that key's retirement.`);
  }
  for (const k of seal.unsealedKeys) lines.push(`Unsealed key ${k.keyId}: ${k.detail}`);
  return lines;
}

/**
 * The human line on the evidence bodies an `?evidence=true` export inlines,
 * or null when it carries none. Each is hashed against the evidenceHash or
 * payloadHash its entry signs; an encrypted-mode completion cannot be.
 */
export function evidenceBodiesLine(counts: { present: number; verified: number; clientHashed: number; failed: number }): string | null {
  if (counts.present === 0) return null;
  const parts = [`${counts.verified}/${counts.present} inlined evidence bodies hash (RFC 8785, SHA-256) to the hash their entry signs`];
  if (counts.failed > 0) parts.push(`${counts.failed} failed CHAIN_EVIDENCE_BINDING_MISMATCH`);
  if (counts.clientHashed > 0) {
    parts.push(`${counts.clientHashed} on an encrypted-mode completion, whose signed hash covers a cleartext the export does not carry, so not re-bound`);
  }
  return `Evidence: ${parts.join('; ')}.`;
}

/**
 * The human line on the sealed federation messages, or null when the chain
 * carries none. `failed` messages failed a check and are reported as
 * failures; the rest of the unverified ones came from a hub with no key.
 */
export function peerMessagesLine(
  wire: { present: number; verified: number; failed: number; afterRetirement: number },
  federationKeysGiven: boolean,
): string | null {
  if (wire.present === 0) return null;
  const retired =
    wire.afterRetirement > 0
      ? ` ${wire.afterRetirement} of them signed by the peer under a key it had already retired, accepted because --allow-after-retirement was given: in order when the receiver's federation.peer_revoked entry for the peer comes after them.`
      : '';
  if (wire.present === wire.verified) {
    return `Peer messages: ${wire.verified}/${wire.present} sealed federation messages re-verified under --federation-key.${retired}`;
  }
  if (!federationKeysGiven && wire.failed === 0) {
    return `Peer messages: ${wire.present} sealed on the chain, hashed and matched to their entry; the peer signatures were not checked. Pass --federation-key <hubId>=<key> for each peer to re-verify them.`;
  }
  const noKey = wire.present - wire.verified - wire.failed;
  const parts = [`${wire.verified}/${wire.present} re-verified`];
  if (wire.failed > 0) parts.push(`${wire.failed} failed CHAIN_FEDERATION_WIRE_INVALID`);
  if (noKey > 0) {
    parts.push(
      federationKeysGiven
        ? `${noKey} come from a hub with no --federation-key and were hashed and matched to their entry only`
        : `${noKey} were hashed and matched to their entry only; pass --federation-key <hubId>=<key> for each peer to re-verify them`,
    );
  }
  return `Peer messages: ${parts.join('; ')}.${retired}`;
}

/**
 * What the checkpoint the export embeds showed, or null when it embeds none.
 * The checkpoint is signed, so it holds the chain's length where the stated
 * counts cannot.
 */
export function checkpointLine(cp: VerifyExportResult['checkpointEvidence']): string | null {
  switch (cp.state) {
    case 'absent':
      return null;
    case 'verified':
      return `Checkpoint: the signed checkpoint at position ${cp.position} verified; the chain is held to it.`;
    case 'unsigned':
      return `Checkpoint: unsigned, at position ${cp.position}, written before the install began signing.`;
    case 'accounted':
      return `Checkpoint: at position ${cp.position}, signed by a key --distrusted-key sets aside; not evidence.`;
    case 'failed':
      return `Checkpoint: at position ${cp.position}, failed (see Broken at).`;
  }
}

/**
 * What the export's entry count was held to. A chain cut from the end still
 * verifies entry by entry, so the report names the stated count, if any, that
 * stood behind the number of entries it verified.
 */
export function entryCountLine(
  count: { expectedEntries: number | null; statedEntries: number | null },
  held: number | undefined,
  supplied: number | undefined,
  checkpoint: VerifyExportResult['checkpointEvidence'],
): string {
  if (supplied !== undefined) {
    return held === supplied
      ? `Entry count: held to the ${supplied} given with --expected-entry-count.`
      : `Entry count: ${held ?? 'the chain'} where --expected-entry-count gives ${supplied}.`;
  }
  // Only a signed checkpoint holds a count; the export's own expectedEntries is unsigned.
  if (checkpoint.state === 'verified' && checkpoint.position !== null && held !== undefined) {
    return held < checkpoint.position
      ? `Entry count: ${held} where the signed checkpoint at position ${checkpoint.position} anchors ${checkpoint.position}.`
      : `Entry count: at least ${checkpoint.position}, held by the signed checkpoint at position ${checkpoint.position}; ${held - checkpoint.position} here newer than it. A checkpoint is a floor: entries written after the last one here are not ruled out.`;
  }
  const hold = 'Hold it to a count you took out of band with --expected-entry-count.';
  if (count.expectedEntries !== null) {
    const unheld = checkpoint.state === 'failed' ? `the checkpoint here at position ${checkpoint.position ?? '?'} failed` : 'no signed checkpoint here holds the count';
    return held !== undefined && held < count.expectedEntries
      ? `Entry count: ${held} where the export states expectedEntries ${count.expectedEntries}, unsigned: ${unheld}.`
      : `Entry count: ${held ?? 'the chain'}; the export states expectedEntries ${count.expectedEntries}, unsigned: ${unheld}, so a chain cut from the end with it edited would pass. ${hold}`;
  }
  if (count.statedEntries !== null) {
    return held !== undefined && held < count.statedEntries
      ? `Entry count: ${held} where the export states ${count.statedEntries}; it names no checkpoint for this record yet.`
      : `Entry count: ${held ?? 'the chain'}, as the export states, unsigned; it names no checkpoint for this record yet, so a chain cut from the end with the count edited would pass. ${hold}`;
  }
  return `Entry count: the file's own; the export states no count and names no checkpoint, so a chain cut from the end would pass. ${hold}`;
}
