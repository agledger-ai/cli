import { existsSync, readFileSync } from 'node:fs';
import { Args, Flags } from '../cli/index.js';
import {
  NOT_A_RECORD_EXPORT,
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
  normalizeFederationKey,
  type AgentKeyEntry,
  type AgentPublicKeyJwk,
  type FederationKeyEntry,
  type FederationKeyHistoryDocument,
  type SuppliedKeyEntry,
  type VerifyExportResult,
  type RecordAuditExportInput,
} from '@agledger/verify-core';
import { BaseCommand, ErrorCode, ExitCode } from '../base.js';
import { embeddedAuditExportJson, looksLikeHtml } from '../util/html-export.js';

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
 * A result with its prose worded by {@link flagWording}: `brokenAt.detail`,
 * each entry's detail, and the key-trust detail and each finding, note and
 * accounted-for detail. Ids, digests and instants are data and pass through.
 */
export function resultWithFlags(result: VerifyExportResult): VerifyExportResult {
  const detail = <T extends { detail?: string }>(item: T): T =>
    item.detail === undefined ? item : { ...item, detail: flagWording(item.detail) };
  const prose = <T extends { detail: string }>(item: T): T => ({ ...item, detail: flagWording(item.detail) });
  const trust = result.keyTrust;
  return {
    ...result,
    ...(result.brokenAt ? { brokenAt: detail(result.brokenAt) } : {}),
    entries: result.entries.map(detail),
    historySeal: { ...result.historySeal, unsealedKeys: result.historySeal.unsealedKeys.map(prose) },
    keyTrust: {
      ...trust,
      detail: flagWording(trust.detail),
      findings: trust.findings.map(prose),
      notes: trust.notes.map(prose),
      accounted: trust.accounted.map(prose),
    },
  };
}

/**
 * Offline verification of a record audit export (format 2.0, COSE_Sign1).
 * Runs entirely offline: no network calls, no API key required. The
 * verification core is `@agledger/verify-core` (one dep, no network), shared
 * with the SDK, MCP server, and `@agledger/verify`; parity with the independent
 * Python port is enforced via the shared conformance corpus.
 */
export default class Verify extends BaseCommand {
  static override description =
    'Verify a record audit export offline (COSE_Sign1 envelope, RFC 9052; ML-DSA, ES384, ES256 or Ed25519).';

  static override exitCodes = [
    [0, 'verified, no failures (read the verdict: trusted with a --trust-anchor, unanchored without one)'],
    [1, 'verification FAILED: the chain or the key statements do not hold up. The only code that is evidence of tampering'],
    [2, "no verdict: the file is missing, unreadable or not one record's audit export, a flag is wrong, or this Node.js is older than 24.6.0 (RUNTIME_BELOW_FLOOR: nothing is checked)"],
    [EXIT_NOT_ANCHORED, 'NOT ANCHORED: a --trust-anchor was given and did not anchor the run (an export from another Server, or a pin from before the Server moved to ML-DSA)'],
    [EXIT_UNVERIFIABLE, 'COULD NOT VERIFY: the export was read, this host refused to compute some of its signatures under algorithms this verifier supports, and it would be valid if the checks this host refused had verified; nothing was refuted'],
  ] as const;

  static override examples = [
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex>',
    'agledger verify audit-export.json',
    'agledger verify audit-export.json --keys vault-keys.json',
    'agledger verify audit-export.json --agent-keys agent-jwks.json',
    'agledger verify audit-export.json --federation-key hub-b=MCowBQYDK2VwAyEA...',
    'agledger verify audit-export.json --trust-anchor sha256:<64 hex> --expected-entry-count 12',
    'agledger verify audit-export.json --json',
    'cat audit-export.json | agledger verify -',
  ];

  // FILE is required, but checked in run() rather than by the parser, which
  // would name the missing argument without the stdin form.
  static override usage = 'verify FILE [--trust-anchor <value>...] [--distrusted-key <value>...] [--keys <value>] [--agent-keys <value>] [--federation-key <value>...] [--federation-key-history <value>...] [--allow-after-retirement] [--expected-entry-count <value>] [--require-key-id <value>] [--require-supplied-keys] [--json] [--quiet]';

  static override args = {
    file: Args.string({
      description: 'Path to the audit export file, JSON or the HTML export (or "-" for stdin).',
    }),
  };

