import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * `agledger verify` on the org-read log as the API serves it. The documents
 * in fixtures/read-log are a Server 3.0.0 dump's read log (two leaves, one
 * signed tree head) in the shapes GET /v1/audit/org-reads, .../checkpoints and
 * .../proof serve: the envelopes and signatures are the Server's own, and the
 * proof's path is computed per RFC 9162.
 */
const BIN = resolve(import.meta.dirname, '../bin/run.js');
const FIX = join(import.meta.dirname, 'fixtures', 'read-log');
const at = (name: string): string => join(FIX, name);
const KEYS = at('verification-keys.json');
const CHECKPOINT = at('checkpoint.json');
const PIN = 'sha256:15d63684b387235c47fe3a81e3004b928f4ea535236a2c1b47465ce5fdd7ce0e';
const FIPS = { NODE_OPTIONS: `--import ${join(import.meta.dirname, 'fixtures', 'fips-sim.mjs')}` };

const run = (args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } => {
  try {
    const stdout = execFileSync(process.execPath, [BIN, 'verify', ...args], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir(), AGLEDGER_API_KEY: '', AGLEDGER_API_URL: '', ...env }, timeout: 60_000 });
    return { stdout, stderr: '', status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', status: e.status ?? -1 };
  }
};
const json = (args: string[], env: Record<string, string> = {}) => {
  const r = run([...args, '--json'], env);
  return { ...r, body: JSON.parse(r.stdout || r.stderr) as Record<string, unknown> & { verdict: string; brokenAt?: { code: string } } };
};
/** The human output, through a pseudo-terminal: piped, the CLI prints JSON. */
const human = (args: string[], env: Record<string, string> = {}): { stdout: string; status: number } => {
  const line = ['node', BIN, 'verify', ...args].map((a) => JSON.stringify(a)).join(' ');
  try {
    return { stdout: execFileSync('script', ['-qec', line, '/dev/null'], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir(), NO_COLOR: '1', ...env } }), status: 0 };
  } catch (err) {
    return { stdout: String((err as { stdout?: string }).stdout), status: (err as { status?: number }).status ?? -1 };
  }
};
const read = (name: string) => JSON.parse(readFileSync(at(name), 'utf8')) as Record<string, unknown>;
const dir = mkdtempSync(join(tmpdir(), 'cli-read-log-'));
const write = (name: string, value: unknown): string => {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
};

