/**
 * AGLedger CLI: base command with dual-mode output, auth, and error forwarding.
 * The CLI is a thin pass-through over the API; this base exists to make that
 * pass-through consistent (same exit codes, same error shape, same output modes).
 *
 * NO_COLOR (no-color.org): the CLI emits plain JSON to both stdout (results)
 * and stderr (errors) with no ANSI escapes of its own, so it is trivially
 * NO_COLOR-conformant by construction, as is the help text.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command, ExitError, Flags, beforeTerminator } from './cli/index.js';
import { ApiClient } from './api-client.js';
import type { ApiResponse } from './api-client.js';
import {
  AgentKeysFileError,
  DelegationToken,
  OIDC_ENV,
  ON_BEHALF_OF_ENV,
  OidcCertCredential,
  OidcExchangeError,
  OidcTokenSourceError,
  type OidcTokenSource,
} from './oidc.js';
import { ConfigFileError, certCacheDir, getProfile, readConfig, type Profile } from './util/config.js';

/** Semantic exit codes for agent consumption. Stable across releases. */
export const ExitCode = {
  SUCCESS: 0,
  GENERAL_ERROR: 1,
  USAGE_ERROR: 2,
  AUTH_ERROR: 3,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  CONFLICT: 6,
  RATE_LIMITED: 7,
  SERVER_ERROR: 8,
  NETWORK_ERROR: 9,
  TIMEOUT: 10,
} as const;

/**
 * Canonical CLI-origin error codes emitted in the `code` field of structured errors.
 * Used only when the CLI itself can't forward an API error (no auth, bad JSON input,
 * network failure). API-origin codes come through untouched from the API response body.
 */
export const ErrorCode = {
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  /** The OIDC token command or file could not produce a token. */
  OIDC_TOKEN_SOURCE_FAILED: 'OIDC_TOKEN_SOURCE_FAILED',
  /** The Server refused `POST /v1/auth/oidc/cert`; its error body rides along as `apiError`. */
  OIDC_EXCHANGE_FAILED: 'OIDC_EXCHANGE_FAILED',
  /** Required configuration (currently the API URL) is absent or unusable.
   *  Exits as a usage error rather than claiming a new exit code. */
  CONFIG_ERROR: 'CONFIG_ERROR',
  COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND',
  MISSING_INPUT: 'MISSING_INPUT',
  INVALID_JSON_INPUT: 'INVALID_JSON_INPUT',
  /** Valid JSON that is not the document the command takes: `agledger verify` given a file that is neither a record's audit export nor a page of an export walk, or pages that are not one walk. */
  INVALID_EXPORT: 'INVALID_EXPORT',
  /** `agledger verify` given a walk of the bulk or schema-chain export that holds no entries: nothing was verified. */
  EMPTY_WALK: 'EMPTY_WALK',
  /** `agledger verify` on a Node.js older than the floor: nothing was checked. */
  RUNTIME_BELOW_FLOOR: 'RUNTIME_BELOW_FLOOR',
  INVALID_PATH: 'INVALID_PATH',
  INVALID_METHOD: 'INVALID_METHOD',
  INVALID_FIELD: 'INVALID_FIELD',
  FILE_READ_ERROR: 'FILE_READ_ERROR',
  /** The `--output` file cannot be written. */
  FILE_WRITE_ERROR: 'FILE_WRITE_ERROR',
  /** `--paginate` on a response that is not a list. */
  NOT_PAGINATED: 'NOT_PAGINATED',
  /** A held-back stream (the bulk audit export) stayed held back past what --paginate waits for. */
  STREAM_HELD_BACK: 'STREAM_HELD_BACK',
  TIMEOUT: 'TIMEOUT',
  NETWORK_ERROR: 'NETWORK_ERROR',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
} as const;

/**
 * Discovery surfaces the Server answers without an Authorization header. A
 * keyless `agledger api GET /health` was refused client-side before any request
 * was made, so an agent holding only a URL had to shell out to curl for exactly
 * the bootstrap arc the product optimizes for.
 *
 * Read-only by construction: only GET qualifies, so this can never let
 * a write through. Anything not listed still requires a key, and the Server remains the
 * authority: a path that starts requiring auth simply answers 401.
 */
