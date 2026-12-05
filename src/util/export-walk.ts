/**
 * The walks of the Server's two paged cross-record exports, read from page
 * files: `GET /v1/audit-vault/export` (verified with verify-core's
 * `verifyBulkExport`) and `GET /v1/audit-vault/schema-chain/export`
 * (`verifySchemaChainExport`). A walk is the pages of one query, the last with
 * a null nextCursor, saved one page per file as JSON or NDJSON, given as the
 * files or as the directory that holds them, in any order: verify-core puts
 * them in walk order by what they hold (`walk.order`). The files are read as
 * `agledger-verify` reads them.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  auditVaultExportKind,
  type ExportChainResult,
  type KeyTrustReport,
  type VerifyBulkExportResult,
  type VerifySchemaChainExportResult,
  type WalkAnchorsReport,
} from '@agledger/verify-core';
import { anchorVerdictLines, capLines, capSummary } from './anchor-inputs.js';

/** One page file of a walk. */
export interface PageFile {
  path: string;
  text: string;
  kind: 'bulk' | 'schema-chain';
}

/** Why the targets cannot be read as one walk, and the error code that says so. */
export interface WalkRefusal {
  code: 'FILE_READ_ERROR' | 'INVALID_EXPORT';
  message: string;
}

export type WalkResult = VerifyBulkExportResult | VerifySchemaChainExportResult;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The first non-empty line of a text, parsed, or undefined. */
function firstLine(text: string): unknown {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '');
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** A page file's kind and first entry, or null when the text is no export page. */
function readPageFile(path: string): PageFile | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
  let whole: unknown;
  try {
    whole = JSON.parse(text);
  } catch {
    whole = undefined;
  }
  if (whole !== undefined && !(isObject(whole) && whole['kind'] === 'metadata')) {
    const page: unknown = Array.isArray(whole) ? (whole as unknown[])[0] : whole;
    const kind = auditVaultExportKind(page);
    if (kind === null || !isObject(page)) return null;
    return { path, text, kind };
  }
  // NDJSON: a metadata line, then the entry lines.
  const meta = whole ?? firstLine(text);
  if (!isObject(meta) || meta['kind'] !== 'metadata' || !isObject(meta['chainMetadata'])) return null;
  const kind = auditVaultExportKind({ data: [], chainMetadata: meta['chainMetadata'] });
  if (kind === null) return null;
  return { path, text, kind };
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The page files of a directory: every .json and .ndjson file directly in it, by name. */
function pageFilesIn(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /\.(json|ndjson)$/i.test(f))
    .sort()
    .map((f) => join(dir, f))
    .filter((p) => !isDirectory(p));
}

/** The pages as given, or the refusal when they are pages of two different exports. */
function oneKind(pages: PageFile[]): PageFile[] | WalkRefusal {
  if (new Set(pages.map((p) => p.kind)).size > 1) {
    return {
      code: 'INVALID_EXPORT',
      message: 'The files hold pages of both GET /v1/audit-vault/export and GET /v1/audit-vault/schema-chain/export. Verify each walk on its own.',
    };
  }
  return pages;
}

/** What a target that is no walk page is, for the line that refuses it. */
function targetKind(path: string): string {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return 'not JSON or NDJSON';
  }
  if (isObject(doc) && isObject(doc['exportMetadata']) && Array.isArray(doc['entries'])) return 'a record export (GET /v1/records/{id}/audit-export), verified on its own';
  return 'not a page of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export';
}

/**
 * The page files the targets name, when they name a walk: more than one file,
 * a file that holds an export page, or a directory of page files. Null when
 * the single target is anything else (an /audit-export file, stdin, a missing
 * path, a directory that holds no page), and a refusal when the targets name a
 * walk that cannot be read as one.
 */
