/**
 * OIDC cert credential: the token source, the exchange, refresh, the single
 * 401 retry, and agent body signing. Every network call is a stubbed fetch.
 */
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/api-client.js';
import { execSync } from 'node:child_process';
import {
  AgentKeysFileError,
  DelegationToken,
  KEYS_FILE_LOCK,
  TOKEN_COMMAND_LIMITS,
  OidcCertCredential,
  OidcExchangeError,
  OidcTokenSourceError,
  fetchOidcToken,
  recordAgentKey,
  scrub,
  type OidcTokenSource,
} from '../src/oidc.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const b64url = (s: string) => Buffer.from(s).toString('base64url');
const jwtFor = (sub: string, n = 0) =>
  `${b64url('{"alg":"RS256","typ":"JWT"}')}.${b64url(JSON.stringify({ sub, n }))}.c2lnbmF0dXJl`;

const FIXED_JWT = jwtFor('agent-1');
const commandSource = (jwt = FIXED_JWT): OidcTokenSource => ({
  kind: 'command',
  command: `printf '%s' '${jwt}'`,
  origin: 'AGLEDGER_OIDC_TOKEN_CMD',
});

const json = (status: number, body: unknown) =>
  Response.json(body, { status });

interface Harness {
  fetch: ReturnType<typeof vi.fn>;
  exchanges: Array<Record<string, unknown>>;
  apiCalls: Array<{ url: string; init: RequestInit }>;
}

/**
 * Stub fetch: POST /v1/auth/oidc/cert issues `cert-<n>` with a 120s lifetime
 * starting at `issuedAt()`; every other call goes to `api`. `validFromLeadMs`
 * issues a JWS-shaped cert whose validity starts that long before the mint.
 */
function harness(
  api: (url: string, init: RequestInit, h: Harness) => Response | Promise<Response> = () => json(200, {}),
  issuedAt: () => number = () => Date.now(),
  validFromLeadMs?: number,
): Harness {
  const h: Harness = { fetch: vi.fn(), exchanges: [], apiCalls: [] };
  h.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/auth/oidc/cert')) {
      h.exchanges.push(JSON.parse(String(init.body)));
      const n = h.exchanges.length;
      const t = issuedAt();
      // With a lead, validity starts before the mint: `issuedAt` is that
      // start, and the cert signs the mint itself as `iat`.
      const claims = Buffer.from(JSON.stringify({ iat: t / 1000, nbf: (t - (validFromLeadMs ?? 0)) / 1000 })).toString('base64url');
      return json(201, {
        certJws: validFromLeadMs === undefined ? `cert-${n}` : `h.${claims}.s${n}`,
        cert: {
          id: `cert-id-${n}`,
          agentId: 'agent-uuid',
          oidcSub: 'agent-1',
          issuedAt: new Date(t - (validFromLeadMs ?? 0)).toISOString(),
          expiresAt: new Date(t + 120_000).toISOString(),
        },
      });
    }
    h.apiCalls.push({ url, init });
    return api(url, init, h);
  });
  vi.stubGlobal('fetch', h.fetch);
  return h;
}

const authOf = (call: { init: RequestInit }) => (call.init.headers as Record<string, string>).Authorization;

