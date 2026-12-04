import { FieldParseError } from './util/field-parser.js';
import type { DelegationToken, OidcCertCredential } from './oidc.js';
import { sealsDelegation } from './util/delegated-routes.js';

export interface ApiResponse {
  status: number;
  body: unknown;
  ok: boolean;
}

/**
 * A query value as text. The bracket form goes one level deep
 * (`criteriaGte[amount]=500`), so an object or array below that has no wire
 * form; it is refused rather than sent as `[object Object]`, which the Server
 * would read as a filter on that literal string.
 */
function queryText(name: string, value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  throw new FieldParseError(name, 'a query parameter goes one level deep (a.b=v becomes a[b]=v); a nested object or array has no query-string form');
}

/**
 * Serialize one query parameter.
 *
 * A plain object becomes the API's bracket notation (`metadata[key]=value`),
 * which is what the `criteria` and `metadata` filters on
 * GET /v1/records/search expect. Running it through `String(value)` instead
 * sent the literal `[object Object]`, so every such filter returned 400.
 *
 * A Date becomes ISO-8601 rather than the JS locale form, which the date-time
 * query params reject.
 */
function appendQueryParam(search: URLSearchParams, key: string, value: unknown): void {
  if (value instanceof Date) {
    search.set(key, value.toISOString());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === undefined || item === null) continue;
      search.append(key, queryText(key, item));
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [sub, subValue] of Object.entries(value as Record<string, unknown>)) {
      if (subValue === undefined || subValue === null) continue;
      search.set(`${key}[${sub}]`, queryText(`${key}.${sub}`, subValue));
    }
    return;
  }
  search.set(key, queryText(key, value));
}

/**
 * The query string a GET or DELETE carries, for a params value. Anything that
 * has no query form is refused: a body that is not an object (`--data '[1,2]'`
 * would send `?0=1&1=2`) and a null (the wire omits it, so a dry run that showed
 * it would describe a request that is not sent).
 */
export function queryParams(query: unknown): URLSearchParams {
  const search = new URLSearchParams();
  if (query === undefined) return search;
  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    throw new FieldParseError('query', 'a GET or DELETE query must be a JSON object of parameters (key=value pairs)');
  }
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (v === null) {
      throw new FieldParseError(k, 'null has no query-string form; leave the parameter out');
    }
    appendQueryParam(search, k, v);
  }
  return search;
}

/**
 * Which credential a 401 is about, read from the Server's error body.
 *
 * - A delegation token the Server refused names the header or the delegation
 *   (`AGLedger-On-Behalf-Of: ...`, `Delegation token could not be validated`).
 * - A body signature it refused names `X-Agent-Signature`.
 * - Anything else is about the bearer itself.
 */
export function classify401(body: unknown): 'delegation' | 'agent-signature' | 'bearer' {
  const b = (body ?? {}) as Record<string, unknown>;
  const text = typeof b.detail === 'string' ? b.detail : '';
  if (/x-agent-signature/i.test(text)) return 'agent-signature';
  if (/on-behalf-of|delegation/i.test(text)) return 'delegation';
  return 'bearer';
}

export class ApiClient {
  private readonly apiUrl: string;
  /** An API key, an OIDC cert credential, or null. Null sends no
   *  Authorization header: the Server's discovery surfaces (/health, /llms.txt,
   *  /openapi.json, /v1/conformance) answer unauthenticated, and an agent
   *  holding only a URL must be able to reach them. */
  private readonly auth: string | OidcCertCredential | null;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  /** Sent as `AGLedger-On-Behalf-Of` on the writes that seal a delegation
   *  (see sealsDelegation); the Server refuses it on any other write. */
  private readonly onBehalfOf: DelegationToken | null;

  constructor(
    apiUrl: string,
    auth: string | OidcCertCredential | null,
    version = '0.0.0',
    timeoutMs = 30_000,
    onBehalfOf: DelegationToken | null = null,
  ) {
    this.apiUrl = apiUrl.replace(/\/+$/, '');
    this.auth = auth;
    this.userAgent = `agledger-cli/${version}`;
    this.timeoutMs = timeoutMs;
    this.onBehalfOf = onBehalfOf;
  }

  /** True when requests go out with no Authorization header. */
  get isAnonymous(): boolean {
    return this.auth === null;
  }

  /** The OIDC credential in use, if any, so `auth` can show the cert identity. */
  get credential(): OidcCertCredential | null {
    return this.auth !== null && typeof this.auth === 'object' ? this.auth : null;
  }