export function exportWalkFiles(targets: readonly string[]): PageFile[] | WalkRefusal | null {
  const [target] = targets;
  if (targets.length === 1 && target !== undefined) {
    if (target === '-') return null;
    if (isDirectory(target)) {
      const read = pageFilesIn(target).map(readPageFile);
      const pages = read.filter((p): p is PageFile => p !== null);
      if (pages.length === 0) return null;
      if (pages.length < read.length) {
        return {
          code: 'INVALID_EXPORT',
          message: `${target} holds export page files and ${read.length - pages.length} .json or .ndjson file(s) that are not pages of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export. Give a directory that holds one walk's pages and nothing else.`,
        };
      }
      return oneKind(pages);
    }
    const page = readPageFile(target);
    return page === null ? null : [page];
  }
  const pages: PageFile[] = [];
  const missing: string[] = [];
  const refused: Array<{ path: string; what: string }> = [];
  for (const path of targets) {
    if (path === '-') {
      refused.push({ path, what: 'stdin, which reads one audit export: give the pages of a walk as files, or as the directory that holds them' });
      continue;
    }
    if (isDirectory(path)) {
      refused.push({ path, what: 'a directory: a directory of one walk\'s pages is given on its own' });
      continue;
    }
    if (!existsSync(path)) {
      missing.push(path);
      continue;
    }
    const page = readPageFile(path);
    if (page === null) refused.push({ path, what: targetKind(path) });
    else pages.push(page);
  }
  if (missing.length === 0 && refused.length === 0) return oneKind(pages);
  const bad = missing.length + refused.length;
  const lines = [
    pages.length > 0
      ? `Several targets are read as the pages of one walk of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export, and ${bad} of the ${targets.length} given ${bad === 1 ? 'is not one' : 'are not'}.`
      : 'Each of these targets is verified on its own: run agledger verify once for each record export or walk. Several targets are read only as the pages of one walk.',
    ...refused.map((r) => `  ${r.path}: ${r.what}`),
    ...missing.map((m) => `  ${m}: no such file or directory`),
  ];
  return { code: missing.length > 0 && refused.length === 0 && pages.length > 0 ? 'FILE_READ_ERROR' : 'INVALID_EXPORT', message: lines.join('\n') };
}

/** The export a walk is of, as the report names it. */
export function walkWhat(kind: PageFile['kind']): string {
  return kind === 'bulk' ? 'the bulk export (GET /v1/audit-vault/export)' : 'the schema-chain export (GET /v1/audit-vault/schema-chain/export)';
}

/** At most this many chains are listed by name in the text output; --json lists every one. */
const LISTED = 20;

/** The chain whose verdict the walk's is. */
function representative(result: WalkResult): ExportChainResult | undefined {
  return result.chains.find((c) => c.result.verdict === result.verdict) ?? result.chains[0];
}

function verdictWord(v: string): string {
  return v === 'unanchored' ? 'NOT ANCHORED' : v === 'unverifiable' ? 'COULD NOT VERIFY' : v === 'failed' ? 'FAILED' : 'trusted';
}

/** The headline word of a walk, as `agledger-verify` prints it. */
export function walkIcon(result: WalkResult): string {
  const v = result.verdict;
  if (v === 'failed') return 'FAIL';
  if (v === 'unverifiable') return 'COULD NOT VERIFY';
  if (v === 'trusted') return 'PASS';
  return result.valid ? 'VERIFIED, NOT ANCHORED' : 'NOT ANCHORED';
}

/**
 * For a walk that passed under a pin its keys answer to and reads not
 * anchored only because of what it holds of some chains (a chain held in
 * part, or one with no signature of its own verified yet), the sentence that
 * says so. Null for every other result.
 */
function walkSlicesOnly(result: WalkResult): string | null {
  if (result.verdict !== 'unanchored' || !result.valid || result.keyTrust?.status !== 'walked') return null;
  // What holds the whole walk is said first, by the cap sentence.
  if (result.capped.length > 0) return null;
  const below = result.chains.filter((c) => c.result.verdict !== 'trusted');
  const part = below.filter((c) => c.extent === 'slice').length;
  const unsigned = below.filter((c) => c.extent === 'whole' && c.result.keyTrust.status === 'no_anchored_signature').length;
  if (part + unsigned !== below.length) return null;
  const why = [
    part > 0 ? `${part} held only in part` : null,
    unsigned > 0 ? `${unsigned} with no signature of ${unsigned === 1 ? 'its' : 'their'} own verified (each entry waiting for its batch head, or written before the install began signing)` : null,
  ].filter((x) => x !== null).join(', and ');
  return `Nothing failed, and every signature checked here verified under a key the --trust-anchor reaches, but this is NOT a trusted verdict: ${below.length} of the walk's ${result.chains.length} chains ${below.length === 1 ? 'reads' : 'read'} as not anchored, ${why}. Each is listed below with why.`;
}