describe('token source', () => {
  it('sends a UUID agent id in lowercase, the spelling the Server takes in a body', async () => {
    const h = harness();
    const credential = new OidcCertCredential({ source: commandSource(), agentId: '01A0B338-29A7-7FCF-B03D-AB26C1145356' });
    await new ApiClient('https://api.test', credential).request('GET', '/v1/records');
    expect((h.exchanges[0] as { agentId?: string }).agentId).toBe('01a0b338-29a7-7fcf-b03d-ab26c1145356');
  });

  it('a command printing a fixed JWT drives one exchange with the exact body shape', async () => {
    const h = harness();
    const credential = new OidcCertCredential({ source: commandSource(), agentId: 'agent-uuid' });
    const client = new ApiClient('https://api.test', credential);
    await client.request('GET', '/v1/auth/me');

    expect(h.exchanges).toHaveLength(1);
    const body = h.exchanges[0]!;
    expect(Object.keys(body).sort()).toEqual(['agentId', 'oidcToken', 'proofOfPossession', 'publicKeyJwk']);
    expect(body.oidcToken).toBe(FIXED_JWT);
    expect(body.agentId).toBe('agent-uuid');

    const jwk = body.publicKeyJwk as { kty: string; crv: string; x: string; y: string };
    expect(Object.keys(jwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
    expect(jwk.kty).toBe('EC');
    expect(jwk.crv).toBe('P-384');

    // ES384 as the 96-byte IEEE P1363 r||s (not DER), STANDARD base64: 128 characters, no padding.
    const pop = body.proofOfPossession as string;
    expect(pop).toHaveLength(128);
    expect(pop).toMatch(/^[A-Za-z0-9+/]{128}$/);
    expect(Buffer.from(pop, 'base64')).toHaveLength(96);
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    expect(
      verify('sha384', Buffer.from('agledger.oidc.cert.v1\nagent-1', 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(pop, 'base64')),
    ).toBe(true);

    // The cert, not the OIDC token, is the bearer.
    expect(authOf(h.apiCalls[0]!)).toBe('Bearer cert-1');
  });

  it('adds each exchanged cert\'s public key to the agent keys file before the cert is used, once per key', async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), 'agent-keys-'));
    const file = join(dir, 'agent-keys.json');
    try {
      const first = new OidcCertCredential({ source: commandSource(), agentKeysFile: file });
      await new ApiClient('https://api.test', first).request('GET', '/v1/auth/me');
      await new ApiClient('https://api.test', first).request('GET', '/v1/auth/me');
      const second = new OidcCertCredential({ source: commandSource(), agentKeysFile: file });
      await new ApiClient('https://api.test', second).request('GET', '/v1/auth/me');
      const doc = JSON.parse(readFileSync(file, 'utf8')) as { keys: Array<{ publicKeyJwk: { x: string }; certId: string }> };
      expect(doc.keys.map((k) => k.publicKeyJwk)).toEqual([first.publicKeyJwk, second.publicKeyJwk]);
      expect(doc.keys[0]!.certId).toBe('cert-id-1');
      // The key the file lists is the one the exchange sent.
      expect(h.exchanges[0]!.publicKeyJwk).toEqual(first.publicKeyJwk);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('agent keys file shared by concurrent writers', () => {
    const keyEntry = (i: number) => ({ publicKeyJwk: { kty: 'EC' as const, crv: 'P-384' as const, x: `key-${i}`, y: `y-${i}` }, certId: `c-${i}` });
    let dir: string;
    let file: string;
    const saved = { ...KEYS_FILE_LOCK };
    afterEach(() => {
      Object.assign(KEYS_FILE_LOCK, saved);
      rmSync(dir, { recursive: true, force: true });
    });
    const setup = () => {
      dir = mkdtempSync(join(tmpdir(), 'agent-keys-'));
      file = join(dir, 'agent-keys.json');
    };

    it('keeps every key when many writers add at once, and leaves no lock behind', async () => {
      setup();
      await Promise.all(Array.from({ length: 24 }, (_, i) => recordAgentKey(file, keyEntry(i))));
      const doc = JSON.parse(readFileSync(file, 'utf8')) as { keys: Array<{ publicKeyJwk: { x: string } }> };
      expect(doc.keys.map((k) => k.publicKeyJwk.x).sort()).toEqual(Array.from({ length: 24 }, (_, i) => `key-${i}`).sort());
      expect(existsSync(`${file}.lock`)).toBe(false);
    });

    it('takes over a lock left by a process that died holding it', async () => {
      setup();
      writeFileSync(`${file}.lock`, '');
      const old = (Date.now() - KEYS_FILE_LOCK.staleMs - 5_000) / 1000;
      utimesSync(`${file}.lock`, old, old);
      await recordAgentKey(file, keyEntry(1));
      expect((JSON.parse(readFileSync(file, 'utf8')) as { keys: unknown[] }).keys).toHaveLength(1);
      expect(existsSync(`${file}.lock`)).toBe(false);
    });

    it('gives up on a lock another process holds, naming the lock file, and writes nothing', async () => {
      setup();
      KEYS_FILE_LOCK.waitMs = 100;
      writeFileSync(`${file}.lock`, '');
      const err = await recordAgentKey(file, keyEntry(1)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentKeysFileError);
      expect((err as Error).message).toContain(`${file}.lock`);
      expect(existsSync(file)).toBe(false);
      // The held lock is not ours to remove.
      expect(existsSync(`${file}.lock`)).toBe(true);
    });
  });

  it('refuses an agent keys file that is not a JWK Set, before any request is signed under the cert', async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), 'agent-keys-'));
    const file = join(dir, 'agent-keys.json');
    writeFileSync(file, '{"not":"a set"}');
    try {
      const credential = new OidcCertCredential({ source: commandSource(), agentKeysFile: file });
      await expect(new ApiClient('https://api.test', credential).request('GET', '/v1/auth/me')).rejects.toBeInstanceOf(AgentKeysFileError);
      expect(h.apiCalls).toHaveLength(0);
      expect(readFileSync(file, 'utf8')).toBe('{"not":"a set"}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits agentId when none is configured', async () => {
    const h = harness();
    await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() })).request(
      'GET',
      '/v1/auth/me',
    );
    expect(h.exchanges[0]).not.toHaveProperty('agentId');
  });

  it('a failing command names the variable and surfaces its stderr, with any token redacted', async () => {
    const source: OidcTokenSource = {
      kind: 'command',
      command: `echo "idp said no; last token ${FIXED_JWT}" >&2; exit 7`,
      origin: 'AGLEDGER_OIDC_TOKEN_CMD',
    };
    const err = await fetchOidcToken(source).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OidcTokenSourceError);
    const message = (err as Error).message;
    expect(message).toContain('AGLEDGER_OIDC_TOKEN_CMD');
    expect(message).toContain('exited 7');
    expect(message).toContain('idp said no');
    expect(message).not.toContain(FIXED_JWT);
    expect(message).toContain('<redacted-token>');
  });

  it('refuses output that is not a JWT without echoing it', async () => {
    const source: OidcTokenSource = { kind: 'command', command: 'echo s3cr3t-opaque-value', origin: 'AGLEDGER_OIDC_TOKEN_CMD' };
    const err = (await fetchOidcToken(source).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(OidcTokenSourceError);
    expect(err.message).toContain('not a compact JWT');
    expect(err.message).not.toContain('s3cr3t');
  });

  it('refuses empty output', async () => {
    const source: OidcTokenSource = { kind: 'command', command: 'true', origin: 'AGLEDGER_OIDC_TOKEN_CMD' };
    await expect(fetchOidcToken(source)).rejects.toThrow(/AGLEDGER_OIDC_TOKEN_CMD: the token command printed nothing/);
  });

  it('a missing token file names the variable and the path', async () => {
    const source: OidcTokenSource = { kind: 'file', path: '/nonexistent/token', origin: 'AGLEDGER_OIDC_TOKEN_FILE' };
    await expect(fetchOidcToken(source)).rejects.toThrow(/AGLEDGER_OIDC_TOKEN_FILE: cannot read the token file \/nonexistent\/token \(ENOENT\)/);
  });

  it('reads the token file again on every exchange, so a rotated token is picked up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oidc-file-'));
    const path = join(dir, 'token');
    writeFileSync(path, `${jwtFor('agent-1', 1)}\n`);
    let now = Date.now();
    const h = harness(undefined, () => now);
    const credential = new OidcCertCredential({
      source: { kind: 'file', path, origin: 'AGLEDGER_OIDC_TOKEN_FILE' },
      now: () => now,
    });
    const client = new ApiClient('https://api.test', credential);
    await client.request('GET', '/v1/auth/me');
    writeFileSync(path, jwtFor('agent-1', 2));
    now += 61_000;
    await client.request('GET', '/v1/auth/me');
    expect(h.exchanges.map((b) => b.oidcToken)).toEqual([jwtFor('agent-1', 1), jwtFor('agent-1', 2)]);
  });
});

