/**
 * OIDC cert credential: exchanges a customer IdP token for a short-lived,
 * Server-signed cert (`POST /v1/auth/oidc/cert`) and signs request bodies with
 * the key bound to it.
 *
 * The Server budgets exchanges per source address, so the cert is reused
 * across invocations: with a `certCacheDir`, each exchanged cert is written
 * there with the P-384 private key it binds (mode 0600, in a 0700 directory)
 * and read back by the next command until its refresh point, as the AWS CLI,
 * gcloud and kubectl cache short-lived credentials. Without one, the key pair
 * and the cert live in memory for one invocation. The token source is called
 * for EVERY exchange: the Server refuses a token id it has already exchanged
 * (409), so a token is never reused.
 */

import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { chmod, link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Env vars the CLI reads a token source from. The MCP server reads the same names. */
export const OIDC_ENV = {
  TOKEN_CMD: 'AGLEDGER_OIDC_TOKEN_CMD',
  TOKEN_FILE: 'AGLEDGER_OIDC_TOKEN_FILE',
  AGENT_ID: 'AGLEDGER_OIDC_AGENT_ID',
  /** A JWK Set file every cert exchange adds its public key to, for `agledger verify --agent-keys`. */
  AGENT_KEYS_FILE: 'AGLEDGER_AGENT_KEYS_FILE',
  /** `0`, `false` or `off` keeps the cert and its key in memory only (one exchange per command). */
  CERT_CACHE: 'AGLEDGER_OIDC_CERT_CACHE',
} as const;

/**
 * Env vars naming an RFC 8693 delegation token, sent as `AGLedger-On-Behalf-Of`
 * when the work is done for a person or another party. The MCP server reads
 * the same names.
 */
export const ON_BEHALF_OF_ENV = {
  CMD: 'AGLEDGER_ON_BEHALF_OF_CMD',
  FILE: 'AGLEDGER_ON_BEHALF_OF_FILE',
} as const;

export type OidcTokenSource =
  | { kind: 'command'; command: string; /** Where the command came from, for errors and --verbose. */ origin: string }
  | { kind: 'file'; path: string; origin: string };

/** The token source could not produce a token. `origin` names the variable or profile. */
export class OidcTokenSourceError extends Error {
  constructor(
    message: string,
    readonly origin: string,
    readonly kind: OidcTokenSource['kind'],
  ) {
    super(message);
    this.name = 'OidcTokenSourceError';
  }
}

/** The Server refused the exchange. `body` is its error response with the token scrubbed out. */
export class OidcExchangeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
    readonly origin: string,
  ) {
    super(message);
    this.name = 'OidcExchangeError';
  }
}

/** The agent keys file could not be read or written; nothing was signed under the new key. */
export class AgentKeysFileError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message);
    this.name = 'AgentKeysFileError';
  }
}

/** An ECDSA P-384 public key as the cert exchange sends it. */
export interface AgentPublicKeyJwk {
  kty: 'EC';
  crv: 'P-384';
  x: string;
  y: string;
}

/**
 * Add one exchanged cert's public key to the JWK Set at `path`, creating the
 * file if needed. The file is `{ keys: [{ publicKeyJwk, certId, agentId,
 * issuedAt, expiresAt }, ...] }`, the shape `agledger verify --agent-keys`,
 * `agledger-verify --agent-keys` and the SDKs' `agentKeys` read. A key already
 * listed is not added twice. Written through a temp file and a rename, so a
 * crash never leaves half a file; a file that does not hold a `keys` list is
 * refused rather than overwritten. The read and the write happen under
 * `<path>.lock` (see {@link withKeysFileLock}), so commands running at once
 * against one file each add their key.
 */
export async function recordAgentKey(path: string, entry: { publicKeyJwk: AgentPublicKeyJwk } & Record<string, unknown>): Promise<void> {
  await withKeysFileLock(path, () => appendAgentKey(path, entry));
}

/** Bounds on the agent keys file lock. Mutable so tests can shorten them. */
export const KEYS_FILE_LOCK = {
  /** How long to wait for another process to release the lock. */
  waitMs: 15_000,
  /** A lock older than this was left by a process that died holding it. */
  staleMs: 10_000,
};