/** The sentence under the headline: what the verdict rests on, and what to do. */
function walkVerdictSentence(result: WalkResult, keyTrust: KeyTrustReport, sentences: VerdictSentences): string {
  const slices = walkSlicesOnly(result);
  if (slices !== null) return slices;
  const v = result.verdict;
  if (v === 'failed') return 'Verification FAILED: a chain, or the pages themselves, do not hold up. "Broken at" names the first failure that is not a check this host could not compute.';
  if (v === 'unverifiable') return sentences.unverifiable(result.uncomputable);
  if (v === 'trusted') return 'Nothing failed, and every Server signature was checked under a key the signed key statements link to a --trust-anchor you gave.';
  const unsealed = representative(result)?.result.historySeal.unsealedKeys.length ?? 0;
  if (result.valid && result.capped.length > 0 && keyTrust.status === 'walked') {
    return `Nothing failed, and every signature checked here verified under a key the --trust-anchor reaches, but this is NOT a trusted verdict: ${capSummary(result.capped)} Each is listed below with why.`;
  }
  if (!result.valid && keyTrust.successorPins.length > 0) return sentences.stalePin(keyTrust.successorPins);
  if (!result.valid) {
    return 'The --trust-anchor you gave reaches none of the signing keys here, so every signed entry reads as unanchored. Without the pin, nothing fails: this is the result for a walk from another Server than the one pinned, and equally for one re-signed wholesale under keys of its own. NOT a trusted verdict. Check that the pin is this Server\'s vault key.';
  }
  if (unsealed > 0) {
    return 'Nothing failed, but this is NOT a trusted verdict: the --trust-anchor reaches an ML-DSA key, and entries here are signed by an Ed25519, ES256 or ES384 key that no history seal covers, so they rest on their classical signatures alone. Each chain is listed below with why.';
  }
  if (keyTrust.status === 'no_anchored_signature') {
    return 'Nothing failed, but this is NOT a trusted verdict: the --trust-anchor was walked, but no signature here verified under a key it anchors. An entry written before the install began signing carries no signature, and says nothing about who wrote it.';
  }
  return 'Nothing failed, but this is NOT a trusted verdict: no --trust-anchor was given, so every signing key was taken on the word of the pages themselves, and a key planted on the Server alone would verify. Ask the operator for the SPKI digest of a vault key (the installer prints it; signing-key-digest.js derives it from any key) and re-run with --trust-anchor sha256:<hex>.';
}

/** The sentences the command words from verify-core, passed in so both reports share them. */
export interface VerdictSentences {
  unverifiable: (uncomputable: WalkResult['uncomputable']) => string;
  stalePin: (successorPins: readonly string[]) => string;
  /** The mark beside a finding that is not one on its own, or the empty string. */
  mark: (result: Pick<WalkResult, 'verdict' | 'valid' | 'uncomputable'> & { keyTrust: KeyTrustReport }) => string;
  /** A key note's detail, with the confirm-with-the-operator sentence added where it names a key to pin. */
  note: (detail: string) => string;
}

function chainsSummary(chains: readonly ExportChainResult[]): string {
  const by = new Map<string, number>();
  for (const c of chains) by.set(c.result.verdict, (by.get(c.result.verdict) ?? 0) + 1);
  const slices = chains.filter((c) => c.extent === 'slice').length;
  const verdicts = ['trusted', 'unanchored', 'unverifiable', 'failed'].filter((v) => by.has(v)).map((v) => `${by.get(v)} ${v}`).join(', ');
  return `${chains.length} (${chains.length - slices} whole, ${slices} held in part): ${verdicts}`;
}