describe('cert lifetime', () => {
  it('reuses the cert before the refresh point and re-exchanges after it', async () => {
    let now = Date.parse('2026-09-18T00:00:00Z');
    const h = harness(undefined, () => now);
    const client = new ApiClient(
      'https://api.test',
      new OidcCertCredential({ source: commandSource(), now: () => now }),
    );
    await client.request('GET', '/v1/records');
    now += 59_000; // under half of 120s
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(1);
    now += 2_000; // past half
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(2);
    expect(h.apiCalls.map(authOf)).toEqual(['Bearer cert-1', 'Bearer cert-1', 'Bearer cert-2']);
  });

  it('honours a custom refreshFraction', async () => {
    let now = Date.parse('2026-09-18T00:00:00Z');
    const h = harness(undefined, () => now);
    const client = new ApiClient(
      'https://api.test',
      new OidcCertCredential({ source: commandSource(), now: () => now, refreshFraction: 0.9 }),
    );
    await client.request('GET', '/v1/records');
    now += 100_000;
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(1);
    now += 9_000;
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(2);
  });

  it('times the cert from its mint, not from a validity that starts before it', async () => {
    let now = Date.parse('2026-09-18T00:00:00Z');
    // 120 s from the mint, valid from 30 s before it: issuedAt to expiresAt is 150 s.
    const h = harness(undefined, () => now, 30_000);
    const client = new ApiClient(
      'https://api.test',
      new OidcCertCredential({ source: commandSource(), now: () => now, refreshFraction: 1 }),
    );
    await client.request('GET', '/v1/records');
    now += 119_000;
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(1);
    now += 1_000;
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(2);
  });

  it('a 401 on a cert bearer forces exactly one re-exchange and one retry', async () => {
    const h = harness((_url, init) =>
      authOf({ init }) === 'Bearer cert-1' ? json(401, { error: 'UNAUTHORIZED' }) : json(200, { ok: true }),
    );
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const res = await client.request('POST', '/v1/records', { body: { type: 'x' } });
    expect(res.status).toBe(200);
    expect(h.exchanges).toHaveLength(2);
    expect(h.apiCalls.map(authOf)).toEqual(['Bearer cert-1', 'Bearer cert-2']);
    // The retry is the same request: same Idempotency-Key and signed body.
    const [first, second] = h.apiCalls.map((c) => c.init.headers as Record<string, string>);
    expect(second!['Idempotency-Key']).toBe(first!['Idempotency-Key']);
    expect(h.apiCalls[1]!.init.body).toBe(h.apiCalls[0]!.init.body);
    // ECDSA signatures are randomized, so the retry's signature differs in bytes:
    // it covers the same content hash and verifies under the same key.
    expect(second!['X-Agent-Signature-Content-Hash']).toBe(first!['X-Agent-Signature-Content-Hash']);
    const publicKey = createPublicKey({ key: h.exchanges[0]!.publicKeyJwk as never, format: 'jwk' });
    expect(h.exchanges[1]!.publicKeyJwk).toEqual(h.exchanges[0]!.publicKeyJwk);
    const hex = first!['X-Agent-Signature-Content-Hash']!.slice('sha256:'.length);
    for (const headers of [first!, second!]) {
      expect(
        verify('sha384', Buffer.from(`agledger.agent.sig.v1\n${hex}`, 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(headers['X-Agent-Signature']!, 'base64')),
      ).toBe(true);
    }
  });

  it('a second 401 surfaces as the response, with no further exchange', async () => {
    const h = harness(() => json(401, { error: 'UNAUTHORIZED', detail: 'cert revoked' }));
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const res = await client.request('GET', '/v1/records');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'UNAUTHORIZED', detail: 'cert revoked' });
    expect(h.exchanges).toHaveLength(2);
    expect(h.apiCalls).toHaveLength(2);
  });

  it('an API key 401 is not retried', async () => {
    const h = harness(() => json(401, { error: 'UNAUTHORIZED' }));
    const res = await new ApiClient('https://api.test', 'agl_agt_x').request('GET', '/v1/records');
    expect(res.status).toBe(401);
    expect(h.exchanges).toHaveLength(0);
    expect(h.apiCalls).toHaveLength(1);
  });

  it('concurrent requests share one in-flight exchange', async () => {
    const h = harness();
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    await Promise.all(Array.from({ length: 8 }, () => client.request('GET', '/v1/records')));
    expect(h.exchanges).toHaveLength(1);
    expect(new Set(h.apiCalls.map(authOf))).toEqual(new Set(['Bearer cert-1']));
  });

  it('concurrent 401s on the same cert re-exchange once', async () => {
    const h = harness((_url, init) =>
      authOf({ init }) === 'Bearer cert-1' ? json(401, {}) : json(200, {}),
    );
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const results = await Promise.all(Array.from({ length: 4 }, () => client.request('GET', '/v1/records')));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(h.exchanges).toHaveLength(2);
  });
});

