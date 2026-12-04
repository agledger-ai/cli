/**
 * The walks of the Server's two paged cross-record exports, read from page
 * files: `GET /v1/audit-vault/export` (verified with verify-core's
 * `verifyBulkExport`) and `GET /v1/audit-vault/schema-chain/export`
 * (`verifySchemaChainExport`). A walk is every page from the first to the one
 * whose nextCursor is null, saved one page per file as JSON or NDJSON, given
 * as the files or as the directory that holds them. The files are read and
 * ordered as `agledger-verify` reads and orders them.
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
import { verdictLine } from './anchor-inputs.js';

/** One page file of a walk, and where it sorts. */
export interface PageFile {
  path: string;
  text: string;
  kind: 'bulk' | 'schema-chain';
  /** The first entry's id (bulk) or chain position (schema chain); null on a page with no entry. */
  first: string | number | null;
  /**
   * On a page with no entry, where its `nextCursor` resumes: the entry id it
   * resumes after (bulk) or the offset it resumes at (schema chain). A
   * held-back page can be empty and hand back the cursor it was sent, so it
   * sits right after the page that issued that cursor. Null when it has none.
   */
  resume: string | number | null;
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

function firstOf(kind: PageFile['kind'], row: unknown): string | number | null {
  if (!isObject(row)) return null;
  if (kind === 'bulk') return typeof row['id'] === 'string' ? row['id'].toLowerCase() : null;
  return typeof row['chainPosition'] === 'number' ? row['chainPosition'] : null;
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
    const row = (page['data'] as unknown[])[0];
    return { path, text, kind, first: firstOf(kind, row), resume: resumeOf(kind, page['nextCursor']) };
  }
  // NDJSON: a metadata line, then the entry lines.
  const meta = whole ?? firstLine(text);
  if (!isObject(meta) || meta['kind'] !== 'metadata' || !isObject(meta['chainMetadata'])) return null;
  const kind = auditVaultExportKind({ data: [], chainMetadata: meta['chainMetadata'] });
  if (kind === null) return null;
  const entryLine = text.split(/\r?\n/).find((l) => l.includes('"kind":"entry"'));
  let row: unknown;
  try {
    row = entryLine === undefined ? undefined : JSON.parse(entryLine);
  } catch {
    row = undefined;
  }
  return { path, text, kind, first: firstOf(kind, row), resume: resumeOf(kind, meta['nextCursor']) };
}

/** Where a page's `nextCursor` resumes: the entry id after which (bulk) or the offset at which (schema chain); null when it does not decode. */
function resumeOf(kind: PageFile['kind'], cursor: unknown): string | number | null {
  if (typeof cursor !== 'string' || cursor === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  if (kind === 'bulk') return typeof value['after_id'] === 'string' ? value['after_id'].toLowerCase() : null;
  return typeof value['offset'] === 'number' ? value['offset'] : null;
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The page files of a directory: every .json and .ndjson file directly in it. */
function pageFilesIn(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /\.(json|ndjson)$/i.test(f))
    .map((f) => join(dir, f))
    .filter((p) => !isDirectory(p));
}

/**
 * The pages in walk order, taken from what they hold, not from their names:
 * the bulk export is served in entry-id order and the schema chain in
 * position order. A page with no entry sits where its `nextCursor` resumes,
 * after the page that issued that cursor (a held-back page, empty, hands
 * back the cursor it was sent). A page with no entry and no cursor sorts
 * last.
 */
function ordered(pages: PageFile[]): PageFile[] | WalkRefusal {
  if (new Set(pages.map((p) => p.kind)).size > 1) {
    return {
      code: 'INVALID_EXPORT',
      message: 'The files hold pages of both GET /v1/audit-vault/export and GET /v1/audit-vault/schema-chain/export. Verify each walk on its own.',
    };
  }
  const key = (p: PageFile): { at: string | number; rank: number } | null =>
    p.first !== null ? { at: p.first, rank: 0 } : p.resume !== null ? { at: p.resume, rank: 1 } : null;
  return [...pages].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka === null || kb === null) return ka === kb ? a.path.localeCompare(b.path) : ka === null ? 1 : -1;
    if (ka.at !== kb.at) return ka.at < kb.at ? -1 : 1;
    if (ka.rank !== kb.rank) return ka.rank - kb.rank;
    return a.path.localeCompare(b.path);
  });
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
      return ordered(pages);
    }
    const page = readPageFile(target);
    return page === null ? null : [page];
  }
  const pages: PageFile[] = [];
  for (const path of targets) {
    if (path === '-') {
      return { code: 'INVALID_EXPORT', message: '`-` reads one audit export from stdin. Give the pages of a walk as files, or as the directory that holds them.' };
    }
    if (isDirectory(path)) return { code: 'INVALID_EXPORT', message: `${path} is a directory. Give the page files of one walk, or the one directory that holds them.` };
    if (!existsSync(path)) return { code: 'FILE_READ_ERROR', message: `Cannot read ${path}: no such file or directory.` };
    const page = readPageFile(path);
    if (page === null) {
      return {
        code: 'INVALID_EXPORT',
        message: `${path} is not a page of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export. Several targets are read as the pages of one walk.`,
      };
    }
    pages.push(page);
  }
  return ordered(pages);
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
function walkAnchorLines(anchors: WalkAnchorsReport): string[] {
  if (anchors.applicability === 'skipped_no_input') return ['Anchors: none given (--anchor-doc reads documents from the anchor bucket).'];
  const c = anchors.counts;
  const compared = c.agree + c.disagree + c.accounted;
  return [
    `Anchors: ${anchors.verdicts.length} document(s): agree ${c.agree}, disagree ${c.disagree}, accounted ${c.accounted}, not comparable ${c.notComparable}${compared === 0 ? '; none was compared with a chain, so this run holds nothing to the bucket' : ''}.`,
    anchors.judgedThroughIat === null
      ? '  Judged through: no page states its read time and none was given; an anchor at or below a chain\'s last entry held is judged, one above it is listed (give --as-of, the time the last page was read, to judge it).'
      : `  Judged through: iat ${anchors.judgedThroughIat} (${new Date(anchors.judgedThroughIat * 1000).toISOString()}), from ${judgedThroughFrom(anchors.judgedThroughSource)}.`,
    `  Lost history: ${anchors.acknowledgements.detail}`,
    ...anchors.verdicts.map((v) => verdictLine(v, v.chainKey)),
  ];
}