/**
 * Run `fn` holding `<path>.lock`, an exclusively created file. The holder
 * deletes it when done. A lock older than `KEYS_FILE_LOCK.staleMs` is taken
 * over: it is renamed aside (atomic, so only one waiter wins) and the rename
 * is undone if what moved was a fresh lock rather than the stale one. The
 * MCP server takes the same lock on the same file.
 */
async function withKeysFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + KEYS_FILE_LOCK.waitMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try {
      await (await open(lock, 'wx')).close();
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw new AgentKeysFileError(`Cannot create the agent keys file lock ${lock} (${code ?? String(err)}).`, path);
      }
    }
    if (await breakStaleLock(lock)) continue;
    if (Date.now() >= deadline) {
      throw new AgentKeysFileError(
        `The agent keys file ${path} stayed locked by another process for ${KEYS_FILE_LOCK.waitMs / 1000}s. If no agledger process is running, delete ${lock}.`,
        path,
      );
    }
    await new Promise((r) => setTimeout(r, delay + Math.random() * delay));
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

/** Remove `lock` if it is stale. True when the caller should try to take it again. */
async function breakStaleLock(lock: string): Promise<boolean> {
  let seen;
  try {
    seen = await stat(lock);
  } catch {
    return true; // Released between our open and stat.
  }
  if (Date.now() - seen.mtimeMs <= KEYS_FILE_LOCK.staleMs) return false;
  const aside = `${lock}.${process.pid}.${Date.now()}.stale`;
  try {
    await rename(lock, aside);
  } catch {
    return true; // Another waiter moved it first.
  }
  const moved = await stat(aside).catch(() => null);
  if (moved !== null && moved.ino !== seen.ino) {
    // A waiter replaced the stale lock between our stat and rename: put its
    // lock back. If the path was taken again meanwhile, that holder keeps it.
    await link(aside, lock).catch(() => {});
  }
  await rm(aside, { force: true });
  return true;
}

async function appendAgentKey(path: string, entry: { publicKeyJwk: AgentPublicKeyJwk } & Record<string, unknown>): Promise<void> {
  let doc: { keys: unknown[] } = { keys: [] };
  let text: string | null = null;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AgentKeysFileError(`Cannot read the agent keys file ${path} (${(err as NodeJS.ErrnoException).code ?? String(err)}).`, path);
    }
  }
  if (text !== null && text.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AgentKeysFileError(`The agent keys file ${path} is not JSON; it was left as it is.`, path);
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as { keys?: unknown }).keys)) {
      throw new AgentKeysFileError(`The agent keys file ${path} does not hold a {"keys": [...]} JWK Set; it was left as it is.`, path);
    }
    doc = parsed as { keys: unknown[] };
  }
  const { x, y } = entry.publicKeyJwk;
  const listed = doc.keys.some((k) => {
    const jwk = k !== null && typeof k === 'object' && 'publicKeyJwk' in k ? k.publicKeyJwk : k;
    if (jwk === null || typeof jwk !== 'object') return false;
    const listedKey = jwk as { x?: unknown; y?: unknown };
    return listedKey.x === x && listedKey.y === y;
  });
  if (listed) return;
  doc.keys.push(entry);
  const temp = join(dirname(path), `.${process.pid}.${Date.now()}.agent-keys.tmp`);
  try {
    await writeFile(temp, JSON.stringify(doc, null, 2) + '\n');
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw new AgentKeysFileError(`Cannot write the agent keys file ${path} (${(err as NodeJS.ErrnoException).code ?? String(err)}).`, path);
  }
}

/** A UUID in lowercase; anything else as given. */
function lowercaseUuid(value: string | undefined): string | undefined {
  return value !== undefined && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : value;
}

/** The mint instant a cert JWS signs as `iat`, in milliseconds, or undefined when it carries none. */
function mintedAt(certJws: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(certJws.split('.')[1] ?? '', 'base64url').toString('utf8')) as { iat?: unknown };
    return typeof payload.iat === 'number' && Number.isFinite(payload.iat) ? payload.iat * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** The `cert` object from a 201 exchange response. Carried verbatim; the CLI reads only the times. */