describe('agent body signature', () => {
  it('signs the sha256 of the exact bytes sent, under the agent signature context', async () => {
    const h = harness();
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    await client.request('POST', '/v1/records', { body: { type: 'notarize-generic-v1', criteria: { summary: 'é ✓' } } });

    const sent = h.apiCalls[0]!;
    const headers = sent.init.headers as Record<string, string>;
    const hex = createHash('sha256').update(Buffer.from(String(sent.init.body), 'utf8')).digest('hex');
    expect(headers['X-Agent-Signature-Content-Hash']).toBe(`sha256:${hex}`);
    expect(headers['X-Agent-Signature']).toMatch(/^[A-Za-z0-9+/]{128}$/);

    const publicKey = createPublicKey({ key: h.exchanges[0]!.publicKeyJwk as never, format: 'jwk' });
    expect(
      verify(
        'sha384',
        Buffer.from(`agledger.agent.sig.v1\n${hex}`, 'utf8'),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(headers['X-Agent-Signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  it('sends no signature headers on a request without a body, or with an API key', async () => {
    const h = harness();
    await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() })).request(
      'GET',
      '/v1/records',
    );
    await new ApiClient('https://api.test', 'agl_agt_x').request('POST', '/v1/records', { body: { a: 1 } });
    for (const call of h.apiCalls) {
      expect(call.init.headers).not.toHaveProperty('X-Agent-Signature');
      expect(call.init.headers).not.toHaveProperty('X-Agent-Signature-Content-Hash');
    }
  });
});

describe('exchange failures and secrecy', () => {
  it('a refused exchange names the OIDC exchange and the source, with the token scrubbed from the Server body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(400, {
          error: 'VALIDATION_ERROR',
          detail: 'body/oidcToken is invalid',
          recoveryHint: 'Acquire a fresh OIDC token.',
          details: [{ instancePath: '/oidcToken', received: FIXED_JWT }],
        }),
      ),
    );
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const err = (await client.request('GET', '/v1/auth/me').catch((e: unknown) => e)) as OidcExchangeError;
    expect(err).toBeInstanceOf(OidcExchangeError);
    expect(err.status).toBe(400);
    expect(err.message).toContain('OIDC cert exchange failed');
    expect(err.message).toContain('AGLEDGER_OIDC_TOKEN_CMD');
    expect(JSON.stringify(err.body)).not.toContain(FIXED_JWT);
    expect((err.body as { recoveryHint: string }).recoveryHint).toBe('Acquire a fresh OIDC token.');
  });

  it('a 409 on a token file explains that the file has not rotated and names the command source', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'agl-oidc-')), 'token');
    writeFileSync(path, FIXED_JWT);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(409, { error: 'CONFLICT', detail: 'This OIDC token id has already been exchanged for a cert from this issuer' }),
      ),
    );
    const source: OidcTokenSource = { kind: 'file', path, origin: 'AGLEDGER_OIDC_TOKEN_FILE' };
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source }));
    const err = (await client.request('GET', '/v1/auth/me').catch((e: unknown) => e)) as OidcExchangeError;
    expect(err).toBeInstanceOf(OidcExchangeError);
    expect(err.status).toBe(409);
    expect(err.message).toContain(`The file at ${path} still holds a token this Server has already exchanged`);
    expect(err.message).toContain('AGLEDGER_OIDC_TOKEN_CMD');
    expect(err.message).not.toContain(FIXED_JWT);
  });

  it('a 409 on a token command carries no file hint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(409, { error: 'CONFLICT', detail: 'already exchanged' })),
    );
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const err = (await client.request('GET', '/v1/auth/me').catch((e: unknown) => e)) as OidcExchangeError;
    expect(err.message).toBe(
      'OIDC cert exchange failed (token from AGLEDGER_OIDC_TOKEN_CMD): POST /v1/auth/oidc/cert returned 409: already exchanged',
    );
  });

  it('a 429 on the exchange says the budget is per source address and how to raise it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(429, { error: 'RATE_LIMIT_EXCEEDED', detail: 'Rate limit exceeded' })),
    );
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const err = (await client.request('GET', '/v1/auth/me').catch((e: unknown) => e)) as OidcExchangeError;
    expect(err).toBeInstanceOf(OidcExchangeError);
    expect(err.status).toBe(429);
    expect(err.message).toContain('budgets cert exchanges per source address');
    expect(err.message).toContain('AGLEDGER_OIDC_CERT_CACHE');
    expect(err.message).toContain('RATE_LIMIT_POST_OIDC_CERT');
    expect(err.message).toContain('RATE_LIMIT_EXEMPT_IPS');
  });

  it('diagnostics never carry the OIDC token or the cert', async () => {
    harness();
    const events: string[] = [];
    const client = new ApiClient(
      'https://api.test',
      new OidcCertCredential({ source: commandSource(), log: (e) => events.push(JSON.stringify(e)) }),
    );
    await client.request('GET', '/v1/auth/me');
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('"event":"oidc-exchange"');
    expect(events[0]).toContain('cert-id-1');
    expect(events.join('')).not.toContain(FIXED_JWT);
    expect(events.join('')).not.toContain('cert-1"');
  });

  it('scrub redacts the token and JWT-shaped strings at any depth', () => {
    expect(scrub({ a: [`x ${FIXED_JWT} y`], b: { c: 'opaque-tok' }, n: 1 }, 'opaque-tok')).toEqual({
      a: ['x <redacted-token> y'],
      b: { c: '<redacted-token>' },
      n: 1,
    });
  });
});

