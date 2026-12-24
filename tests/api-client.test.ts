/**
 * Query serialization for the CLI's own ApiClient.
 *
 * The client ran every query value through `String(value)`, so an object
 * arrived as the literal `[object Object]` and the engine answered 400. That
 * made `criteria[key]=value` and `metadata[key]=value` filters unreachable
 * through `agledger api`, which is the CLI's whole surface for them.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FieldParseError } from '../src/util/field-parser.js';
import { ApiClient } from '../src/api-client.js';
import { DelegationToken, OidcTokenSourceError, type OidcTokenSource } from '../src/oidc.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubOk() {
  const mockFetch = vi.fn().mockResolvedValueOnce(
    Response.json({}, {
      status: 200,
    }),
  );
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

describe('ApiClient query serialization', () => {
  it('expands object params into the API bracket notation', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('GET', '/v1/records/search', {
      query: { metadata: { state: 'blocked' }, criteria: { amount: '750' } },
    });

    const url = decodeURIComponent(mockFetch.mock.calls[0][0] as string);
    expect(url).toContain('metadata[state]=blocked');
    expect(url).toContain('criteria[amount]=750');
    expect(url).not.toContain('[object Object]');
  });

  it('serializes a Date as ISO-8601 and keeps scalars untouched', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('GET', '/v1/records/search', {
      query: { from: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)), superseded: false, limit: 5 },
    });

    const url = decodeURIComponent(mockFetch.mock.calls[0][0] as string);
    expect(url).toContain('from=2026-01-02T03:04:05.000Z');
    expect(url).toContain('superseded=false');
    expect(url).toContain('limit=5');
  });

  it('serializes the numeric bounds and producedBy filters in bracket form', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('GET', '/v1/records/search', {
      query: {
        criteriaGte: { amount: 500 },
        metadataLt: { score: '0.5' },
        producedBy: { modelId: 'm-1', agentSoftware: 'runner' },
        traceId: '0af7651916cd43dd8448eb211c80319c',
        originRecordId: '5b1a2f0e-0000-4000-8000-000000000001',
      },
    });

    const url = decodeURIComponent(mockFetch.mock.calls[0][0] as string);
    expect(url).toContain('criteriaGte[amount]=500');
    expect(url).toContain('metadataLt[score]=0.5');
    expect(url).toContain('producedBy[modelId]=m-1');
    expect(url).toContain('producedBy[agentSoftware]=runner');
    expect(url).toContain('traceId=0af7651916cd43dd8448eb211c80319c');
    expect(url).toContain('originRecordId=5b1a2f0e');
    expect(url).not.toContain('[object Object]');
  });

  it('refuses a query value nested below the bracket form instead of sending [object Object]', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await expect(client.request('GET', '/v1/records/search', { query: { criteriaGte: { amount: { min: 1 } } } })).rejects.toThrow(FieldParseError);
    await expect(client.request('GET', '/v1/records/search', { query: { ids: [{ id: 'a' }] } })).rejects.toThrow(FieldParseError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('drops null and undefined members rather than sending them', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('GET', '/v1/records/search', {
      query: { metadata: { keep: 'yes', gone: null }, skip: undefined },
    });

    const url = decodeURIComponent(mockFetch.mock.calls[0][0] as string);
    expect(url).toContain('metadata[keep]=yes');
    expect(url).not.toContain('gone');
    expect(url).not.toContain('skip');
  });
});

/**
 * Idempotency on POST.
 *
 * The CLI could not send an `Idempotency-Key` at all, so a retry after a
 * timeout created a second record. All 18 routes the engine arms with
 * `idempotent: true` are POST, which is why the header is scoped to POST
 * rather than to every write verb.
 */