export type CertInfo = Record<string, unknown> & { issuedAt?: string; expiresAt?: string };

export interface OidcCertCredentialOptions {
  source: OidcTokenSource;
  agentId?: string;
  /**
   * A JWK Set file each exchanged cert's public key is added to before the
   * cert is used (see {@link recordAgentKey}), so the agent signatures this
   * CLI seals can be re-verified offline with `--agent-keys`.
   */
  agentKeysFile?: string;
  /** Re-exchange once this fraction of the cert's lifetime has passed. Default 0.5. */
  refreshFraction?: number;
  /**
   * A directory to keep the exchanged cert in between invocations, with the
   * private key it binds (see {@link OidcCertCredential}). Unset: memory only.
   */
  certCacheDir?: string;
  /** Read a cached cert before exchanging. Default true; `login` sets false so it really exchanges. */
  reuseCachedCert?: boolean;
  /** Diagnostics sink for --verbose. Never receives a token, cert or key. */
  log?: (event: Record<string, unknown>) => void;
  /** Injectable for tests. */
  now?: () => number;
  fetch?: typeof fetch;
  userAgent?: string;
  timeoutMs?: number;
}

/** Bounds on a token command. Mutable so tests can shorten the timeout. */
export const TOKEN_COMMAND_LIMITS = {
  timeoutMs: 60_000,
  /** A JWT is a few KiB at most; anything past this is not one token. */
  stdoutBytes: 64 * 1024,
};
const STDERR_LIMIT = 2_000;
/** A compact JWS: three base64url segments, the first a JSON header (`eyJ`). */
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;

/** Replace anything shaped like a JWT with a placeholder. Token command stderr
 *  and Server error bodies are surfaced to the user, and either can carry one. */
export function redactTokens(text: string): string {
  return text.replaceAll(JWT_PATTERN, '<redacted-token>');
}

/** Deep-copy a JSON value with every string passed through `redactTokens`,
 *  and any string equal to or containing `token` replaced. The Server's
 *  validation errors echo the offending input back, which for this route is
 *  the OIDC token. */
export function scrub(value: unknown, token?: string): unknown {
  if (typeof value === 'string') {
    const cut = token && token.length > 0 ? value.split(token).join('<redacted-token>') : value;
    return redactTokens(cut);
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, token));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, token)]));
  }
  return value;
}

function runTokenCommand(source: Extract<OidcTokenSource, { kind: 'command' }>): Promise<string> {
  return new Promise((resolve, reject) => {
    // Detached puts the shell in its own process group, so a timeout can kill
    // the whole pipeline (`a | b`) rather than only the shell and orphan the rest.
    const child = spawn(source.command, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(child.pid);
      reject(new OidcTokenSourceError(`${source.origin}: ${message}`, source.origin, source.kind));
    };
    const { timeoutMs, stdoutBytes } = TOKEN_COMMAND_LIMITS;
    const timer = setTimeout(
      () => fail(`the token command did not finish within ${timeoutMs / 1000}s.`),
      timeoutMs,
    );
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d;
      if (stdout.length > stdoutBytes) {
        fail(`the token command printed more than ${stdoutBytes / 1024} KiB. Expected one JWT on stdout.`);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < STDERR_LIMIT * 2) stderr += d;
    });
    child.on('error', (err) => fail(`could not run the token command: ${err.message}`));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        clearTimeout(timer);
        resolve(stdout);
        return;
      }
      const trimmed = redactTokens(stderr.trim()).slice(0, STDERR_LIMIT);
      const how = signal ? `was killed by ${signal}` : `exited ${code}`;
      fail(`the token command ${how}${trimmed ? `. stderr: ${trimmed}` : ' with no stderr output.'}`);
    });
  });
}