describe('verify command: an org-read tree head', () => {
  it('is trusted under the pin (exit 0), unanchored without it (exit 0), and not anchored under another (exit 3)', () => {
    const trusted = json([CHECKPOINT, '--keys', KEYS, '--trust-anchor', PIN]);
    expect(trusted.status).toBe(0);
    expect(trusted.body).toMatchObject({ kind: 'org-read-checkpoint', verdict: 'trusted', checkpoint: { state: 'verified', treeSize: 2 } });
    expect(json([CHECKPOINT, '--keys', KEYS]).body.verdict).toBe('unanchored');
    expect(run([CHECKPOINT, '--keys', KEYS, '--trust-anchor', `sha256:${'ab'.repeat(32)}`]).status).toBe(3);
  });

  it('reads PASS in the human output, naming the tree head and its key', () => {
    const r = human([CHECKPOINT, '--keys', KEYS, '--trust-anchor', PIN]);
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('PASS  Org-read tree head')).toBe(true);
    expect(r.stdout).toContain('Signature: verified (key 15d63684b387235c');
  });

  it('fails (exit 1) with an altered root, tree size or signature', () => {
    const cp = read('checkpoint.json');
    expect(json([write('root.json', { ...cp, rootHash: '00'.repeat(32) }), '--keys', KEYS]).body.brokenAt?.code).toBe('TENANT_CHECKPOINT_CLAIM_MISMATCH');
    expect(json([write('size.json', { ...cp, treeSize: 1 }), '--keys', KEYS]).body.brokenAt?.code).toBe('TENANT_CHECKPOINT_CLAIM_MISMATCH');
    const bytes = Buffer.from(cp['coseSign1Base64'] as string, 'base64');
    bytes[bytes.length - 1] = bytes.at(-1)! ^ 0x01;
    const sig = json([write('sig.json', { ...cp, coseSign1Base64: bytes.toString('base64') }), '--keys', KEYS, '--trust-anchor', PIN]);
    expect(sig.status).toBe(1);
    expect(sig.body.brokenAt?.code).toBe('TENANT_CHECKPOINT_SIGNATURE_INVALID');
    expect(human([write('sig2.json', { ...cp, coseSign1Base64: bytes.toString('base64') }), '--keys', KEYS]).stdout.startsWith('FAIL  Org-read tree head')).toBe(true);
  });

  it('verifies a witness co-signature under --cosign-key and fails an altered one', () => {
    const cp = read('checkpoint.json');
    const witness = generateKeyPairSync('ed25519');
    const spki = witness.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const good = sign(null, Buffer.from(cp['coseSign1Base64'] as string, 'base64'), witness.privateKey);
    const cosigned = (s: Buffer) => write(`cosigned-${s[0]}.json`, { ...cp, witnessKeyId: 'auditor', witnessSignature: s.toString('hex'), witnessCosignedAt: '2026-12-03T09:00:00.000Z' });
    const ok = json([cosigned(good), '--keys', KEYS, '--trust-anchor', PIN, '--cosign-key', `auditor=${spki}`]);
    expect(ok.status).toBe(0);
    expect(ok.body['checkpoint']).toMatchObject({ cosignature: { state: 'verified', encoding: 'hex' } });
    const altered = Buffer.from(good);
    altered[0] = altered[0]! ^ 0x01;
    const bad = json([cosigned(altered), '--keys', KEYS, '--trust-anchor', PIN, '--cosign-key', `auditor=${spki}`]);
    expect(bad.status).toBe(1);
    expect(bad.body.brokenAt?.code).toBe('TENANT_CHECKPOINT_COSIGNATURE_INVALID');
  });

  it('reads COULD NOT VERIFY (exit 4) on a host that refuses Ed25519', () => {
    const r = json([CHECKPOINT, '--keys', KEYS, '--trust-anchor', PIN], FIPS);
    expect(r.status).toBe(4);
    expect(r.body.verdict).toBe('unverifiable');
    expect(human([CHECKPOINT, '--keys', KEYS, '--trust-anchor', PIN], FIPS).stdout.startsWith('COULD NOT VERIFY  Org-read tree head')).toBe(true);
  });

  it('reads a tree head on stdin', () => {
    const stdout = execFileSync(process.execPath, [BIN, 'verify', '-', '--keys', KEYS, '--json'], { input: readFileSync(CHECKPOINT), encoding: 'utf8', env: { ...process.env, HOME: tmpdir() } });
    expect((JSON.parse(stdout) as { kind: string }).kind).toBe('org-read-checkpoint');
  });
});

