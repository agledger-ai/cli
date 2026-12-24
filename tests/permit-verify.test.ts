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
import { permitLines, permitReport } from '../src/commands/verify.js';

const BIN = resolve(import.meta.dirname, '..', 'bin', 'run.js');
const FIXTURE = resolve(import.meta.dirname, 'fixtures', 'permits', 'redeemed-export.json');
const exported = (): RecordAuditExportInput => JSON.parse(readFileSync(FIXTURE, 'utf8')) as RecordAuditExportInput;

const run = (file: string) => {
  const r = spawnSync('node', [BIN, 'verify', file, '--json'], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir(), AGLEDGER_API_KEY: '', AGLEDGER_API_URL: '' } });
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
      status: 'REDEEMED',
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
    // The chain result is the report's own top level, once.
    expect(permit).not.toHaveProperty('chain');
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
    expect(lines[1]).toBe('Permit: CONSISTENT, REDEEMED');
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
      checks: permit.checks.map((c, i) => (i === 1 ? { ...c, passed: false } : c)),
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