  /** The base URL requests go to. Surfaced so a network failure can name the
   *  host it actually tried instead of a bare "fetch failed". */
  get baseUrl(): string {
    return this.apiUrl;
  }

  async request(
    method: string,
    path: string,
    options?: {
      query?: Record<string, unknown>;
      body?: unknown;
      idempotencyKey?: string;
    },
  ): Promise<ApiResponse> {
    // Reject protocol-relative paths ("//host/...") because with `new URL` they would
    // be resolved against the base's protocol and silently retarget the request
    // to an attacker-controlled host. A legitimate API path starts with a single
    // "/". Callers (api.ts) guarantee a leading slash.
    if (path.startsWith('//')) {
      throw new Error(`Invalid path '${path}': protocol-relative paths are not allowed`);
    }

    // Concatenate rather than `new URL(path, base)` so any base-URL path prefix
    // (e.g. an API gateway mount point) is preserved instead of being dropped.
    // `apiUrl` has trailing slashes stripped; `path` is guaranteed leading-slash.
    const url = new URL(this.apiUrl + path);

    if (options?.query) {
      for (const [k, v] of queryParams(options.query)) url.searchParams.append(k, v);
    }

    // Serialized once: with a cert credential the agent signature covers these
    // exact bytes, so the body that is hashed must be the body that is sent.
    const body = options?.body !== undefined ? JSON.stringify(options.body) : undefined;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    // POST is the only method the API arms for idempotency: all 18 routes that
    // declare `idempotent: true` are POST, and on any other method the header is
    // ignored. A generated key makes the CLI's own writes replay-safe by default;
    // a caller retrying the same logical operation across processes passes its
    // own key so the second attempt dedups instead of creating a second record.
    const isPost = method.toUpperCase() === 'POST';
    if (isPost) {
      headers['Idempotency-Key'] = options?.idempotencyKey ?? crypto.randomUUID();
    }
    const delegation = sealsDelegation(method, path) ? this.onBehalfOf : null;
    if (delegation) headers['AGLedger-On-Behalf-Of'] = await delegation.get();

    const credential = this.credential;
    if (typeof this.auth === 'string') {
      headers.Authorization = `Bearer ${this.auth}`;
    }
    // The bearer comes first: the first getToken of a process can adopt a
    // cached cert, which brings its own key, and the body must be signed under
    // the key of the cert sent with it.
    const bearer = credential ? await credential.getToken(this.apiUrl) : null;
    if (credential && body !== undefined) {
      Object.assign(headers, credential.signBody(body));
    }
    const withBearer = (token: string | null) => (token ? { ...headers, Authorization: `Bearer ${token}` } : headers);
    const first = await this.send(url, method, withBearer(bearer), body);
    if (first.status !== 401) return first;

    // One retry at most, and only when something the CLI holds can be renewed.
    // The retry reuses the Idempotency-Key: a 401 means nothing was processed.
    switch (classify401(first.body)) {
      case 'agent-signature':
        // The key did not change, so re-sending the same signature cannot help.
        return first;
      case 'delegation': {
        if (!delegation) return first;
        const token = await delegation.get(true);
        return this.send(url, method, { ...withBearer(bearer), 'AGLedger-On-Behalf-Of': token }, body);
      }
      case 'bearer': {
        // A cert the Server stops accepting (expired, revoked, clock skew) gets
        // one re-exchange. A second 401 is reported as it came.
        if (!credential || !bearer) return first;
        const renewed = await credential.getToken(this.apiUrl, bearer);
        // Signed again so the signature always pairs with the cert it rides with.
        if (body !== undefined) Object.assign(headers, credential.signBody(body));
        return this.send(url, method, withBearer(renewed), body);
      }
    }
  }

  private async send(
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<ApiResponse> {

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(url.toString(), {
        method,
        headers,
        body,
        signal: controller.signal,
      });

      const contentType = res.headers.get('content-type') ?? '';
      let resBody: unknown;

      if (isJsonMediaType(contentType)) {
        resBody = await res.json();
      } else {
        const text = await res.text();
        resBody = { _raw: text, _contentType: contentType };
      }

      return { status: res.status, body: resBody, ok: res.ok };
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * A JSON body is `application/json` or a `+json` suffix (RFC 6839), such as the
 * Server's `application/problem+json`. A substring test also matched
 * `application/x-ndjson`, so an NDJSON export page (one JSON document per line)
 * was parsed as a single document and failed.
 */
export function isJsonMediaType(contentType: string): boolean {
  const media = contentType.split(';')[0].trim().toLowerCase();
  return media === 'application/json' || media.endsWith('+json');
}