/** SIGKILL a detached child's whole process group. Already gone is fine. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group has exited.
  }
}

async function readTokenFile(source: Extract<OidcTokenSource, { kind: 'file' }>): Promise<string> {
  try {
    return await readFile(source.path, 'utf8');
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    throw new OidcTokenSourceError(
      `${source.origin}: cannot read the token file ${source.path}${typeof code === 'string' ? ` (${code})` : ''}.`,
      source.origin,
      source.kind,
    );
  }
}

/** What a token is for, so a missing `sub` is explained in the right terms. */
export type TokenPurpose = 'cert-exchange' | 'delegation';

const SUB_ROLE: Record<TokenPurpose, string> = {
  'cert-exchange': 'which the proof of possession for the cert exchange signs',
  delegation: 'which names the party the work is done on behalf of',
};

/** Call the token source once and return a validated compact JWT plus its `sub` and payload. */
export async function fetchOidcToken(
  source: OidcTokenSource,
  purpose: TokenPurpose = 'cert-exchange',
): Promise<{ token: string; sub: string; payload: Record<string, unknown> }> {
  const raw = source.kind === 'command' ? await runTokenCommand(source) : await readTokenFile(source);
  const token = raw.trim();
  const what = source.kind === 'command' ? 'the token command printed' : 'the token file holds';
  if (token.length === 0) {
    throw new OidcTokenSourceError(
      `${source.origin}: ${what} nothing. Expected one OIDC JWT.`,
      source.origin,
      source.kind,
    );
  }
  const parts = token.split('.');
  let payload: Record<string, unknown> = {};
  if (parts.length === 3 && parts[1]) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (parsed !== null && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
  } else {
    // Do not echo the output: if it is a token in some other shape, it would
    // land in the error message.
    throw new OidcTokenSourceError(
      `${source.origin}: ${what} ${token.length} characters that are not a compact JWT (header.payload.signature).`,
      source.origin,
      source.kind,
    );
  }
  const sub = payload.sub;
  if (typeof sub !== 'string' || sub.length === 0) {
    throw new OidcTokenSourceError(
      `${source.origin}: the JWT has no readable \`sub\` claim, ${SUB_ROLE[purpose]}.`,
      source.origin,
      source.kind,
    );
  }
  return { token, sub, payload };
}

/**
 * One cert credential. Generates its key pair on construction, exchanges on
 * first use, re-exchanges past the refresh point or when forced (a 401), and
 * shares one in-flight exchange between concurrent callers.
 */
export class OidcCertCredential {
  readonly source: OidcTokenSource;
  private readonly agentId: string | undefined;
  private readonly agentKeysFile: string | undefined;
  private readonly refreshFraction: number;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly certCacheDir: string | undefined;
  private readonly reuseCachedCert: boolean;
  private privateKey: KeyObject;
  private publicJwk: AgentPublicKeyJwk;
  private cacheRead = false;

  private certJws: string | null = null;
  private certInfo: CertInfo | null = null;
  /** Local clock times, from when the cert was received: the Server's clock may differ. */
  private refreshAt = 0;
  private expiresAt = 0;
  private inflight: Promise<string> | null = null;
  private exchanges = 0;

  constructor(options: OidcCertCredentialOptions) {
    this.source = options.source;
    // The Server takes a UUID in a JSON body in lowercase only.
    this.agentId = lowercaseUuid(options.agentId) || undefined;
    this.agentKeysFile = options.agentKeysFile || undefined;
    this.refreshFraction = options.refreshFraction ?? 0.5;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.userAgent = options.userAgent ?? 'agledger-cli';
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.certCacheDir = options.certCacheDir || undefined;
    this.reuseCachedCert = options.reuseCachedCert ?? true;
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    this.privateKey = privateKey;
    this.publicJwk = p384PublicJwk(publicKey);
  }

  /** The cert from the most recent exchange, as the Server returned it. */
  get cert(): CertInfo | null {
    return this.certInfo;
  }

  /**
   * The public half of this credential's key pair, as sent at the exchange.
   * The Server's cert carries only its thumbprint; this is the key
   * `agledger verify --agent-keys` needs to re-verify what the agent signed.
   */
  get publicKeyJwk(): AgentPublicKeyJwk {
    return { ...this.publicJwk };
  }

  /** How many exchanges this credential has performed. */
  get exchangeCount(): number {
    return this.exchanges;
  }