describe('which 401s renew what', () => {
  it('a refused X-Agent-Signature is surfaced with no re-exchange and no retry', async () => {
    const h = harness(() =>
      json(401, {
        error: 'UNAUTHORIZED',
        detail: 'X-Agent-Signature does not verify against the ephemeral cert public key over the request body hash',
      }),
    );
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    const res = await client.request('POST', '/v1/records', { body: { type: 'x' } });
    expect(res.status).toBe(401);
    expect(h.exchanges).toHaveLength(1);
    expect(h.apiCalls).toHaveLength(1);
  });

  it('a refused delegation token is read again and the request retried once, with the same cert', async () => {
    const delegations = [jwtFor('alice', 1), jwtFor('alice', 2)];
    const dir = mkdtempSync(join(tmpdir(), 'obo-'));
    const path = join(dir, 'token');
    writeFileSync(path, delegations[0]!);
    const h = harness((_url, init) => {
      const obo = (init.headers as Record<string, string>)['AGLedger-On-Behalf-Of'];
      if (obo === delegations[0]) {
        // Rotate the file the way whatever writes it would.
        writeFileSync(path, delegations[1]!);
        return json(401, { detail: 'AGLedger-On-Behalf-Of: token expired. Configure a trusted issuer.' });
      }
      return json(201, {});
    });
    const client = new ApiClient(
      'https://api.test',
      new OidcCertCredential({ source: commandSource() }),
      '1.0.0',
      undefined,
      new DelegationToken({ kind: 'file', path, origin: 'AGLEDGER_ON_BEHALF_OF_FILE' }),
    );
    const res = await client.request('POST', '/v1/records', { body: { type: 'x' } });
    expect(res.status).toBe(201);
    expect(h.exchanges).toHaveLength(1);
    expect(h.apiCalls.map(authOf)).toEqual(['Bearer cert-1', 'Bearer cert-1']);
    expect(h.apiCalls.map((c) => (c.init.headers as Record<string, string>)['AGLedger-On-Behalf-Of'])).toEqual(delegations);
  });

  it('a delegation 401 is retried once only', async () => {
    const h = harness(() => json(401, { detail: 'Delegation token could not be validated (trust-anchor lookup failed)' }));
    const client = new ApiClient(
      'https://api.test',
      'agl_agt_x',
      '1.0.0',
      undefined,
      new DelegationToken(commandSource(jwtFor('alice'))),
    );
    const res = await client.request('POST', '/v1/records', { body: {} });
    expect(res.status).toBe(401);
    expect(h.apiCalls).toHaveLength(2);
  });
});

