/**
 * The org-read log as the API serves it: a signed tree head, an inclusion
 * proof against one, or pages of the two listings. Detected by document kind
 * (verify-core's `orgReadDocumentKind`), verified by verify-core, and worded
 * as `agledger-verify` words it.
 */
import { readFileSync, statSync } from 'node:fs';
import {
  orgReadDocumentKind,
  type OrgReadCheckpointReport,
  type OrgReadCosignerKey,
  type OrgReadFinding,
  type VerifyOrgReadCheckpointResult,
  type VerifyOrgReadLogResult,
  type VerifyOrgReadProofResult,
} from '@agledger/verify-core';

export type ReadLogKind = NonNullable<ReturnType<typeof orgReadDocumentKind>>;

/** One positional file, parsed, with the read-log document it holds. */
export interface ReadLogFile {
  path: string;
  kind: ReadLogKind;
  value: unknown;
}

/**
 * The targets as read-log documents, or null when any of them is not one (a
 * directory, stdin, an NDJSON page, an /audit-export), so the other input
 * kinds are tried as before.
 */
export function readLogFiles(targets: readonly string[]): ReadLogFile[] | null {
  const out: ReadLogFile[] = [];
  for (const path of targets) {
    if (path === '-') return null;
    try {
      if (statSync(path).isDirectory()) return null;
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
      const kind = orgReadDocumentKind(value);
      if (kind === null) return null;
      out.push({ path, kind, value });
    } catch {
      return null;
    }
  }
  return out.length > 0 ? out : null;
}

export const COSIGN_KEY_SHAPE =
  'Each --cosign-key is <witnessKeyId>=<key>: the witnessKeyId the tree head carries, then the witness public key as base64 SPKI DER (Ed25519, ECDSA P-256 or P-384, or ML-DSA).';

/** `--cosign-key` values into verify-core's list, or the value that is not one. */
export function parseCosignKeys(values: readonly string[]): OrgReadCosignerKey[] | { invalid: string } {
  const out: OrgReadCosignerKey[] = [];
  for (const value of values) {
    const at = value.indexOf('=');
    const keyId = at === -1 ? '' : value.slice(0, at).trim();
    const publicKey = at === -1 ? '' : value.slice(at + 1).trim();
    if (keyId === '' || publicKey === '') return { invalid: value };
    out.push({ keyId, publicKey });
  }
  return out;
}

/** The option names verify-core's read-log prose uses, as this command's flags. */
export function readLogWording(text: string, flagWording: (t: string) => string): string {
  return flagWording(text)
    .replaceAll('(publicKeys: the /v1/verification-keys document)', '(--keys: the GET /v1/verification-keys document)')
    .replaceAll(/\bpublicKeys\b/g, '--keys')
    .replaceAll(/\bcosignerKeys\b/g, '--cosign-key')
    .replaceAll(/\brequireCosignature\b/g, '--require-cosignature');
}

/** A result with every finding's prose worded for this command's flags. */
export function readLogWithFlags<R extends { findings: OrgReadFinding[]; brokenAt?: OrgReadFinding }>(result: R, word: (t: string) => string): R {
  const finding = (f: OrgReadFinding): OrgReadFinding => ({ ...f, detail: word(f.detail) });
  return {
    ...result,
    findings: result.findings.map(finding),
    ...(result.brokenAt !== undefined ? { brokenAt: finding(result.brokenAt) } : {}),
  };
}

const STATE_WORDS: Record<OrgReadCheckpointReport['state'], string> = {
  verified: 'verified',
  unsigned: 'UNSIGNED, written before the install began signing; it holds nothing',
  failed: 'FAILED',
  not_checked: 'NOT CHECKED (this host could not compute its algorithm)',
};

/** The tree head's lines, without the headline. */
export function treeHeadLines(cp: OrgReadCheckpointReport): string[] {
  const cos = cp.cosignature;
  const cosState =
    cos.state === 'verified' ? 'verified' : cos.state === 'failed' ? 'FAILED' : cos.state === 'no_key' ? 'not checked (no --cosign-key for its witnessKeyId)' : 'NOT CHECKED';
  return [
    `Org: ${String(cp.orgId)}`,
    `Tree head: ${String(cp.id)}, size ${String(cp.treeSize)}, root ${String(cp.rootHash)}`,
    `Signature: ${STATE_WORDS[cp.state]}${cp.signingKeyId === null ? '' : ` (key ${cp.signingKeyId}${cp.signedIat === null ? '' : `, signed iat ${cp.signedIat}`})`}`,
    `Co-signature: ${cos.state === 'absent' ? 'none' : `${cosState} (witness ${String(cos.witnessKeyId)}${cos.witnessCosignedAt === null ? '' : `, co-signed ${cos.witnessCosignedAt}`})`}`,
  ];
}

/** The leaf and inclusion lines of a proof result. */
export function proofLines(result: VerifyOrgReadProofResult): string[] {
  const leaf = result.leaf;
  const sig = leaf.signature === 'verified' ? 'verified' : leaf.signature === 'unsigned' ? 'absent (written before signing began)' : leaf.signature === 'failed' ? 'FAILED' : 'NOT CHECKED';
  const from =
    leaf.source === 'envelope'
      ? `the dump row's envelope: leaf hash recomputed from its bytes, signature ${sig}, columns ${leaf.fieldsBound ? 'held to its signed claim' : 'NOT bound'}`
      : leaf.source === 'entry'
        ? 'the listing row: its leaf hash is placed in the tree, and its other columns (record, reader, time, context) are bound to nothing signed, since the listing serves no envelope'
        : 'the proof alone: its leafHash is placed in the tree, and no row was given';
  return [
    `Leaf: index ${String(leaf.leafIndex)}, hash ${String(leaf.leafHash)}, from ${from}`,
    `Inclusion: ${result.inclusion === 'included' ? "included: the audit path walks the leaf to the tree head's signed root" : 'FAILED'}`,
  ];
}

/** The lines of a walk result. */
export function logLines(result: VerifyOrgReadLogResult): string[] {
  const l = result.leaves;
  const lines = [
    `Org: ${String(result.orgId)}`,
    `Leaves: ${l.held === 0 ? 'none given' : `${l.held} held, index ${String(l.firstIndex)} to ${String(l.lastIndex)}${l.fromZero ? ' (from 0)' : ' (NOT from 0, so no root is recomputed)'}; ${l.withEnvelope} with envelope, ${l.signed} signed`}`,
    `Leaf columns: ${result.fieldsBound ? 'every leaf carried its envelope, and its columns are held to its signed claim' : 'bound to nothing signed for a listing row (the listing serves no envelope); a dump row carries one'}`,
  ];
  for (const cp of result.checkpoints) {
    lines.push(`Tree head size ${String(cp.treeSize)} ${String(cp.id)}: signature ${STATE_WORDS[cp.state]}; ${cp.leaves === 'root_recomputed' ? 'root recomputed from the leaves' : cp.leaves === 'root_mismatch' ? 'ROOT MISMATCH' : 'root not compared'}. ${cp.detail}`);
  }
  lines.push(`Held to: ${result.heldTo.by === 'signed_checkpoint' ? `signed tree head ${String(result.heldTo.checkpointId)} at size ${String(result.heldTo.treeSize)}` : 'the listing alone'}. ${result.heldTo.detail}`);
  return lines;
}

/** A result of any of the three, as the human output reads it. */
export type ReadLogResult = VerifyOrgReadCheckpointResult | VerifyOrgReadProofResult | VerifyOrgReadLogResult;