describe('ApiClient idempotency', () => {
  it('sends a generated Idempotency-Key on POST', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('POST', '/v1/records', { body: { type: 'x' } });

    const headers = (mockFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('prefers an explicit key so a caller-driven retry dedups', async () => {
    const mockFetch = stubOk();
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('POST', '/v1/records', {
      body: { type: 'x' },
      idempotencyKey: 'retry-of-the-same-work',
    });

    const headers = (mockFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBe('retry-of-the-same-work');
  });

  it('mints a fresh key per call, so two distinct writes never collide', async () => {
    // A Response body reads once, so each call needs its own instance.
    const mockFetch = vi.fn(
      async () =>
        new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', mockFetch);
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('POST', '/v1/records', { body: { type: 'a' } });
    await client.request('POST', '/v1/records', { body: { type: 'b' } });

    const first = (mockFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const second = (mockFetch.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(first['Idempotency-Key']).not.toBe(second['Idempotency-Key']);
  });

  it('omits the header on methods the engine does not arm for idempotency', async () => {
    // A Response body reads once, so each call needs its own instance.
    const mockFetch = vi.fn(
      async () =>
        new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', mockFetch);
    const client = new ApiClient('https://api.test.com', 'key');
    await client.request('GET', '/v1/records');
    await client.request('PATCH', '/v1/records/r1', { body: { reason: 'x' } });
    await client.request('DELETE', '/v1/webhooks/w1');

    for (const call of mockFetch.mock.calls) {
      const headers = (call[1] as RequestInit).headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBeUndefined();
    }
  });
});

describe('AGLedger-On-Behalf-Of delegation token', () => {
  const b64url = (s: string) => Buffer.from(s).toString('base64url');
  const tokenFor = (sub: string, exp: number) =>
    `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify({ sub, exp, act: { sub: 'agent' } }))}.c2ln`;
  const commandPrinting = (token: string): OidcTokenSource => ({
    kind: 'command',
    command: `printf '%s' '${token}'`,
    origin: 'AGLEDGER_ON_BEHALF_OF_CMD',
  });
  const headerOf = (call: unknown[]) =>
    ((call[1] as RequestInit).headers as Record<string, string>)['AGLedger-On-Behalf-Of'];
  const stubMany = () => {
    const mockFetch = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', mockFetch);
    return mockFetch;
  };

  it('is sent on POST and not on GET', async () => {
    const mockFetch = stubMany();
    const token = tokenFor('alice', Math.floor(Date.now() / 1000) + 3600);
    const client = new ApiClient('https://api.test', 'key', '1.0.0', undefined, new DelegationToken(commandPrinting(token)));
    await client.request('POST', '/v1/records', { body: { type: 't' } });
    await client.request('GET', '/v1/records');
    expect(headerOf(mockFetch.mock.calls[0])).toBe(token);
    expect(headerOf(mockFetch.mock.calls[1])).toBeUndefined();
  });

  it('is sent only on the writes the Server seals a delegation on; another write would be refused with 400', async () => {
    const mockFetch = stubMany();
    const token = tokenFor('alice', Math.floor(Date.now() / 1000) + 3600);
    const client = new ApiClient('https://api.test', 'key', '1.0.0', undefined, new DelegationToken(commandPrinting(token)));
    const sealed: Array<[string, string]> = [
      ['PATCH', '/v1/records/rec-1'],
      ['POST', '/v1/records/bulk'],
      ['POST', '/v1/records/rec-1/decline'],
      ['POST', '/v1/records/rec-1/performer-response'],
      ['POST', '/v1/records/rec-1/approve'],
      ['POST', '/v1/records/rec-1/deny'],
      ['POST', '/v1/records/rec-1/revoke'],
      ['POST', '/v1/records/rec-1/redeem'],
      ['POST', '/v1/records/rec-1/references'],
      ['POST', '/v1/records/rec-1/dispute/evidence'],
      ['POST', '/v1/disputes/d-1/resolve'],
      ['POST', '/a2a'],
    ];
    const notSealed: Array<[string, string]> = [
      ['POST', '/v1/webhooks'],
      ['POST', '/v1/schemas'],
      ['POST', '/v1/records/batch'],
      ['POST', '/v1/records/rec-1/references/extra'],
      ['PATCH', '/v1/webhooks/w-1'],
      ['DELETE', '/v1/records/rec-1'],
    ];
    for (const [method, path] of [...sealed, ...notSealed]) await client.request(method, path, { body: {} });
    const sent = mockFetch.mock.calls.map((c) => headerOf(c));
    expect(sent.slice(0, sealed.length)).toEqual(sealed.map(() => token));
    expect(sent.slice(sealed.length)).toEqual(notSealed.map(() => undefined));
  });

  it('is reused until shortly before exp, then read from the source again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agl-obo-'));
    const path = join(dir, 'token');
    let now = 1_000_000_000_000;
    const first = tokenFor('alice', now / 1000 + 120);
    writeFileSync(path, first);
    const source: OidcTokenSource = { kind: 'file', path, origin: 'AGLEDGER_ON_BEHALF_OF_FILE' };
    const delegation = new DelegationToken(source, () => now);
    expect(await delegation.get()).toBe(first);
    const second = tokenFor('alice', now / 1000 + 3600);
    writeFileSync(path, second);
    now += 60_000;
    expect(await delegation.get()).toBe(first);
    now += 40_000; // 20s before exp: inside the 30s margin
    expect(await delegation.get()).toBe(second);
  });

  it('a failing source names its variable and never reaches the network', async () => {
    const mockFetch = stubMany();
    const source: OidcTokenSource = { kind: 'command', command: 'exit 7', origin: 'AGLEDGER_ON_BEHALF_OF_CMD' };
    const client = new ApiClient('https://api.test', 'key', '1.0.0', undefined, new DelegationToken(source));
    const err = (await client.request('POST', '/v1/records', { body: {} }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(OidcTokenSourceError);
    expect(err.message).toContain('AGLEDGER_ON_BEHALF_OF_CMD');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('ApiClient response media types', () => {
  it('hands an NDJSON export page back as the text the Server sent', async () => {
    const page = '{"kind":"metadata","exportDate":"2026-12-04T09:30:00Z"}\n{"kind":"entry","id":"e1"}\n';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(page, { status: 200, headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } }),
      ),
    );
    const client = new ApiClient('https://api.test.com', 'key');
    const res = await client.request('GET', '/v1/audit-vault/export', { query: { format: 'ndjson' } });
    expect(res.body).toEqual({ _raw: page, _contentType: 'application/x-ndjson; charset=utf-8' });
  });

  it('parses application/json and the +json suffix as JSON', async () => {
    const { isJsonMediaType } = await import('../src/api-client.js');
    expect(isJsonMediaType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonMediaType('application/problem+json')).toBe(true);
    expect(isJsonMediaType('application/x-ndjson; charset=utf-8')).toBe(false);
    expect(isJsonMediaType('text/html')).toBe(false);
  });
});
