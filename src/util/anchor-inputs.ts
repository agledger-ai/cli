/**
 * The `/audit-export` inputs `--anchor-doc` and `--compliance-record`, the
 * walk input `--as-of`, and the human lines for what an export's checkpoint
 * coverage, acknowledgements of lost history, anchors and attestations
 * showed. Read and worded as `agledger-verify` reads and words them.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  anchorObjectKeyOfPath,
  instantMs,
  readComplianceRecords,
  type AnchorDocumentInput,
  type AnchorVerdict,
  type ComplianceRecordInput,
  type VaultCheckpointsPage,
  type VerifyExportResult,
} from '@agledger/verify-core';

/** A flag value that cannot be read, and the error code that says so. */
export interface InputRefusal {
  code: 'FILE_READ_ERROR' | 'INVALID_JSON_INPUT' | 'INVALID_FIELD';
  message: string;
}

/** Every `.json` file under `dir`, in name order, depth first. */
function jsonFilesUnder(dir: string): string[] {
  const out: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...jsonFilesUnder(path));
    else if (e.isFile() && e.name.endsWith('.json')) out.push(path);
  }
  return out;
}

/**
 * Read each `--anchor-doc` path: a file is one anchor document, a directory
 * is walked for `.json` files, and the bucket key each was stored under is
 * recovered from its path (`.../vault-anchors/<instanceId>/<chainKey>/<P>.json`,
 * or `<instanceId>/<chainKey>/<P>.json` under a copy of the `vault-anchors/`
 * prefix).
 */
export function loadAnchorDocuments(paths: readonly string[]): AnchorDocumentInput[] | InputRefusal {
  const out: AnchorDocumentInput[] = [];
  for (const path of paths) {
    let files: Array<{ file: string; key: string | undefined }>;
    try {
      files = statSync(path).isDirectory()
        ? jsonFilesUnder(path).map((file) => ({ file, key: anchorObjectKeyOfPath(relative(path, file)) }))
        : [{ file: path, key: anchorObjectKeyOfPath(path) }];
    } catch (err) {
      return { code: 'FILE_READ_ERROR', message: `Cannot read --anchor-doc ${path}: ${(err as Error).message}` };
    }
    for (const { file, key } of files) {
      let text: string;
      try {
        text = readFileSync(file, 'utf-8');
      } catch (err) {
        return { code: 'FILE_READ_ERROR', message: `Cannot read --anchor-doc ${file}: ${(err as Error).message}` };
      }
      let document: unknown;
      try {
        document = JSON.parse(text);
      } catch (err) {
        return { code: 'INVALID_JSON_INPUT', message: `Cannot read --anchor-doc ${file}: ${(err as Error).message}` };
      }
      out.push({ source: file, document, ...(key !== undefined ? { objectKey: key } : {}) });
    }
  }
  return out;
}

/** Read each `--compliance-record` file: a GET response, an array of them, or the list body. */
export function loadComplianceRecords(paths: readonly string[]): ComplianceRecordInput[] | InputRefusal {
  const out: ComplianceRecordInput[] = [];
  for (const path of paths) {
    let text: string;
    try {
      text = readFileSync(path, 'utf-8');
    } catch (err) {
      return { code: 'FILE_READ_ERROR', message: `Cannot read --compliance-record ${path}: ${(err as Error).message}` };
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      return { code: 'INVALID_JSON_INPUT', message: `Cannot read --compliance-record ${path}: ${(err as Error).message}` };
    }
    try {
      out.push(...readComplianceRecords(doc));
    } catch (err) {
      return { code: 'INVALID_FIELD', message: `--compliance-record ${path}: ${(err as Error).message}` };
    }
  }
  return out;
}

/**
 * Read each `--checkpoints` file: a page of `GET /v1/audit-vault/checkpoints`
 * or a JSON array of its pages, each kept as the Server sent it.
 */
export function loadCheckpointPages(paths: readonly string[]): VaultCheckpointsPage[] | InputRefusal {
  const out: VaultCheckpointsPage[] = [];
  for (const path of paths) {
    let text: string;
    try {
      text = readFileSync(path, 'utf-8');
    } catch (err) {
      return { code: 'FILE_READ_ERROR', message: `Cannot read --checkpoints ${path}: ${(err as Error).message}` };
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      return { code: 'INVALID_JSON_INPUT', message: `Cannot read --checkpoints ${path}: ${(err as Error).message}` };
    }
    for (const page of Array.isArray(doc) ? (doc as unknown[]) : [doc]) {
      if (page === null || typeof page !== 'object' || Array.isArray(page) || !Array.isArray((page as { data?: unknown }).data)) {
        return { code: 'INVALID_FIELD', message: `--checkpoints ${path} is not a page of GET /v1/audit-vault/checkpoints ({ data: [...] }) or an array of them.` };
      }
      out.push(page as VaultCheckpointsPage);
    }
  }
  return out;
}