  static override flags = {
    json: BaseCommand.baseFlags.json,
    quiet: BaseCommand.baseFlags.quiet,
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
        'with them deleted verifies; with this flag it fails CHAIN_POSITION_GAP.',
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
    if (args.file === undefined) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        'Missing the audit export to verify.',
        ExitCode.USAGE_ERROR,
        'Pass the path to an audit-export JSON or HTML file, or `-` to read it from stdin, before or after the flags.',
      );
    }
    if (args.file !== '-' && !existsSync(args.file)) {
      this.failWith(
        ErrorCode.FILE_READ_ERROR,
        `Cannot read ${args.file}: no such file or directory.`,
        ExitCode.USAGE_ERROR,
        'Pass the path to an audit-export JSON or HTML file, or `-` to read it from stdin. ' +
          'Obtain one with `agledger api GET /v1/records/{id}/audit-export`.',
      );
    }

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

    const exportSuggestion =
      'Pass the path to an audit-export JSON or HTML file, or `-` to read it from stdin. ' +
      'Obtain one with `agledger api GET /v1/records/{id}/audit-export`.';
    let exportText = this.readTextSource(args.file, 'audit export', exportSuggestion);
    if (looksLikeHtml(exportText)) {
      try {
        exportText = embeddedAuditExportJson(exportText);
      } catch (err) {
        this.failWith(
          ErrorCode.INVALID_JSON_INPUT,
          `Cannot read audit export ${args.file === '-' ? 'stdin' : args.file}: ${(err as Error).message}.`,
          ExitCode.USAGE_ERROR,
          exportSuggestion,
        );
      }
    }
    const exportData = this.parseJsonInput(
      exportText,
      args.file === '-' ? 'stdin' : `audit export ${args.file}`,
      exportSuggestion,
    ) as RecordAuditExportInput;
    // A page of the cross-record exports holds part of each chain it touches:
    // refused by name, with verify-core's sentence, and no verdict.
    const otherExport = auditVaultExportKind(exportData);
    if (otherExport !== null) {
      this.failWith(
        ErrorCode.INVALID_EXPORT,
        NOT_A_RECORD_EXPORT[otherExport],
        ExitCode.USAGE_ERROR,
        'Use `agledger api GET /v1/records/{id}/audit-export` to obtain one record\'s export.',
      );
    }
    if (!exportData || typeof exportData !== 'object' || !('entries' in exportData)) {
      this.failWith(
        ErrorCode.INVALID_EXPORT,
        'File is not a valid audit export (expected exportMetadata + entries).',
        ExitCode.USAGE_ERROR,
        'Use `agledger api GET /v1/records/{id}/audit-export` to obtain a valid export.',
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
    try {
      result = verifyAuditExport(exportData, {
        publicKeys,
        requireKeyId: flags['require-key-id'],
        requireSuppliedKeys: flags['require-supplied-keys'],
        ...(trustAnchors.length > 0 ? { trustAnchors, distrustedKeys } : {}),
        agentKeys,
        federationKeys,
        allowAfterRetirement: flags['allow-after-retirement'],
        ...(expectedEntryCount !== undefined ? { expectedEntryCount } : {}),
      });
    } catch (err) {
      if (err instanceof TypeError) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          flagWording(err.message),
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

    if (this.isJson) {
      // verify-core's result, plus the verdict @agledger/verify reports:
      // `valid` alone is true on a run that anchored nothing.
      const { verdict, ...rest } = result;
      this.output({ verdict, ...rest });
    } else {
      this.renderHuman(result, agentKeys !== undefined, federationKeys !== undefined, expectedEntryCount);
    }

    // The exit codes of @agledger/verify: 1 only for a failed verdict, 3 when
    // a pin was given and not met (nothing fails without it, or nothing fails
    // with the keys an older classical pin handed over to pinned beside it),
    // and 4 when it would be valid had the checks this host refused, under
    // algorithms this verifier supports, verified (a check under a key type it
    // cannot compute is 1). This command makes no network call, so 3 here never means an
    // auth failure and 4 never means forbidden.
    if (result.verdict === 'failed') this.exit(ExitCode.GENERAL_ERROR);
    if (result.verdict === 'unverifiable') this.exit(EXIT_UNVERIFIABLE);
    if (result.verdict === 'unanchored' && trustAnchors.length > 0) this.exit(EXIT_NOT_ANCHORED);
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
    out.write(`       ${entryCountLine(result.entryCount, result.totalEntries, expectedEntryCount)}\n`);
    const checkpoint = checkpointLine(result.checkpointEvidence);
    if (checkpoint) out.write(`       ${checkpoint}\n`);
    if (result.receipts.present > 0) {
      out.write(`       Receipts: ${result.receipts.verified}/${result.receipts.present} verified.\n`);
    }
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
  held?: number,
  supplied?: number,
): string {
  if (supplied !== undefined) {
    return held === supplied
      ? `Entry count: held to the ${supplied} given with --expected-entry-count.`
      : `Entry count: ${held ?? 'the chain'} where --expected-entry-count gives ${supplied}.`;
  }
  if (count.expectedEntries !== null) return `Entry count: held to the checkpoint at position ${count.expectedEntries}.`;
  if (count.statedEntries !== null) {
    return `Entry count: held to the ${count.statedEntries} the export states; it names no checkpoint for this record yet.`;
  }
  return "Entry count: the file's own; the export states no count and names no checkpoint, so a chain cut from the end would pass. Hold it to a count you took out of band with --expected-entry-count.";
}