  /**
   * A bearer for the next request: the cached cert, or a fresh one when none
   * is held or the refresh point has passed. Pass `rejected` (the bearer the
   * Server just refused with 401) to force a re-exchange; when a concurrent
   * request has already replaced that cert, the replacement is returned
   * instead of exchanging again.
   */
  async getToken(baseUrl: string, rejected?: string): Promise<string> {
    if (!this.cacheRead) {
      this.cacheRead = true;
      if (this.reuseCachedCert) await this.adoptCachedCert(baseUrl);
    }
    const forced = rejected !== undefined && rejected === this.certJws;
    // The Server refused the cached cert (revoked, or its key rotated): never offer it again.
    if (forced) await this.dropCachedCert(baseUrl);
    if (!forced && this.certJws !== null && this.now() < this.refreshAt) return this.certJws;
    if (!this.inflight) {
      const reason = forced ? 'rejected-401' : this.certJws === null ? 'initial' : 'refresh-point';
      this.inflight = this.exchange(baseUrl, reason).finally(() => {
        this.inflight = null;
      });
    }
    if (forced || this.certJws === null) return this.inflight;
    // A refresh-point exchange that fails (IdP down, a token file that has not
    // rotated yet, 429, 5xx) is not fatal while the current cert is still
    // valid: keep using it and try again on the next request.
    const current = this.certJws;
    try {
      return await this.inflight;
    } catch (err) {
      if (this.now() < this.expiresAt) {
        // Back off before the next attempt so a stuck source is not re-run on
        // every request (the exchange route is rate-limited per IP).
        this.refreshAt = this.now() + Math.min(30_000, (this.expiresAt - this.now()) / 2);
        this.log({
          event: 'oidc-refresh-deferred',
          source: this.source.origin,
          reason: err instanceof Error ? err.message : String(err),
          certExpiresInSeconds: Math.floor((this.expiresAt - this.now()) / 1000),
        });
        return current;
      }
      throw err;
    }
  }

  /** The agent signature headers for a request body, over the exact bytes sent. */
  signBody(body: string): Record<string, string> {
    const hex = createHash('sha256').update(body, 'utf8').digest('hex');
    return {
      'X-Agent-Signature-Content-Hash': `sha256:${hex}`,
      'X-Agent-Signature': this.signAgent(`agledger.agent.sig.v1\n${hex}`),
    };
  }