const PUBLIC_GET_PATHS = new Set([
  '/health',
  '/llms.txt',
  '/llms-full.txt',
  '/openapi.json',
  '/docs',
  '/v1/conformance',
]);

/** The credential sources, in the order they are tried, for a no-credential error. */
const CREDENTIAL_SOURCES =
  'Set AGLEDGER_API_KEY (or pass --api-key), set AGLEDGER_OIDC_TOKEN_CMD to a command that prints an OIDC token, set AGLEDGER_OIDC_TOKEN_FILE to a file holding one, or run `agledger login`.';

type AuthFlags = { 'api-key'?: string; 'api-url'?: string; profile?: string; verbose?: boolean };

/** Where a command's credential comes from. Never holds a cert or a private key. */
export type ResolvedCredential =
  | { kind: 'api-key'; key: string; from: 'flag-or-env' | 'profile'; origin: string }
  | { kind: 'oidc'; source: OidcTokenSource; agentId?: string; agentKeysFile?: string; from: 'env' | 'profile' }
  | { kind: 'none' };

/** The OIDC token source stored on a profile, if it has one. */
export function profileOidcSource(name: string, profile: Profile | undefined): OidcTokenSource | undefined {
  const oidc = profile?.oidc;
  if (oidc?.tokenCommand) {
    return { kind: 'command', command: oidc.tokenCommand, origin: `profile '${name}' oidc.tokenCommand` };
  }
  if (oidc?.tokenFile) {
    return { kind: 'file', path: oidc.tokenFile, origin: `profile '${name}' oidc.tokenFile` };
  }
  return undefined;
}

/** The OIDC token source named by the environment: the command outranks the file. */
export function envOidcSource(): OidcTokenSource | undefined {
  const command = process.env[OIDC_ENV.TOKEN_CMD];
  if (command) return { kind: 'command', command, origin: OIDC_ENV.TOKEN_CMD };
  const path = process.env[OIDC_ENV.TOKEN_FILE];
  if (path) return { kind: 'file', path, origin: OIDC_ENV.TOKEN_FILE };
  return undefined;
}

/** The delegation token source from the environment. The command wins over the file. */
export function envOnBehalfOfSource(): OidcTokenSource | undefined {
  const command = process.env[ON_BEHALF_OF_ENV.CMD];
  if (command) return { kind: 'command', command, origin: ON_BEHALF_OF_ENV.CMD };
  const path = process.env[ON_BEHALF_OF_ENV.FILE];
  if (path) return { kind: 'file', path, origin: ON_BEHALF_OF_ENV.FILE };
  return undefined;
}

/** Whether a flag was passed on the command line (`--flag value` or `--flag=value`),
 *  as opposed to reaching the parser through a flag's `env` binding. */
export function argvHasFlag(flag: string): boolean {
  return beforeTerminator(process.argv).some((a) => a === flag || a.startsWith(`${flag}=`));
}

/**
 * Why an API URL cannot be used, or undefined when it can. Only an absolute
 * http(s) URL can be: `new URL` alone takes `localhost:3100` as a URL whose
 * scheme is `localhost:`, which then fails at request time as a fetch error.
 */
export function apiUrlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `has scheme '${parsed.protocol}', and only http: and https: are supported`;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'carries credentials in the URL, which are not accepted (pass the key with --api-key or AGLEDGER_API_KEY)';
  }
  return undefined;
}