describe('verify command: an org-read inclusion proof', () => {
  it('holds from the listing row, a page of them, or the dump row', () => {
    for (const leaf of ['entry.json', 'org-reads.json', 'dump-row.json']) {
      const r = json([CHECKPOINT, '--keys', KEYS, '--trust-anchor', PIN, '--proof', at('proof.json'), '--leaf', at(leaf)]);
      expect(r.status).toBe(0);
      expect(r.body).toMatchObject({ kind: 'org-read-proof', inclusion: 'included' });
    }
    expect(json([CHECKPOINT, '--keys', KEYS, '--proof', at('proof.json'), '--leaf', at('entry.json')]).body['leaf']).toMatchObject({ source: 'entry', fieldsBound: false });
    expect(json([CHECKPOINT, '--keys', KEYS, '--proof', at('proof.json'), '--leaf', at('dump-row.json')]).body['leaf']).toMatchObject({ source: 'envelope', fieldsBound: true });
  });

  it('fails a wrong index, a wrong path byte, and leaf bytes altered under the served hash', () => {
    const proof = read('proof.json') as { path: string[] };
    expect(json([CHECKPOINT, '--keys', KEYS, '--proof', write('p-index.json', { ...proof, leafIndex: 0 })]).body.brokenAt?.code).toBe('TENANT_READ_PROOF_INVALID');
    const path = [...proof.path];
    path[0] = `${path[0]!.slice(0, 63)}${path[0]!.endsWith('0') ? '1' : '0'}`;
    expect(json([CHECKPOINT, '--keys', KEYS, '--proof', write('p-path.json', { ...proof, path })]).body.brokenAt?.code).toBe('TENANT_READ_PROOF_INVALID');
    const row = read('dump-row.json');
    const bytes = Buffer.from(row['cose_sign1'] as string, 'base64');
    bytes[bytes.length - 2] = bytes.at(-2)! ^ 0x01;
    const moved = json([CHECKPOINT, '--keys', KEYS, '--proof', at('proof.json'), '--leaf', write('row.json', { ...row, cose_sign1: bytes.toString('base64') })]);
    expect(moved.status).toBe(1);
    expect(moved.body.brokenAt?.code).toBe('TENANT_READ_LEAF_HASH_MISMATCH');
  });
});

describe('verify command: a walk of the org-read listings', () => {
  it('recomputes the signed root from the leaves', () => {
    const r = json([at('checkpoints.json'), at('org-reads.json'), '--keys', KEYS, '--trust-anchor', PIN]);
    expect(r.status).toBe(0);
    expect(r.body).toMatchObject({ kind: 'org-read-log', heldTo: { by: 'signed_checkpoint', treeSize: 2 } });
    const page = read('org-reads.json') as { data: Array<Record<string, unknown>> };
    page.data[0]!['leafHash'] = 'cd'.repeat(32);
    expect(json([write('reads.json', page), at('checkpoints.json'), '--keys', KEYS]).body.brokenAt?.code).toBe('TENANT_CHECKPOINT_ROOT_MISMATCH');
  });
});

describe('verify command: org-read usage errors (exit 2)', () => {
  it('needs --keys, refuses flags that do not apply, and refuses the read-log flags elsewhere', () => {
    const noKeys = json([CHECKPOINT]);
    expect(noKeys.status).toBe(2);
    expect(noKeys.body).toMatchObject({ error: true, code: 'MISSING_INPUT' });
    expect(run([CHECKPOINT, '--keys', KEYS, '--as-of', '2026-12-04T00:00:00Z']).status).toBe(2);
    expect(run([at('proof.json'), '--keys', KEYS]).status).toBe(2);
    expect(run([CHECKPOINT, '--keys', KEYS, '--leaf', at('entry.json')]).status).toBe(2);
    expect(run([CHECKPOINT, '--keys', KEYS, '--cosign-key', 'nokey']).status).toBe(2);
    const elsewhere = join(import.meta.dirname, '..', 'testdata', 'conformance', 'export', 'valid.json');
    const r = json([elsewhere, '--proof', at('proof.json')]);
    expect(r.status).toBe(2);
    expect(JSON.stringify(r.body)).toContain('--proof applies to the org-read log');
  });
});

describe('verify command: the org-read flags in help-json and --help', () => {
  it('lists --proof, --leaf, --cosign-key and --require-cosignature', () => {
    const schema = JSON.parse(execFileSync(process.execPath, [BIN, 'help-json', 'verify', '--json'], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir() } })) as { flags: Record<string, unknown> };
    for (const flag of ['proof', 'leaf', 'cosign-key', 'require-cosignature']) expect(schema.flags[flag]).toBeDefined();
    const help = execFileSync(process.execPath, [BIN, 'verify', '--help'], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir() } });
    expect(help).toContain('--cosign-key');
    expect(help).toContain('agledger verify org-read-checkpoint.json --proof proof.json');
  });
});