function endsSummary(chains: readonly ExportChainResult[]): string {
  const signed = chains.filter((c) => c.heldTo.by === 'signed_checkpoint').length;
  const listed = chains.reduce((sum, c) => sum + c.heldTo.checkpoints.length, 0);
  return `each verified through the last position the walk holds; ${signed} of ${chains.length} held there by a signed checkpoint, ${chains.length - signed} by the page content${listed > 0 ? ` (${listed} listed checkpoint${listed === 1 ? '' : 's'} compared)` : ' (--checkpoints holds a chain\'s end to a signed checkpoint)'}`;
}

/** Whether the walk's set of chains was held to anything signed. */
function chainSetSummary(set: VerifyBulkExportResult['chainSet']): string {
  const head = set.state === 'held_to_listing' && set.missing.length > 0
    ? `${set.missing.length} chain(s) a signed checkpoint inside the walk's query names are not in the walk (see page findings). `
    : set.state === 'undecided'
      ? `NOT established: ${set.undecided.length} chain(s) the walk holds no entry of could not be placed inside or outside its query. `
      : '';
  return `${head}${set.detail}`;
}

function querySummary(filter: VerifyBulkExportResult['query']['filter']): string {
  if (filter === null) return 'unknown';
  return [
    filter.from !== null ? `from ${filter.from}` : null,
    filter.to !== null ? `to ${filter.to}` : 'no to bound',
    filter.recordId !== null ? `recordId ${filter.recordId}` : null,
    filter.agentId !== null ? `agentId ${filter.agentId}` : null,
  ].filter((x) => x !== null).join(', ');
}

/** The anchor lines of a walk: the documents given, the read time they were judged through, and where acknowledgements came from. */
function walkAnchorLines(anchors: WalkAnchorsReport, listAll: boolean): string[] {
  if (anchors.applicability === 'skipped_no_input') return ['Anchors: none given (--anchor-doc reads documents from the anchor bucket).'];
  const c = anchors.counts;
  const compared = c.agree + c.disagree + c.accounted;
  return [
    `Anchors: ${anchors.verdicts.length} document(s): agree ${c.agree}, disagree ${c.disagree}, accounted ${c.accounted}, not comparable ${c.notComparable}${compared === 0 ? '; none was compared with a chain, so this run holds nothing to the bucket' : ''}.`,
    anchors.judgedThroughIat === null
      ? '  Judged through: no page states its read time and none was given; an anchor at or below a chain\'s last entry held is judged, one above it is listed (give --as-of, the time the last page was read, to judge it).'
      : `  Judged through: iat ${anchors.judgedThroughIat} (${new Date(anchors.judgedThroughIat * 1000).toISOString()}), from ${judgedThroughFrom(anchors.judgedThroughSource)}.`,
    `  Lost history: ${anchors.acknowledgements.detail}`,
    ...anchorVerdictLines(anchors.verdicts, listAll),
  ];
}

function judgedThroughFrom(source: WalkAnchorsReport['judgedThroughSource']): string {
  return source === 'pages' ? 'the latest page\'s own read time (exportMetadata.exportDate), less one second; it is unsigned, so an anchor above a chain\'s last entry set aside on it holds the walk at not anchored until --as-of is given'
    : source === 'exportDate' ? '--as-of, less one second'
      : 'the checkpoint block';
}

function readTimeSummary(result: WalkResult): string {
  const t = result.readTime;
  if (t.exportDate === null) return 'none: no page states its read time (exportMetadata.exportDate) and --as-of was not given';
  const from = t.source === 'pages' ? 'each page read at its own exportMetadata.exportDate'
    : t.source === 'option' ? 'given with --as-of, for pages that state no read time'
      : t.source === 'checkpoint_evidence' ? 'the latest checkpointEvidence.evidenceReadAt the pages state, for pages that state no read time'
        : 'pages that state their read time read at it, and the rest dated by --as-of or the checkpoint block';
  return `${t.exportDate} (latest), ${from}`;
}