/** A URL with anything before an `@` in its authority masked, so a password never reaches a message. */
export function redactUrl(url: string): string {
  return url.replace(/(\/\/)[^/?#@\s]*@/, '$1<redacted>@');
}

/** Where the API URL in use came from, for a CONFIG_ERROR that has to name it. */
function apiUrlOrigin(fromFlagOrEnv: boolean, profileName: string | undefined): string {
  if (!fromFlagOrEnv) return `profile '${profileName ?? ''}' apiUrl`;
  return argvHasFlag('--api-url') ? '--api-url' : 'AGLEDGER_API_URL';
}

/** The longest delay setTimeout takes; a larger one fires at once, which would time every call out. */
const MAX_TIMEOUT_SECONDS = 2_147_483;

/** Why `AGLEDGER_TIMEOUT` cannot be used, or undefined when it can. */
function timeoutProblem(raw: string): string | undefined {
  const seconds = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return 'is not a positive number of seconds';
  if (seconds > MAX_TIMEOUT_SECONDS) return `is more than ${MAX_TIMEOUT_SECONDS} seconds`;
  return undefined;
}

/** The advice for a write whose outcome is unknown: replay it under the key it carried. */
function retryWithKey(key: string): string {
  return `Rerun the same command with --idempotency-key ${key}: the Server then replays the first attempt's result instead of recording the work twice, where a rerun without it mints a new key and can create a duplicate.`;
}

function isPublicPath(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  const bare = (path.split('?')[0] ?? path).replace(/\/+$/, '') || '/';
  return PUBLIC_GET_PATHS.has(bare) || bare.startsWith('/.well-known/');
}

export abstract class BaseCommand extends Command {
  /** The URL the most recent client was built for, so a network failure can
   *  name the host it actually tried. */
  private lastApiUrl?: string;
  /** The client `callApi` built for this invocation, reused by every later call. */
  private client?: ApiClient;
  /** True on a command whose --profile names the profile it is about to write
   *  (`login`), so a profile that does not exist yet is not an error there. */
  protected readonly createsProfile: boolean = false;
  /** The Idempotency-Key the most recent POST went out under, so a timeout or a
   *  dropped connection can hand it back for the retry. Undefined for any other
   *  method: the API ignores the header there, so there is no key to claim. */
  protected sentIdempotencyKey?: string;

  static baseFlags = {
    json: Flags.boolean({ description: 'Force JSON output (default when stdout is piped)', default: false }),
    quiet: Flags.boolean({ description: 'Suppress output (exit code only)', default: false }),
    'api-key': Flags.string({ description: 'AGLedger API key', env: 'AGLEDGER_API_KEY' }),
    'api-url': Flags.string({ description: 'AGLedger API base URL', env: 'AGLEDGER_API_URL' }),
    profile: Flags.string({
      description: 'Stored profile to use for credentials (falls back to the active profile)',
    }),
    verbose: Flags.boolean({
      description:
        'Report which credential was used, and each OIDC cert exchange, as JSON lines on stderr. Never prints a key, token or cert.',
      default: false,
    }),
  };

  /**
   * The base flags for a command that makes no API call: the credential flags
   * stay accepted (a script may pass them to every command) but are left out of --help.
   */
  static offlineFlags = {
    json: BaseCommand.baseFlags.json,
    quiet: BaseCommand.baseFlags.quiet,
    'api-key': { ...BaseCommand.baseFlags['api-key'], hidden: true },
    'api-url': { ...BaseCommand.baseFlags['api-url'], hidden: true },
    profile: { ...BaseCommand.baseFlags.profile, hidden: true },
    verbose: { ...BaseCommand.baseFlags.verbose, hidden: true },
  };

  protected get isJson(): boolean {
    return this.parsedOutputFlags().json || !process.stdout.isTTY;
  }

  protected get isQuiet(): boolean {
    return this.parsedOutputFlags().quiet;
  }

  /** --json and --quiet as the parser read them, so a value such as `--data --quiet` is not a flag. */
  private parsedOutputFlags(): { json: boolean; quiet: boolean } {
    const flags = this.parsedFlags;
    if (flags) return { json: flags.json === true, quiet: flags.quiet === true };
    // Before parsing (or when parsing refused the line) the best reading is the raw argv.
    const argv = beforeTerminator(this.argv);
    return { json: argv.includes('--json'), quiet: argv.includes('--quiet') };
  }

  /** Write one diagnostic line to stderr under --verbose. Callers pass no secrets. */
  protected verboseLog(flags: { verbose?: boolean }, event: Record<string, unknown>): void {
    if (flags.verbose) process.stderr.write(JSON.stringify({ verbose: true, ...event }) + '\n');
  }

  /**
   * Resolve which credential a command uses, without calling anything.
   *
   * Precedence, highest first:
   *   1. An API key from `--api-key` or `AGLEDGER_API_KEY` (the parser merges the
   *      two into `flags['api-key']`).
   *   2. `AGLEDGER_OIDC_TOKEN_CMD`, then `AGLEDGER_OIDC_TOKEN_FILE`.
   *   3. The selected profile (`--profile <name>`, else the active one): its
   *      API key, or the OIDC token source `agledger login --oidc` stored.
   *
   * Explicit per-invocation sources outrank stored ones, which is the rule the
   * API key already followed. `AGLEDGER_OIDC_AGENT_ID` overrides a profile's
   * stored agent id. That id is only an assertion sent on the exchange: the
   * token decides the agent, and the Server refuses a mismatch.
   */
  protected resolveCredential(flags: AuthFlags): { credential: ResolvedCredential; profileName?: string; profile?: Profile } {
    const config = readConfig();
    const profileName = flags.profile ?? config.activeProfile;
    const profile = profileName ? getProfile(config, profileName) : undefined;
    const envAgentId = process.env[OIDC_ENV.AGENT_ID] || undefined;
    const envKeysPath = process.env[OIDC_ENV.AGENT_KEYS_FILE];
    const envKeysFile = envKeysPath ? resolve(envKeysPath) : undefined;

    // Treat an empty-string flag/env (e.g. AGLEDGER_API_KEY="") as absent so the
    // later sources still apply.
    const flagKey = flags['api-key'] || undefined;
    if (flagKey) {
      const origin = argvHasFlag('--api-key') ? '--api-key' : 'AGLEDGER_API_KEY';
      return { credential: { kind: 'api-key', key: flagKey, from: 'flag-or-env', origin }, profileName, profile };
    }
    const fromEnv = envOidcSource();
    if (fromEnv) {
      return {
        credential: {
          kind: 'oidc',
          source: fromEnv,
          ...(envAgentId ? { agentId: envAgentId } : {}),
          ...(envKeysFile ? { agentKeysFile: envKeysFile } : {}),
          from: 'env',
        },
        profileName,
        profile,
      };
    }
    if (profileName && profile?.apiKey) {
      return {
        credential: { kind: 'api-key', key: profile.apiKey, from: 'profile', origin: `profile '${profileName}'` },
        profileName,
        profile,
      };
    }
    const fromProfile = profileName ? profileOidcSource(profileName, profile) : undefined;
    if (fromProfile) {
      const agentId = envAgentId ?? profile?.oidc?.agentId;
      const agentKeysFile = envKeysFile ?? profile?.oidc?.agentKeysFile;
      return {
        credential: {
          kind: 'oidc',
          source: fromProfile,
          ...(agentId ? { agentId } : {}),
          ...(agentKeysFile ? { agentKeysFile } : {}),
          from: 'profile',
        },
        profileName,
        profile,
      };
    }
    return { credential: { kind: 'none' }, profileName, profile };
  }

  /**
   * Resolve credentials and build the API client.
   *
   * Credential precedence is `resolveCredential`'s. API URL: `--api-url` flag >
   * `AGLEDGER_API_URL` env > stored profile url. There is no default;
   * AGLedger is self-hosted.
   */
  protected createApiClient(flags: AuthFlags, options?: { allowAnonymous?: boolean }): ApiClient {
    const { credential, profileName, profile } = this.resolveCredential(flags);
    const flagUrl = flags['api-url'] || undefined;

    // A --profile that names nothing is a mistake whatever else is set: an
    // env key or --api-key would otherwise run the call as a credential the
    // caller did not mean, with no sign that the profile was ignored.
    this.requireNamedProfile(flags, profile);

    // The URL is checked before the credential: without a usable URL there is
    // no Server to authenticate to, so a missing or malformed one is the first
    // thing to fix, and it is a configuration error (exit 2), not an auth one.
    // No placeholder: a default of agledger.example.com resolved nowhere and
    // turned a missing config into a DNS failure the user could not read.
    // Every deployment is self-hosted, so there is no sane default.
    const apiUrl = flagUrl ?? profile?.apiUrl;
    if (!apiUrl) {
      this.failWith(
        ErrorCode.CONFIG_ERROR,
        'No API URL configured. AGLedger is self-hosted, so there is no default server to call.',
        ExitCode.USAGE_ERROR,
        'Pass --api-url <url>, set AGLEDGER_API_URL, or run `agledger login --api-url <url> --api-key <key>`.',
      );
    }
    this.requireUsableApiUrl(apiUrl, apiUrlOrigin(flagUrl !== undefined, profileName));

    // Discovery surfaces answer without auth, so a credential-less invocation
    // proceeds anonymously rather than being refused before any request is
    // made. The Server, not the CLI, decides what needs a key.
    if (credential.kind === 'none' && !options?.allowAnonymous) {
      this.failWith(ErrorCode.AUTH_REQUIRED, 'No credential configured.', ExitCode.AUTH_ERROR, CREDENTIAL_SOURCES);
    }

    this.lastApiUrl = apiUrl;
    const timeoutRaw = process.env.AGLEDGER_TIMEOUT;
    let timeoutMs: number | undefined;
    if (timeoutRaw !== undefined) {
      const problem = timeoutProblem(timeoutRaw);
      if (problem) {
        this.failWith(
          ErrorCode.CONFIG_ERROR,
          `The timeout from AGLEDGER_TIMEOUT (${JSON.stringify(timeoutRaw)}) ${problem}.`,
          ExitCode.USAGE_ERROR,
          'Give the seconds to wait for each API response, for example AGLEDGER_TIMEOUT=60.',
        );
      }
      timeoutMs = Math.round(Number(timeoutRaw) * 1000);
    }
    const onBehalfOfSource = envOnBehalfOfSource();
    this.verboseLog(flags, {
      event: 'auth',
      ...this.describeCredential(credential),
      apiUrl,
      ...(onBehalfOfSource ? { onBehalfOfSource: onBehalfOfSource.origin } : {}),
    });
    const onBehalfOf = onBehalfOfSource ? new DelegationToken(onBehalfOfSource) : null;

    if (credential.kind === 'oidc') {
      return new ApiClient(apiUrl, this.oidcCredential(flags, credential), this.config.version, timeoutMs, onBehalfOf);
    }
    return new ApiClient(
      apiUrl,
      credential.kind === 'api-key' ? credential.key : null,
      this.config.version,
      timeoutMs,
      onBehalfOf,
    );
  }

  /** Exit 3 when `--profile` names a profile that is not stored. */
  protected requireNamedProfile(flags: { profile?: string }, profile: Profile | undefined): void {
    if (flags.profile && !profile && !this.createsProfile) {
      this.failWith(
        ErrorCode.AUTH_REQUIRED,
        `Profile '${flags.profile}' not found.`,
        ExitCode.AUTH_ERROR,
        'Run `agledger config list` to see profiles, or `agledger login --profile <name>` to create one.',
      );
    }
  }

  /** Refuse an API URL that is not an absolute http(s) URL, naming where it came from. */
  protected requireUsableApiUrl(apiUrl: string, origin: string): void {
    const problem = apiUrlProblem(apiUrl);
    if (problem) {
      this.failWith(
        ErrorCode.CONFIG_ERROR,
        `The API URL from ${origin} (${JSON.stringify(redactUrl(apiUrl))}) ${problem}.`,
        ExitCode.USAGE_ERROR,
        'Give the full base URL of your AGLedger Server, scheme included, for example https://agledger.internal or http://localhost:3000.',
      );
    }
  }

  /**
   * Build a cert credential for one invocation. The cert and its key are kept
   * in ~/.agledger/oidc-certs between commands unless AGLEDGER_OIDC_CERT_CACHE
   * turns that off; `reuseCachedCert: false` exchanges regardless.
   */
  protected oidcCredential(
    flags: { verbose?: boolean },
    credential: { source: OidcTokenSource; agentId?: string; agentKeysFile?: string },
    options: { reuseCachedCert?: boolean } = {},
  ): OidcCertCredential {
    const cacheOff = /^(0|false|off|no)$/i.test(process.env[OIDC_ENV.CERT_CACHE]?.trim() ?? '');
    return new OidcCertCredential({
      source: credential.source,
      ...(cacheOff ? {} : { certCacheDir: certCacheDir() }),
      ...(options.reuseCachedCert === false ? { reuseCachedCert: false } : {}),
      ...(credential.agentId ? { agentId: credential.agentId } : {}),
      ...(credential.agentKeysFile ? { agentKeysFile: credential.agentKeysFile } : {}),
      userAgent: `agledger-cli/${this.config.version}`,
      log: (event) => this.verboseLog(flags, event),
    });
  }

  /** A secret-free description of a credential, for --verbose, --dry-run and `auth`. */
  protected describeCredential(credential: ResolvedCredential): Record<string, unknown> {
    switch (credential.kind) {
      case 'api-key':
        return { credential: 'api-key', source: credential.origin };
      case 'oidc':
        return {
          credential: 'oidc-cert',
          source: credential.source.origin,
          ...(credential.source.kind === 'file' ? { tokenFile: credential.source.path } : {}),
          ...(credential.agentId ? { agentId: credential.agentId } : {}),
          ...(credential.agentKeysFile ? { agentKeysFile: credential.agentKeysFile } : {}),
        };
      case 'none':
        return { credential: 'none' };
    }
  }

  /**
   * Resolve the credentials that an actual call would use, for --dry-run display.
   * Same precedence as `createApiClient`, but the key is masked so it is safe
   * to print, and an OIDC token source is named, never run. Does not throw on
   * a missing credential (dry-run is non-fatal).
   */
  protected resolvedAuth(flags: AuthFlags): {
    apiUrl: string | null;
    apiUrlSource?: string;
    apiKey: string | null;
    source: 'flag-or-env' | 'env' | 'profile' | 'none';
    credential: 'api-key' | 'oidc-cert' | 'none';
    oidcTokenSource?: string;
    profile?: string;
  } {
    const { credential, profileName, profile } = this.resolveCredential(flags);
    this.requireNamedProfile(flags, profile);
    const flagUrl = flags['api-url'] || undefined;
    // Null, not a placeholder host. `createApiClient` refuses to build a client
    // without a URL, and --dry-run reports what the real call would do, so an
    // unconfigured run reports `apiUrl: null` and the CONFIG_ERROR the real
    // call raises (exit 2).
    const apiUrl = flagUrl ?? profile?.apiUrl ?? null;
    const problem = apiUrl === null ? undefined : apiUrlProblem(apiUrl);

    const mask = (k: string): string => (k.length <= 4 ? '****' : `****${k.slice(-4)}`);
    const source = credential.kind === 'none' ? 'none' : credential.from;
    return {
      apiUrl: apiUrl === null ? null : redactUrl(apiUrl),
      apiKey: credential.kind === 'api-key' ? mask(credential.key) : null,
      source,
      credential: credential.kind === 'oidc' ? 'oidc-cert' : credential.kind,
      ...(credential.kind === 'oidc' ? { oidcTokenSource: credential.source.origin } : {}),
      // A dry run whose real counterpart would refuse to send says so, rather
      // than leaving a bare `"apiUrl": null` for the reader to interpret.
      ...(apiUrl === null
        ? {
            apiUrlSource:
              'unconfigured: this call would fail with CONFIG_ERROR (exit 2). Pass --api-url <url>, set AGLEDGER_API_URL, or run `agledger login --api-url <url> --api-key <key>`.',
          }
        : {}),
      ...(problem
        ? {
            apiUrlSource: `unusable: the API URL from ${apiUrlOrigin(flagUrl !== undefined, profileName)} ${problem}, so this call would fail with CONFIG_ERROR (exit 2).`,
          }
        : {}),
      ...(source === 'profile' && profileName ? { profile: profileName } : {}),
    };
  }

  /**
   * Call the API. Path is passed through as-is; caller provides the full path
   * (e.g. `/v1/records`, `/health`, `/federation/v1/peer`). No auto-prefixing.
   */
  protected async callApi(
    flags: AuthFlags,
    method: string,
    path: string,
    options?: { query?: Record<string, unknown>; body?: unknown; idempotencyKey?: string },
  ): Promise<ApiResponse> {
    const allowAnonymous = isPublicPath(method, path);
    // One client per invocation. With an OIDC credential a new client means a
    // new key pair and a new exchange, so rebuilding it per call (one per page
    // under --paginate) spent a token per page: a token file 409s on the second
    // exchange, and a command runs into the exchange route's rate limit.
    if (!this.client) {
      this.client = this.createApiClient(flags, { allowAnonymous });
    } else if (this.client.isAnonymous && !allowAnonymous) {
      // Same refusal a fresh client would give for a path that needs a credential.
      this.createApiClient(flags, { allowAnonymous });
    }
    // The key is minted here rather than inside the client so the CLI knows it:
    // a timeout must be able to say which key the lost request carried.
    let sent = options;
    this.sentIdempotencyKey = undefined;
    if (method.toUpperCase() === 'POST') {
      const idempotencyKey = options?.idempotencyKey ?? crypto.randomUUID();
      sent = { ...options, idempotencyKey };
      this.sentIdempotencyKey = idempotencyKey;
      this.verboseLog(flags, { event: 'request', method: 'POST', path, idempotencyKey });
    }
    return this.client.request(method, path, sent);
  }

  protected output(data: unknown): void {
    if (this.isQuiet) return;
    process.stdout.write(this.isJson ? JSON.stringify(data) + '\n' : JSON.stringify(data, null, 2) + '\n');
  }

  protected outputNdjson(item: unknown): void {
    if (this.isQuiet) return;
    process.stdout.write(JSON.stringify(item) + '\n');
  }

  /**
   * Show a dry-run payload. Suppressed under --quiet. Writes header to stderr, payload to stdout.
   * `label` describes the action concretely so agents can log what would have happened.
   */
  protected dryRunOutput(payload: unknown, label: string): void {
    if (this.isQuiet) return;
    if (!this.isJson) {
      process.stderr.write(`Dry run: ${label}:\n`);
    }
    this.output(payload);
  }

  /**
   * Parse JSON with structured error on failure. Use for any user-supplied JSON input.
   *
   * `suggestion` is overridable because the default names `--data` and
   * `--input`, which only the `api` command has. `verify` was handing users
   * recovery advice for flags it does not accept.
   */
  protected parseJsonInput(source: string, fieldName: string, suggestion?: string): unknown {
    try {
      return JSON.parse(source);
    } catch (err) {
      this.failWith(
        ErrorCode.INVALID_JSON_INPUT,
        `${fieldName} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        ExitCode.USAGE_ERROR,
        suggestion ??
          'Check that the JSON is properly quoted. For complex payloads, use --input <file> instead of --data.',
      );
      throw new Error('unreachable', { cause: err });
    }
  }

  /** Read and parse a JSON file with structured errors. `-` reads from stdin. */
  protected readJsonSource(path: string, fieldName: string, suggestion?: string): unknown {
    return this.parseJsonInput(this.readTextSource(path, fieldName, suggestion), path === '-' ? 'stdin' : `${fieldName} ${path}`, suggestion);
  }

  /** Read a file's text with structured errors. `-` reads from stdin. */
  protected readTextSource(path: string, fieldName: string, suggestion?: string): string {
    let content: string;
    try {
      if (path === '-') {
        content = readFileSync(0, 'utf-8');
      } else {
        content = readFileSync(path, 'utf-8');
      }
    } catch (err) {
      this.failWith(
        ErrorCode.FILE_READ_ERROR,
        `Cannot read ${fieldName} at ${path === '-' ? 'stdin' : path}: ${err instanceof Error ? err.message : String(err)}`,
        ExitCode.USAGE_ERROR,
        // Same reason the parse suggestion is overridable: the default names
        // --input, which only the `api` command has.
        suggestion ?? 'Check that the path exists and is readable, or pipe JSON to stdin with --input -.',
      );
      throw new Error('unreachable', { cause: err });
    }
    return content;
  }

  protected failWith(
    code: string,
    message: string,
    exitCode: number,
    suggestion?: string,
    extra?: Record<string, unknown>,
  ): never {
    const error: Record<string, unknown> = { error: true, code, message };
    if (suggestion) error.suggestion = suggestion;
    if (extra) Object.assign(error, extra);
    this.writeError(error);
    this.exit(exitCode);
    throw new Error('unreachable');
  }

  /**
   * The one place a structured error leaves the process. Under --quiet it
   * leaves nothing: the flag promises exit code only, and a caller that
   * asked for that reads the code, not a body it told the CLI not to write.
   */
  private writeError(error: Record<string, unknown>): void {
    if (this.isQuiet) return;
    process.stderr.write(JSON.stringify(error) + '\n');
  }

  /**
   * Forward the full API error body to stderr verbatim. The API owns error
   * guidance (code, message, suggestion, validationErrors, nextSteps); the CLI
   * does not enrich, translate, or inject fields the API didn't return.
   */
  protected handleApiError(response: ApiResponse): never {
    const body = (response.body ?? {}) as Record<string, unknown>;
    const exitCode = this.statusToExitCode(response.status);
    const error: Record<string, unknown> = { error: true, ...body };
    this.writeError(error);
    this.exit(exitCode);
    throw new Error('unreachable');
  }

  protected handleError(err: unknown): never {
    if (err instanceof ExitError || err instanceof ConfigFileError) throw err;
    if (err instanceof OidcTokenSourceError) {
      this.failWith(
        ErrorCode.OIDC_TOKEN_SOURCE_FAILED,
        err.message,
        ExitCode.AUTH_ERROR,
        err.kind === 'command'
          ? `Run the command in ${err.origin} by hand and check it prints one JWT on stdout and exits 0.`
          : `Check the file named by ${err.origin} exists, is readable, and holds one JWT.`,
      );
    }
    if (err instanceof AgentKeysFileError) {
      this.failWith(
        ErrorCode.FILE_WRITE_ERROR,
        err.message,
        ExitCode.GENERAL_ERROR,
        `Fix or move ${err.path} (named by ${OIDC_ENV.AGENT_KEYS_FILE} or the profile's oidc.agentKeysFile), or unset it. Nothing was signed under the new cert.`,
      );
    }
    if (err instanceof OidcExchangeError) {
      // The Server's error body is forwarded as it came (its recoveryHint is
      // the useful part), with the OIDC token scrubbed out of it.
      const error = {
        error: true,
        code: ErrorCode.OIDC_EXCHANGE_FAILED,
        message: err.message,
        status: err.status,
        source: err.origin,
        apiError: err.body,
      };
      this.writeError(error);
      this.exit(this.statusToExitCode(err.status));
      throw new Error('unreachable');
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      const key = this.sentIdempotencyKey;
      this.failWith(
        ErrorCode.TIMEOUT,
        'Request timed out.',
        ExitCode.TIMEOUT,
        key
          ? `The Server may have processed the request before the timeout. ${retryWithKey(key)} If the instance is simply slow, raise the wait with AGLEDGER_TIMEOUT=<seconds> (default 30).`
          : 'Retry the same command. If the instance is slow, raise the wait with AGLEDGER_TIMEOUT=<seconds> (default 30). If it persists, run `agledger discover` to check API connectivity.',
        key ? { idempotencyKey: key } : undefined,
      );
    }
    if (err instanceof TypeError && String(err.message).includes('fetch')) {
      // "fetch failed" is undici's generic message: DNS failure, connection
      // refused and TLS problems all print identically. Name the host that was
      // tried and the underlying cause, or the user has nothing to debug from.
      const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
      const causeCode = typeof cause?.code === 'string' ? cause.code : undefined;
      const causeMessage = typeof cause?.message === 'string' ? cause.message : undefined;
      const target = this.lastApiUrl ? ` connecting to ${this.lastApiUrl}` : '';
      const detail = causeCode ?? causeMessage;
      // Refused and unresolved connections never carried the request, so a
      // retry cannot duplicate it. Anything else (a reset, a closed socket)
      // may have dropped the connection after the Server had the body.
      const key = causeCode === 'ENOTFOUND' || causeCode === 'ECONNREFUSED' ? undefined : this.sentIdempotencyKey;
      this.failWith(
        ErrorCode.NETWORK_ERROR,
        `${String(err.message)}${target}${detail ? ` (${detail})` : ''}`,
        ExitCode.NETWORK_ERROR,
        causeCode === 'ENOTFOUND'
          ? 'The host does not resolve. Check the API URL for a typo, and that DNS can see it from here.'
          : causeCode === 'ECONNREFUSED'
            ? 'The host resolved but refused the connection. Check the Server is running and the port is right.'
            : key
              ? `The connection failed after the request may have been sent. ${retryWithKey(key)}`
              : 'Check the API URL and that the Server is reachable from here.',
        key ? { idempotencyKey: key } : undefined,
      );
    }
    this.failWith(
      ErrorCode.UNKNOWN_ERROR,
      err instanceof Error ? err.message : String(err),
      ExitCode.GENERAL_ERROR,
      'Run `agledger api --help` to see usage.',
    );
  }

  protected statusToExitCode(status: number): number {
    if (status === 401) return ExitCode.AUTH_ERROR;
    if (status === 403) return ExitCode.FORBIDDEN;
    if (status === 404) return ExitCode.NOT_FOUND;
    if (status === 409) return ExitCode.CONFLICT;
    if (status === 429) return ExitCode.RATE_LIMITED;
    // 408: the request body did not finish arriving and nothing ran. A Server
    // up to 4.0.0 answered the same stall 503, so it keeps that exit code.
    if (status === 408 || status >= 500) return ExitCode.SERVER_ERROR;
    return ExitCode.GENERAL_ERROR;
  }
}