  /** ES384 over `input`: the 96-byte IEEE P1363 r||s (not DER), standard base64. */
  private signAgent(input: string): string {
    return sign('sha384', Buffer.from(input, 'utf8'), { key: this.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  }

  private async exchange(baseUrl: string, reason: string): Promise<string> {
    const { token, sub } = await fetchOidcToken(this.source);
    const proofOfPossession = this.signAgent(`agledger.oidc.cert.v1\n${sub}`);
    const body = {
      oidcToken: token,
      publicKeyJwk: this.publicKeyJwk,
      proofOfPossession,
      ...(this.agentId ? { agentId: this.agentId } : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    let parsed: unknown;
    try {
      res = await this.fetchImpl(`${baseUrl}/v1/auth/oidc/cert`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': this.userAgent,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { _raw: text };
      }
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const clean = scrub(parsed, token) as Record<string, unknown>;
      const detail = typeof clean.detail === 'string' ? clean.detail : '';
      // The Server exchanges a token id once. A token file returns the same
      // token until whatever writes it rotates it, so every CLI run after the
      // first lands here until then.
      // Each CLI command spends one exchange, and the Server budgets
      // exchanges per source address, not per identity.
      const reuseHint =
        res.status === 409 && this.source.kind === 'file'
          ? ` The file at ${this.source.path} still holds a token this Server has already exchanged, and each token can be exchanged once. ` +
            'Run again after the file rotates, or set AGLEDGER_OIDC_TOKEN_CMD to a command that mints a new token each run (for example `kubectl create token <service-account>`).'
          : res.status === 429
            ? ' The Server budgets cert exchanges per source address (by default 30 a minute), shared by every OIDC caller behind that address. ' +
              `Wait for the window to pass, leave the cert cache on (${OIDC_ENV.CERT_CACHE} unset) so commands reuse one cert, use an agent API key, or ask the operator to raise RATE_LIMIT_POST_OIDC_CERT or list this host in RATE_LIMIT_EXEMPT_IPS.`
            : '';
      throw new OidcExchangeError(
        `OIDC cert exchange failed (token from ${this.source.origin}): POST /v1/auth/oidc/cert returned ${res.status}${detail ? `: ${detail}` : ''}${reuseHint ? `.${reuseHint}` : ''}`,
        res.status,
        clean,
        this.source.origin,
      );
    }

    const out = parsed as { certJws?: unknown; cert?: CertInfo };
    if (typeof out.certJws !== 'string' || !out.cert) {
      throw new OidcExchangeError(
        `OIDC cert exchange failed (token from ${this.source.origin}): the ${res.status} response carried no certJws.`,
        res.status,
        scrub(parsed, token),
        this.source.origin,
      );
    }
    const issued = mintedAt(out.certJws) ?? Date.parse(String(out.cert.issuedAt));
    const expires = Date.parse(String(out.cert.expiresAt));
    const lifetime = Number.isFinite(issued) && Number.isFinite(expires) ? expires - issued : 0;
    // The lifetime is the Server's, from the mint to expiresAt, timed from
    // local receipt, so a local clock that disagrees with the Server's neither
    // re-exchanges on every request nor holds a cert past its end. The mint is
    // the `iat` the cert signs: `cert.issuedAt` is the start of validity, which
    // a Server sets before the mint to cover a replica whose clock is behind,
    // and time counted from it would outlast the cert. A cert whose times do
    // not parse is used for this request and re-exchanged next time.
    // Recorded before the cert is used, so nothing is signed under a key the
    // file does not list. A write that fails stops the command here.
    if (this.agentKeysFile !== undefined) {
      await recordAgentKey(this.agentKeysFile, {
        publicKeyJwk: this.publicKeyJwk,
        certId: out.cert.id,
        agentId: out.cert.agentId,
        issuedAt: out.cert.issuedAt,
        expiresAt: out.cert.expiresAt,
      });
    }
    const received = this.now();
    this.refreshAt = lifetime > 0 ? received + this.refreshFraction * lifetime : 0;
    this.expiresAt = lifetime > 0 ? received + lifetime : 0;
    this.certJws = out.certJws;
    this.certInfo = out.cert;
    this.exchanges += 1;
    this.log({
      event: 'oidc-exchange',
      reason,
      source: this.source.origin,
      certId: out.cert.id,
      agentId: out.cert.agentId,
      oidcSub: out.cert.oidcSub,
      issuedAt: out.cert.issuedAt,
      expiresAt: out.cert.expiresAt,
      ...(this.agentKeysFile !== undefined ? { agentKeysFile: this.agentKeysFile } : {}),
    });
    await this.storeCachedCert(baseUrl);
    return out.certJws;
  }

  /** The cache file for this Server, token source, agent and keys file: any of them changing means a different cert. */
  private cachePath(baseUrl: string): string | undefined {
    if (this.certCacheDir === undefined) return undefined;
    const identity = JSON.stringify([
      baseUrl,
      this.source.kind,
      this.source.kind === 'command' ? this.source.command : this.source.path,
      this.agentId ?? null,
      this.agentKeysFile ?? null,
    ]);
    return join(this.certCacheDir, `${createHash('sha256').update(identity).digest('hex').slice(0, 32)}.json`);
  }

  /**
   * Take the cached cert and its key when one is there and still before its
   * refresh point. A file anyone else can read or write, or one this user
   * does not own, is ignored, as ssh ignores such a key; so is anything that
   * does not parse, and a key that is not P-384 (an earlier release cached an
   * Ed25519 key, which a Server from 4.0.0 no longer binds: the next exchange
   * replaces that file).
   */
  private async adoptCachedCert(baseUrl: string): Promise<void> {
    const path = this.cachePath(baseUrl);
    if (path === undefined) return;
    try {
      const info = await stat(path);
      const uid = process.getuid?.();
      if ((info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) {
        this.log({ event: 'oidc-cert-cache-ignored', reason: 'the cache file is readable or writable by others, or owned by another user', path });
        return;
      }
      const entry = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      if (
        entry.v !== 1 ||
        typeof entry.certJws !== 'string' ||
        entry.cert === null ||
        typeof entry.cert !== 'object' ||
        typeof entry.privateKeyPkcs8 !== 'string' ||
        typeof entry.refreshAt !== 'number' ||
        typeof entry.expiresAt !== 'number'
      ) {
        return;
      }
      if (this.now() >= entry.refreshAt || this.now() >= entry.expiresAt) return;
      const privateKey = createPrivateKey({ key: Buffer.from(entry.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8' });
      if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'secp384r1') {
        this.log({ event: 'oidc-cert-cache-ignored', reason: 'the cached key is not P-384', path });
        return;
      }
      this.privateKey = privateKey;
      this.publicJwk = p384PublicJwk(createPublicKey(privateKey));
      this.certJws = entry.certJws;
      this.certInfo = entry.cert as CertInfo;
      this.refreshAt = entry.refreshAt;
      this.expiresAt = entry.expiresAt;
      this.log({
        event: 'oidc-cert-reused',
        source: this.source.origin,
        certId: this.certInfo.id,
        agentId: this.certInfo.agentId,
        expiresAt: this.certInfo.expiresAt,
      });
    } catch {
      // No cache file, or one that cannot be used: exchange as if there were none.
    }
  }

  /** Write the current cert and its key, 0600, through a temp file and a rename. A failure costs only the reuse. */
  private async storeCachedCert(baseUrl: string): Promise<void> {
    const path = this.cachePath(baseUrl);
    if (path === undefined || this.certJws === null || this.refreshAt === 0) return;
    const dir = dirname(path);
    const temp = join(dir, `.${process.pid}.${Date.now()}.cert.tmp`);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      const entry = {
        v: 1,
        certJws: this.certJws,
        cert: this.certInfo,
        privateKeyPkcs8: this.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        refreshAt: this.refreshAt,
        expiresAt: this.expiresAt,
      };
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(entry));
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      this.log({ event: 'oidc-cert-cache-write-failed', path, reason: (err as NodeJS.ErrnoException).code ?? String(err) });
    }
  }

  private async dropCachedCert(baseUrl: string): Promise<void> {
    const path = this.cachePath(baseUrl);
    if (path !== undefined) await rm(path, { force: true }).catch(() => {});
  }
}

/** The public key as exactly the members the Server binds. */
function p384PublicJwk(publicKey: KeyObject): AgentPublicKeyJwk {
  const jwk = publicKey.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') throw new Error('A P-384 public key exported without x and y.');
  return { kty: 'EC', crv: 'P-384', x: jwk.x, y: jwk.y };
}

/** Delete every cached cert under `dir`. `logout` calls it; nothing else needs to. */
export async function clearCertCache(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/**
 * The delegation token for one invocation, read from its source on first use.
 * Unlike the cert exchange, the Server never deduplicates a delegation token,
 * so one is reused until shortly before its `exp` and then read again. A token
 * with no `exp` is read again for every request, since nothing says how long
 * it stays good.
 */
export class DelegationToken {
  private cached: { token: string; expMs: number } | null = null;

  constructor(
    readonly source: OidcTokenSource,
    private readonly now: () => number = Date.now,
  ) {}

  /** The token to send. `reread` skips the cache: the Server just refused the last one. */
  async get(reread = false): Promise<string> {
    if (!reread && this.cached && this.cached.expMs - this.now() > 30_000) return this.cached.token;
    const { token, payload } = await fetchOidcToken(this.source, 'delegation');
    const exp = typeof payload.exp === 'number' ? payload.exp * 1000 : null;
    if (exp !== null && exp <= this.now()) {
      this.cached = null;
      throw new OidcTokenSourceError(
        `${this.source.origin}: the delegation token expired at ${new Date(exp).toISOString()}. Supply a current one.`,
        this.source.origin,
        this.source.kind,
      );
    }
    this.cached = exp === null ? null : { token, expMs: exp };
    return token;
  }
}