function judgedThroughFrom(source: WalkAnchorsReport['judgedThroughSource']): string {
  return source === 'pages' ? 'the latest page\'s own read time (exportMetadata.exportDate), less one second'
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
export function walkReportLines(result: WalkResult, files: readonly string[], sentences: VerdictSentences): string[] {
  const keyTrust = result.keyTrust;
  if (result.verdict === null || keyTrust === null) return [];
  const label = result.kind === 'bulk' ? 'Bulk export walk' : 'Schema-chain export walk';
  const mark = sentences.mark({ verdict: result.verdict, valid: result.valid, uncomputable: result.uncomputable, keyTrust });
  const marked = (code: string): string => (mark !== '' && code !== 'CHAIN_UNSUPPORTED_ALGORITHM' ? ` (${mark})` : '');
  const lines: string[] = [];
  lines.push(`${walkIcon(result)}  ${label}: ${result.walk.pages} page${result.walk.pages === 1 ? '' : 's'} in ${files.length} file${files.length === 1 ? '' : 's'}, ordered by their first entry`);
  lines.push(walkVerdictSentence(result, keyTrust, sentences));
  if (result.brokenAt !== undefined) {
    const b = result.brokenAt;
    lines.push(`Broken at: ${b.code}, ${b.chainKey === null ? 'on the pages' : `${b.chainKey} position ${b.position}`}${marked(b.code)}`);
    if (b.detail) lines.push(`Detail: ${b.detail}`);
  }
  lines.push(`Walk: ${result.walk.complete ? 'complete, from its first page to the one whose nextCursor is null.' : 'NOT established as complete:'}`);
  for (const reason of result.walk.incomplete) lines.push(`  - ${reason}`);
  for (const note of result.walk.notes) lines.push(`  Note: ${note}`);
  lines.push(`Entries: ${result.verifiedEntries}/${result.totalEntries} verified`);
  if (result.kind === 'schema-chain') {
    lines.push(`Schema chain: ${result.orgId === null ? 'the Server-wide registrations' : `org ${result.orgId}`} (${result.orgIdSource === 'signed' ? 'the org id the entries sign' : 'as the pages state it; no entry signs one'}), checkpoint key ${result.checkpointKey}`);
  }
  lines.push(`Chains: ${chainsSummary(result.chains)}`);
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
  lines.push(...walkAnchorLines(result.anchors));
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
  const projections = result.unsignedProjectionFields.filter((f) => f !== 'evidence');
  if (projections.length > 0) {
    lines.push(`Note: ${projections.length} unsigned display projection field(s) (${projections.join(', ')}) are NOT signature-covered; attribution is the signed actorId/actorOwnerId of each entry.`);
  }
  return lines;
}