describe('refresh against the local clock', () => {
  it('a local clock far ahead of the Server does not re-exchange on every request', async () => {
    const h = harness(undefined, () => Date.now() - 10 * 60_000); // Server 10 min behind
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    for (let i = 0; i < 4; i++) await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(1);
  });

  it('a failed refresh-point exchange keeps the still-valid cert, backs off, and fails only past expiry', async () => {
    let now = Date.parse('2026-09-18T00:00:00Z');
    let refuse = false;
    const h = harness();
    h.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/auth/oidc/cert')) {
        h.exchanges.push(JSON.parse(String(init.body)));
        if (refuse) return json(409, { detail: 'This OIDC token id has already been exchanged' });
        return json(201, {
          certJws: 'cert-1',
          cert: { id: 'c1', issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 120_000).toISOString() },
        });
      }
      h.apiCalls.push({ url, init });
      return json(200, {});
    });
    const events: Array<Record<string, unknown>> = [];
    const client = new ApiClient(
      'https://api.test',
      new OidcCertCredential({ source: commandSource(), now: () => now, log: (e) => events.push(e) }),
    );
    await client.request('GET', '/v1/records');
    refuse = true;
    now += 61_000; // past the refresh point, cert valid for 59s more
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(2);
    expect(authOf(h.apiCalls[1]!)).toBe('Bearer cert-1');
    expect(events.some((e) => e.event === 'oidc-refresh-deferred')).toBe(true);
    now += 5_000; // inside the back-off: no new attempt
    await client.request('GET', '/v1/records');
    expect(h.exchanges).toHaveLength(2);
    now += 60_000; // past expiry
    await expect(client.request('GET', '/v1/records')).rejects.toBeInstanceOf(OidcExchangeError);
  });

  it('a forced (401) re-exchange that fails is reported, not papered over', async () => {
    let calls = 0;
    const h = harness(() => json(401, {}));
    h.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/auth/oidc/cert')) {
        calls += 1;
        if (calls > 1) return json(503, { detail: 'down' });
        const t = Date.now();
        return json(201, {
          certJws: 'cert-1',
          cert: { id: 'c1', issuedAt: new Date(t).toISOString(), expiresAt: new Date(t + 120_000).toISOString() },
        });
      }
      h.apiCalls.push({ url, init });
      return json(401, {});
    });
    const client = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() }));
    await expect(client.request('GET', '/v1/records')).rejects.toBeInstanceOf(OidcExchangeError);
  });
});

