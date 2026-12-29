/**
 * `agledger verify` on a permit's audit export: the chain result, then who
 * asked for the action, who decided and each use, read off the same entries.
 * `fixtures/permits/redeemed-export.json` is an export a Server served,
 * unmodified.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyPermitEvidence, type PermitEvidence, type RecordAuditExportInput } from '@agledger/verify-core';
import { permitFailureLine, permitLines, permitReport } from '../src/commands/verify.js';

const BIN = resolve(import.meta.dirname, '..', 'bin', 'run.js');
const FIXTURE = resolve(import.meta.dirname, 'fixtures', 'permits', 'redeemed-export.json');
const exported = (): RecordAuditExportInput => JSON.parse(readFileSync(FIXTURE, 'utf8')) as RecordAuditExportInput;

// The same permit with an approval that allows no use, every entry signed again under a key the export's
// `anchoredFrom` pins: the chain verifies and the permit does not hold.
const OVER_REDEEMED = resolve(import.meta.dirname, 'fixtures', 'permits', 'over-redeemed-resigned-export.json');
const overRedeemedPin = (): string => (JSON.parse(readFileSync(OVER_REDEEMED, 'utf8')) as RecordAuditExportInput).exportMetadata.anchoredFrom as string;
const saved = (data: unknown): string => {
  const file = join(mkdtempSync(join(tmpdir(), 'cli-permit-')), 'export.json');
  writeFileSync(file, JSON.stringify(data));
  return file;
};
// The export as it reads cut after its approval, with nothing left that states the count.
const cutAfterApproval = (): RecordAuditExportInput => {
  const cut = exported();
  cut.entries.splice(2);
  cut.exportMetadata.totalEntries = 2;
  delete (cut.exportMetadata as Record<string, unknown>)['checkpointEvidence'];
  return cut;
};

const run = (file: string, ...flags: string[]) => {
  const r = spawnSync('node', [BIN, 'verify', file, '--json', ...flags], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir(), AGLEDGER_API_KEY: '', AGLEDGER_API_URL: '' } });
  return { exitCode: r.status, report: JSON.parse((r.stdout || r.stderr).split('\n')[0] ?? '{}') as Record<string, unknown> };
};

describe('agledger verify on a permit export', () => {
  it('reports the permit beside the chain result', () => {
    const { exitCode, report } = run(FIXTURE);
    expect(exitCode).toBe(0);
    expect(report['valid']).toBe(true);
    const permit = report['permit'] as Omit<PermitEvidence, 'chain'>;
    expect(permit).toMatchObject({
      overall: 'consistent',
      lastEntryStatus: 'REDEEMED',
      requestedBy: { subject: 'user:alice@example.com' },
      decision: { outcome: 'approved', redemptionsAllowed: 1 },
    });
    expect(permit.redemptions).toHaveLength(1);
    expect(permit.checks.map((c) => [c.name, c.passed])).toEqual([
      ['chain_intact', true],
      ['decider_is_separate', true],
      ['action_digest_consistent', true],
      ['redemptions_within_approval', true],
      ['redemption_numbers_complete', true],
      ['no_redemption_after_end', true],
    ]);
    // The chain result and the verdict are the report's own top level, once.
    expect(permit).not.toHaveProperty('chain');
    expect(permit).not.toHaveProperty('verdict');
  });

  it('reads FAIL, not PASS, when a check fails on a chain that verifies under the pinned key', () => {
    const { exitCode, report } = run(OVER_REDEEMED, '--trust-anchor', overRedeemedPin());
    expect(exitCode).toBe(1);
    expect(report).toMatchObject({ verdict: 'failed', valid: false, keyTrust: { status: 'walked' } });
    expect(report['permit']).toMatchObject({ overall: 'inconsistent', failedChecks: ['redemption_numbers_complete'] });
    expect(permitFailureLine(['redemption_numbers_complete'])).toBe(
      'What the entries say about the permit does not hold: redemption_numbers_complete failed. Each is listed under "Permit" below.',
    );
  });

  it('exits 3 on an honest permit under a pin that is not its Server\'s, as on any export', () => {
    const pin = `sha256:${'0'.repeat(64)}`;
    const { exitCode, report } = run(FIXTURE, '--trust-anchor', pin);
    expect(exitCode).toBe(3);
    expect(report['verdict']).toBe('unanchored');
    const permit = report['permit'] as Omit<PermitEvidence, 'chain'>;
    expect(permit).toMatchObject({ overall: 'unproven', failedChecks: [] });
    expect(permit.checks.find((c) => c.name === 'chain_intact')).toMatchObject({ passed: false, outcome: 'not_established' });
    const lines = permitLines(verifyPermitEvidence(exported(), { trustAnchors: [pin] }) as PermitEvidence);
    expect(lines[1]).toMatch(/^Permit: NOT PROVEN, /);
    expect(lines.filter((l) => l.startsWith('       ?     chain_intact: '))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('       FAIL  '))).toHaveLength(0);
  });

  it('gives no standing status from an export nothing holds the end of', () => {
    const file = saved(cutAfterApproval());
    const { report } = run(file);
    expect(report['permit']).toMatchObject({ status: null, lastEntryStatus: 'APPROVED', tail: { pinned: false, lastPosition: 2 } });
    const shown = permitLines(verifyPermitEvidence(cutAfterApproval()) as PermitEvidence).join('\n');
    expect(shown).toContain('Permit: CONSISTENT, APPROVED at the last entry this export holds (entry 2); a later entry is not ruled out');
    expect(shown).toContain('a checkpoint shows the chain was at least that long, not that it ends there. Verify with --expected-entry-count set to the number of entries the Server reports');
    expect(shown).not.toContain('was not denied, revoked or expired');
    // The count the Server reports pins the end: the true count fails the cut export, and a count that matches gives the status.
    expect(run(file, '--expected-entry-count', '3')).toMatchObject({ exitCode: 1, report: { verdict: 'failed', permit: { status: null, lastEntryStatus: 'APPROVED', tail: { pinned: false, by: null } } } });
    expect(run(file, '--expected-entry-count', '2').report['permit']).toMatchObject({ status: 'APPROVED', tail: { pinned: true, by: 'expected_entry_count' } });
    const pinned = permitLines(verifyPermitEvidence(cutAfterApproval(), { expectedEntryCount: 2 }) as PermitEvidence);
    expect(pinned[1]).toBe('Permit: CONSISTENT, APPROVED');
    expect(pinned.join('\n')).toContain('The permit was not denied, revoked or expired.');
  });

  it('exits 1 and names the failed check when the export was changed', () => {
    const changed = exported();
    const use = changed.entries.at(-1) as { payload: Record<string, unknown> };
    use.payload = { ...use.payload, redemptionNumber: 2 };
    const file = join(mkdtempSync(join(tmpdir(), 'cli-permit-')), 'export.json');
    writeFileSync(file, JSON.stringify(changed));
    const { exitCode, report } = run(file);
    expect(exitCode).toBe(1);
    const permit = report['permit'] as Omit<PermitEvidence, 'chain'>;
    expect(permit.overall).toBe('inconsistent');
    expect(permit.checks.find((c) => c.name === 'chain_intact')?.passed).toBe(false);
  });

  it('reports no permit for an export that is not one', () => {
    const notPermit = { ...exported(), entries: [] };
    const file = join(mkdtempSync(join(tmpdir(), 'cli-permit-')), 'export.json');
    writeFileSync(file, JSON.stringify(notPermit));
    expect(run(file).report).not.toHaveProperty('permit');
  });
});

describe('the permit section of the text report', () => {
  const permit = verifyPermitEvidence(exported()) as PermitEvidence;

  it('says who asked, who decided, each use and every check', () => {
    const lines = permitLines(permit);
    expect(lines[1]).toBe('Permit: CONSISTENT, REDEEMED at the last entry this export holds (entry 3); a later entry is not ruled out');
    expect(lines).toContain(`       Action digest: ${permit.actionDigest}`);
    expect(lines).toContain('       Requested by: user:alice@example.com (https://idp.example.com)');
    expect(lines.find((l) => l.startsWith('       Decision: '))).toBe(
      `       Decision: approved ${permit.decision.decidedAt} by agent ${permit.decision.actor?.ownerId}: "ok"`,
    );
    expect(lines.find((l) => l.startsWith('       Use 1: '))).toBe(`       Use 1: ${permit.redemptions[0]?.redeemedAt}, request r1`);
    expect(lines.filter((l) => l.startsWith('       ok    '))).toHaveLength(6);
    expect(lines.filter((l) => l.startsWith('       --    ')).length).toBe(permit.notChecked.length);
  });

  it('marks a failed check, a revocation and an actor signed in through an IdP on behalf of someone', () => {
    const actor = { keyId: null, role: 'admin', ownerId: 'org-1', oidcIss: 'https://idp.example.com', oidcSub: 'carol', onBehalfOf: { iss: 'https://idp.example.com', sub: 'dave' } };
    const lines = permitLines({
      ...permit,
      overall: 'inconsistent',
      status: 'REVOKED',
      decision: { ...permit.decision, outcome: 'none', actor: null, decidedAt: null, statement: null },
      redemptions: [],
      revocation: { revokedAt: '2026-12-24T20:00:00.000Z', actor, reason: 'No longer needed' },
      checks: permit.checks.map((c, i) => (i === 1 ? { ...c, passed: false, outcome: 'failed' as const } : c)),
    });
    expect(lines[1]).toBe('Permit: INCONSISTENT, REVOKED');
    expect(lines).toContain('       Decision: none');
    expect(lines).toContain('       Revoked: 2026-12-24T20:00:00.000Z by carol (https://idp.example.com), on behalf of dave (https://idp.example.com): "No longer needed"');
    expect(lines.filter((l) => l.startsWith('       FAIL  '))).toHaveLength(1);
  });

  it('leaves the chain result out of the JSON report', () => {
    expect(Object.keys(permitReport(permit))).not.toContain('chain');
    expect(permitReport(permit).overall).toBe('consistent');
  });
});