function serverStatement(result: WalkResult): string {
  if (result.kind === 'bulk') {
    const s = result.serverStatement.hashChainValid;
    const bad = s.filter((v) => v === false).length;
    return `hashChainValid ${bad === 0 ? 'true' : 'false'} on ${bad === 0 ? `all ${s.length}` : `${bad} of ${s.length}`} page${s.length === 1 ? '' : 's'}`;
  }
  const s = result.serverStatement;
  return `chainIntegrity ${String(s.chainIntegrity)}${s.chainIntegrityReason !== null ? ` (${s.chainIntegrityReason}${s.brokenAtPosition !== null ? ` at ${s.brokenAtPosition}` : ''})` : ''}, total ${String(s.total)}`;
}

/**
 * The human output of a walk with a verdict, one line per element, without
 * the command's indent: the headline, what the verdict rests on, the walk's
 * completeness, its chains and the findings on its pages, and the Server's
 * own statements beside the verdict. The same sections as `agledger-verify`'s
 * report of a walk.
 */
export function walkReportLines(result: WalkResult, files: readonly string[], sentences: VerdictSentences, listAll = false): string[] {
  const keyTrust = result.keyTrust;
  if (result.verdict === null || keyTrust === null) return [];
  const label = result.kind === 'bulk' ? 'Bulk export walk' : 'Schema-chain export walk';
  const mark = sentences.mark({ verdict: result.verdict, valid: result.valid, uncomputable: result.uncomputable, keyTrust });
  const marked = (code: string): string => (mark !== '' && code !== 'CHAIN_UNSUPPORTED_ALGORITHM' ? ` (${mark})` : '');
  const lines: string[] = [];
  lines.push(`${walkIcon(result)}  ${label}: ${result.walk.pages} page${result.walk.pages === 1 ? '' : 's'} in ${files.length} file${files.length === 1 ? '' : 's'}, put in walk order by what they hold`);
  lines.push(walkVerdictSentence(result, keyTrust, sentences));
  if (result.brokenAt !== undefined) {
    const b = result.brokenAt;
    lines.push(`Broken at: ${b.code}, ${b.chainKey === null ? 'on the pages' : `${b.chainKey} position ${b.position}`}${marked(b.code)}`);
    if (b.detail) lines.push(`Detail: ${b.detail}`);
  }
  lines.push(
    result.walk.endsAtNullCursor
      ? `Walk: ${result.walk.cursors === 'all' ? 'ends at a null nextCursor, and the pages link by their cursors: the first was requested with none, each later one with the nextCursor of the page before it. The cursors are unsigned; a page removed with every cursor rewritten to hide it shows where something signed names what it held.' : 'ends at a null nextCursor, and nothing in the pages shows one missing. The pages state no cursor they were requested with (a Server before 4.0.0), so a page missing before or between them shows only where something signed names what it held.'}`
      : 'Walk: does NOT end at a null nextCursor, or shows a page missing; it reads not anchored at best:',
  );
  for (const reason of result.walk.incomplete) lines.push(`  - ${reason}`);
  for (const note of result.walk.notes) lines.push(`  Note: ${note}`);
  lines.push(`Entries: ${result.verifiedEntries}/${result.totalEntries} verified`);
  if (result.kind === 'schema-chain') {
    lines.push(`Schema chain: ${result.orgId === null ? 'the Server-wide registrations' : `org ${result.orgId}`} (${result.orgIdSource === 'signed' ? 'the org id the entries sign' : 'as the pages state it; no entry signs one'}), checkpoint key ${result.checkpointKey}`);
  }
  lines.push(`Chains: ${chainsSummary(result.chains)}`);
  if (result.kind === 'bulk') lines.push(`Chain set: ${chainSetSummary(result.chainSet)}`);
  lines.push(`Chain ends: ${endsSummary(result.chains)}`);
  if (result.kind === 'bulk') {
    const q = result.query;
    lines.push(`Query: ${q.established ? `${querySummary(q.filter)}, established by ${q.source === 'query_hash' ? 'the pages\' queryHash' : 'the walk\'s cursors'}` : `NOT established. ${q.detail}`}`);
  }
  lines.push(`Read time: ${readTimeSummary(result)}`);
  if (result.readTime.detail !== null) lines.push(`  ${result.readTime.detail}`);
  if (keyTrust.status === 'walked') {
    lines.push(
      `Keys: ${keyTrust.anchoredKeyIds.length} anchored to --trust-anchor ${keyTrust.anchors.join(', ')}` +
        (keyTrust.unanchoredKeyIds.length > 0 ? `; not anchored: ${keyTrust.unanchoredKeyIds.join(', ')}` : '') +
        (keyTrust.undecidedKeyIds.length > 0 ? `; undecided on this host: ${keyTrust.undecidedKeyIds.join(', ')}` : '') +
        '.',
    );
    if (keyTrust.successorPins.length > 0) lines.push(`Handed to: ${keyTrust.successorPins.join(', ')} (ML-DSA, from a pinned key; a classical pin does not reach it).`);
  } else if (keyTrust.status === 'no_anchored_signature') {
    lines.push(`Keys: walked from --trust-anchor ${keyTrust.anchors.join(', ')}; no signature verified under an anchored key.`);
  } else {
    lines.push('Keys: not anchored (no --trust-anchor given), checked against keys nobody pinned.');
  }
  for (const f of keyTrust.findings) lines.push(`Key finding: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}${marked(f.code)}`);
  for (const n of keyTrust.notes) lines.push(`Key note: ${n.keyId ? `(${n.keyId}) ` : ''}${sentences.note(n.detail)}`);
  lines.push(...walkAnchorLines(result.anchors, listAll));
  lines.push(...capLines(result.capped));
  lines.push(`Page findings: ${result.findings.length}`);
  for (const f of result.findings) lines.push(`  ${f.code}${f.page === 0 ? '' : ` on page ${f.page}`}: ${f.detail}`);
  // Every chain reads not anchored without a pin, as the headline says; the
  // list names the chains that read worse than the walk's keys explain.
  const listed = result.chains.filter((c) => c.result.verdict === 'failed' || c.result.verdict === 'unverifiable' || c.extent === 'slice'
    || (c.result.verdict === 'unanchored' && keyTrust.status !== 'no_anchor'));
  if (listed.length > 0) {
    lines.push(`Chains listed: ${listed.length} (failed, could not verify, held in part, or not anchored under the pin)`);
    for (const c of listed.slice(0, LISTED)) {
      const b = c.result.brokenAt;
      const why = b !== undefined ? `${b.code} at position ${b.position}: ${b.detail ?? ''}` : c.sliceReason ?? c.result.keyTrust.detail;
      lines.push(`  ${c.chainKey} positions ${c.firstPosition}-${c.lastPosition}, ${c.extent === 'slice' ? 'held in part' : 'whole'}, ${verdictWord(c.result.verdict)}: ${why}`);
    }
    if (listed.length > LISTED) lines.push(`  ... and ${listed.length - LISTED} more not shown (--json lists every chain)`);
  }
  lines.push(`Server statement: ${serverStatement(result)} (unsigned; read beside the verdict, not as part of it)`);
  const projections = result.unsignedProjectionFields.filter((f) => f !== 'evidence' && !f.startsWith('payload.'));
  if (projections.length > 0) {
    lines.push(`Note: ${projections.length} unsigned display projection field(s) (${projections.join(', ')}) are NOT signature-covered; attribution is the signed actorId/actorOwnerId of each entry.`);
  }
  const payload = result.unsignedProjectionFields.filter((f) => f.startsWith('payload.'));
  if (payload.length > 0) {
    lines.push(`Note: ${payload.length} payload field(s) (${payload.join(', ')}) are written by the Server beside the signed statement and NOT signature-covered: a change to one is not detected. Every other payload field is held to the signed statement.`);
  }
  return lines;
}