describe('delegation token parity', () => {
  const withExp = (exp: number | undefined) =>
    `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify({ sub: 'alice', ...(exp === undefined ? {} : { exp }) }))}.c2ln`;

  it('a token with no exp is read again for every request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'obo-'));
    const path = join(dir, 'token');
    const delegation = new DelegationToken({ kind: 'file', path, origin: 'AGLEDGER_ON_BEHALF_OF_FILE' });
    writeFileSync(path, withExp(undefined));
    expect(await delegation.get()).toBe(withExp(undefined));
    const next = `${withExp(undefined)}x`;
    writeFileSync(path, next);
    expect(await delegation.get()).toBe(next);
  });

  it('an expired token is refused before sending, naming the variable', async () => {
    const h = harness();
    const expired = withExp(Math.floor(Date.now() / 1000) - 10);
    const client = new ApiClient(
      'https://api.test',
      'agl_agt_x',
      '1.0.0',
      undefined,
      new DelegationToken({ kind: 'command', command: `printf '%s' '${expired}'`, origin: 'AGLEDGER_ON_BEHALF_OF_CMD' }),
    );
    const err = (await client.request('POST', '/v1/records', { body: {} }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(OidcTokenSourceError);
    expect(err.message).toMatch(/AGLEDGER_ON_BEHALF_OF_CMD: the delegation token expired/);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('a delegation token with no sub is explained in delegation terms', async () => {
    const noSub = `${b64url('{"alg":"RS256"}')}.${b64url('{"exp":9999999999}')}.c2ln`;
    const err = (await new DelegationToken({
      kind: 'command',
      command: `printf '%s' '${noSub}'`,
      origin: 'AGLEDGER_ON_BEHALF_OF_CMD',
    })
      .get()
      .catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('on behalf of');
    expect(err.message).not.toContain('proof of possession');
  });
});

describe('token command bounds', () => {
  it('a timeout kills the whole pipeline, not only the shell', async () => {
    const saved = TOKEN_COMMAND_LIMITS.timeoutMs;
    TOKEN_COMMAND_LIMITS.timeoutMs = 300;
    try {
      const source: OidcTokenSource = { kind: 'command', command: 'sleep 31.7 | cat', origin: 'AGLEDGER_OIDC_TOKEN_CMD' };
      await expect(fetchOidcToken(source)).rejects.toThrow(/did not finish within 0.3s/);
      await new Promise((r) => setTimeout(r, 200));
      const survivors = execSync('ps -eo args', { encoding: 'utf8' })
        .split('\n')
        .filter((line) => line.trim() === 'sleep 31.7');
      expect(survivors).toEqual([]);
    } finally {
      TOKEN_COMMAND_LIMITS.timeoutMs = saved;
    }
  });

  it('refuses stdout past the cap', async () => {
    const source: OidcTokenSource = {
      kind: 'command',
      command: "head -c 70000 /dev/zero | tr '\\0' a",
      origin: 'AGLEDGER_OIDC_TOKEN_CMD',
    };
    await expect(fetchOidcToken(source)).rejects.toThrow(/printed more than 64 KiB/);
  });
});

describe('cert cache between commands', () => {
  const tempDir = () => mkdtempSync(join(tmpdir(), 'agl-cert-cache-'));
  const cachedFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []);
  const sigVerifies = (jwk: { x: string; y: string }, body: string, headers: Record<string, string>) => {
    const hex = createHash('sha256').update(body, 'utf8').digest('hex');
    const signature = headers['X-Agent-Signature']!;
    expect(signature).toMatch(/^[A-Za-z0-9+/]{128}$/);
    return verify(
      'sha384',
      Buffer.from(`agledger.agent.sig.v1\n${hex}`, 'utf8'),
      { key: createPublicKey({ key: { kty: 'EC', crv: 'P-384', x: jwk.x, y: jwk.y }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64'),
    );
  };

  it('a second command reuses the cert and signs under the key the cert binds', async () => {
    const h = harness();
    const dir = join(tempDir(), 'oidc-certs');
    try {
      const first = new OidcCertCredential({ source: commandSource(), certCacheDir: dir });
      await new ApiClient('https://api.test', first).request('GET', '/v1/auth/me');
      const second = new OidcCertCredential({ source: commandSource(), certCacheDir: dir });
      await new ApiClient('https://api.test', second).request('GET', '/v1/auth/me');

      expect(h.exchanges).toHaveLength(1);
      expect(h.apiCalls.map(authOf)).toEqual(['Bearer cert-1', 'Bearer cert-1']);
      const bound = h.exchanges[0]!.publicKeyJwk as { x: string; y: string };
      expect(second.publicKeyJwk).toEqual(bound);
      expect(sigVerifies(bound, '{"a":1}', second.signBody('{"a":1}'))).toBe(true);
      expect(second.cert?.id).toBe('cert-id-1');

      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const [file] = cachedFiles(dir);
      expect(statSync(join(dir, file!)).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dirname(dir), { recursive: true, force: true });
    }
  });

  it('a write in the command that adopts the cached cert is signed under that cert\'s key', async () => {
    const h = harness();
    const dir = tempDir();
    try {
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      // A new process: its first request is a write, and the cert comes from the cache.
      const second = new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir }));
      await second.request('POST', '/v1/records', { body: { type: 't', criteria: {} } });
      expect(h.exchanges).toHaveLength(1);
      const post = h.apiCalls.at(-1)!;
      expect(authOf(post)).toBe('Bearer cert-1');
      expect(sigVerifies(h.exchanges[0]!.publicKeyJwk as { x: string; y: string }, String(post.init.body), post.init.headers as Record<string, string>)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a cert past its refresh point is exchanged again and the cache replaced', async () => {
    let clock = Date.now();
    const h = harness(undefined, () => clock);
    const dir = tempDir();
    try {
      const opts = { source: commandSource(), certCacheDir: dir, now: () => clock };
      await new ApiClient('https://api.test', new OidcCertCredential(opts)).request('GET', '/v1/auth/me');
      clock += 61_000; // past half of the 120 s lifetime
      await new ApiClient('https://api.test', new OidcCertCredential(opts)).request('GET', '/v1/auth/me');
      expect(h.exchanges).toHaveLength(2);
      await new ApiClient('https://api.test', new OidcCertCredential(opts)).request('GET', '/v1/auth/me');
      expect(h.exchanges).toHaveLength(2);
      expect(cachedFiles(dir)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a cached cert the Server refuses with 401 is dropped and replaced by one exchange', async () => {
    let refuse = false;
    const h = harness((_url, init) =>
      refuse && (init.headers as Record<string, string>).Authorization === 'Bearer cert-1' ? json(401, { error: 'UNAUTHORIZED' }) : json(200, {}),
    );
    const dir = tempDir();
    try {
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      refuse = true; // cert-1 is revoked on the Server
      const res = await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      expect(res.ok).toBe(true);
      expect(h.exchanges).toHaveLength(2);
      expect(h.apiCalls.map(authOf)).toEqual(['Bearer cert-1', 'Bearer cert-1', 'Bearer cert-2']);
      const next = new OidcCertCredential({ source: commandSource(), certCacheDir: dir });
      expect(await next.getToken('https://api.test')).toBe('cert-2');
      expect(h.exchanges).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a cache file others can read, and one written for another source, Server or agent', async () => {
    const h = harness();
    const dir = tempDir();
    try {
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      await new ApiClient('https://other.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(jwtFor('agent-2')), certCacheDir: dir })).request('GET', '/v1/auth/me');
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), agentId: 'x', certCacheDir: dir })).request('GET', '/v1/auth/me');
      expect(h.exchanges).toHaveLength(4);
      expect(cachedFiles(dir)).toHaveLength(4);

      for (const f of cachedFiles(dir)) chmodSync(join(dir, f), 0o644);
      const events: Array<Record<string, unknown>> = [];
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir, log: (e) => events.push(e) })).request('GET', '/v1/auth/me');
      expect(h.exchanges).toHaveLength(5);
      expect(events.map((e) => e.event)).toContain('oidc-cert-cache-ignored');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuseCachedCert false exchanges anyway and refreshes the cache; no certCacheDir writes nothing', async () => {
    const h = harness();
    const dir = tempDir();
    try {
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir, reuseCachedCert: false })).request('GET', '/v1/auth/me');
      expect(h.exchanges).toHaveLength(2);
      const next = new OidcCertCredential({ source: commandSource(), certCacheDir: dir });
      expect(await next.getToken('https://api.test')).toBe('cert-2');

      const memoryOnly = tempDir();
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource() })).request('GET', '/v1/auth/me');
      expect(readdirSync(memoryOnly)).toEqual([]);
      rmSync(memoryOnly, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a cache file an earlier release wrote with an Ed25519 key is ignored, never used, and replaced by a P-384 exchange', async () => {
    const h = harness();
    const dir = tempDir();
    try {
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      const [file] = cachedFiles(dir);
      const path = join(dir, file!);
      // The shape an earlier release wrote: a valid, unexpired cert beside an Ed25519 key.
      const entry = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      const legacy = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
      writeFileSync(path, JSON.stringify({ ...entry, certJws: 'legacy-cert', privateKeyPkcs8: legacy }), { mode: 0o600 });

      const events: Array<Record<string, unknown>> = [];
      const next = new OidcCertCredential({ source: commandSource(), certCacheDir: dir, log: (e) => events.push(e) });
      const res = await new ApiClient('https://api.test', next).request('POST', '/v1/records', { body: { type: 't', criteria: {} } });
      expect(res.ok).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ event: 'oidc-cert-cache-ignored', reason: 'the cached key is not P-384' }));
      expect(h.exchanges).toHaveLength(2);
      expect(h.apiCalls.map(authOf)).not.toContain('Bearer legacy-cert');
      expect(next.publicKeyJwk.kty).toBe('EC');
      const post = h.apiCalls.at(-1)!;
      expect(sigVerifies(h.exchanges[1]!.publicKeyJwk as { x: string; y: string }, String(post.init.body), post.init.headers as Record<string, string>)).toBe(true);

      // The file now holds the P-384 key, and the next command reuses it.
      const replaced = JSON.parse(readFileSync(path, 'utf8')) as { certJws: string };
      expect(replaced.certJws).toBe('cert-2');
      const after = new OidcCertCredential({ source: commandSource(), certCacheDir: dir });
      expect(await after.getToken('https://api.test')).toBe('cert-2');
      expect(after.publicKeyJwk).toEqual(next.publicKeyJwk);
      expect(h.exchanges).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a corrupt cache file is exchanged over', async () => {
    const h = harness();
    const dir = tempDir();
    try {
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      for (const f of cachedFiles(dir)) writeFileSync(join(dir, f), '{not json', { mode: 0o600 });
      await new ApiClient('https://api.test', new OidcCertCredential({ source: commandSource(), certCacheDir: dir })).request('GET', '/v1/auth/me');
      expect(h.exchanges).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