/** The `--as-of` refusal, or null when the value is an RFC 3339 instant. */
export function checkAsOf(value: string): string | null {
  return Number.isNaN(instantMs(value)) ? `--as-of must be an RFC 3339 instant, such as 2026-12-04T09:30:00Z (got ${value}).` : null;
}

const iso = (iat: number | null): string => (iat === null ? 'unknown' : new Date(iat * 1000).toISOString());

/** One anchor document's verdict as a line, naming its chain on a walk. */
export function verdictLine(v: AnchorVerdict, chainKey?: string | null): string {
  const at = [chainKey ?? null, v.position === null ? null : `position ${v.position}`].filter((x) => x !== null).join(' ');
  const where = at === '' ? '' : `${at}: `;
  const tag = v.kind === 'agree' ? `agree, ${v.how === 'same_bytes' ? 'same envelope' : 'same tip'}`
    : v.kind === 'disagree' ? v.code
      : v.kind === 'accounted' ? `accounted, ${v.code}`
        : `not comparable, ${v.reason}`;
  const unsigned = v.unsignedDisagreements.length > 0 ? ` Unsigned fields that differ from the signed checkpoint (listed, not judged): ${v.unsignedDisagreements.join('; ')}.` : '';
  return `  [${tag}] ${where}${v.detail}${unsigned}`;
}

function counted(c: { agree: number; disagree: number; accounted: number; notComparable: number }): string {
  return `agree ${c.agree}, disagree ${c.disagree}, accounted ${c.accounted}, not comparable ${c.notComparable}`;
}

/**
 * The lines on an export's checkpoint coverage, its acknowledgements of lost
 * history, the anchor documents given and its attestation entries, without
 * the command's indent. The same content as `agledger-verify`'s report.
 */
export function exportEvidenceLines(result: VerifyExportResult): string[] {
  const lines: string[] = [];
  const cov = result.checkpointCoverage;
  if (cov.applicability === 'applied') lines.push(`Coverage: ${cov.checked.join(', ')} held to the entries and the checkpoint.`);
  const acks = result.acknowledgedRewinds;
  if (acks.present > 0) {
    lines.push(`Lost history: ${acks.verified}/${acks.present} acknowledgement(s) verified from their own envelopes; an acknowledgement's link in the platform-ops chain is established only by a dump of that chain.`);
    lines.push(...acks.items.map((a) => `  [${a.state}] ${a.detail}`));
  }
  const anchors = result.anchors;
  if (anchors.applicability === 'skipped_no_input') {
    lines.push('Anchors: none given (--anchor-doc reads documents from the anchor bucket).');
  } else {
    const compared = anchors.counts.agree + anchors.counts.disagree + anchors.counts.accounted;
    lines.push(`Anchors: ${anchors.verdicts.length} document(s): ${counted(anchors.counts)}${compared === 0 ? '; none was compared with the chain, so this run holds nothing to the bucket' : ''}; judged through iat ${iso(anchors.judgedThroughIat)}.`);
    if (anchors.embeddedCheckpoint !== null) {
      const e = anchors.embeddedCheckpoint;
      lines.push(`  embedded checkpoint at position ${e.position}: ${e.found === 'absent' ? 'no document given holds it' : `held by ${e.source ?? 'a document'} (${e.found === 'same_bytes' ? 'same envelope' : 'same tip, re-signed'})`}${e.objectKey === null ? '' : `; the Server's unsigned hint names ${e.objectKey}`}`);
    }
    lines.push(...anchors.verdicts.map((v) => verdictLine(v)));
  }
  const att = result.attestations;
  if (att.entries.length > 0 || att.otherRecords.length > 0) {
    const held = att.entries.filter((e) => e.body === 'matched').length;
    lines.push(`Attestations: ${att.entries.length} content-bound entr${att.entries.length === 1 ? 'y' : 'ies'}, ${held} body held to its signed contentHash${att.applicability === 'skipped_no_input' ? ' (--compliance-record supplies a body)' : ''}.`);
    for (const e of att.entries) {
      lines.push(`  [${e.body}] ${e.detail}${e.serverContentBinding === null ? '' : ` The Server's own answer, unsigned and outside this verdict: contentBinding ${e.serverContentBinding}.`}`);
    }
    for (const o of att.otherRecords) lines.push(`  [other record] compliance record ${o.id} belongs to record ${o.recordId}; not judged here`);
  }
  return lines;
}
