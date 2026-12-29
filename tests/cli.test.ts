/**
 * AGLedger CLI: thin-cover integration tests.
 *
 * The CLI is a pass-through over the API. These tests validate:
 *  - Surface: list-commands + help-json report the 10 CLI-local commands
 *  - `agledger api`: method/path validation, --data/--input/-F/--query merging,
 *    --dry-run, --paginate, auth enforcement, error passthrough
 *  - `discover`, `login`, `auth`, `logout`, `config`: CLI-local behaviors
 *  - Exit codes, --quiet, --json, NO_COLOR
 *
 * No real API calls: all paths that would hit the network either dry-run or
 * fail early on missing auth.
 */

import { describe, it, expect } from 'vitest';
import { execFile, execSync, spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHash, createPublicKey, generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import { cpSync, writeFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { NOT_A_RECORD_EXPORT, algorithmByName, pinPredatesDetail, runtimeCanCompute } from '@agledger/verify-core';
import { resolve } from 'node:path';
import { evidenceBodiesLine, flagWording, historySealLines, peerMessagesLine } from '../src/commands/verify.js';

const BIN = resolve(import.meta.dirname, '../bin/run.js');

/**
 * A spawn's own deadline. Each one boots node, which under a loaded
 * machine (a parallel suite, CI) can take well over 10s; a kill at that point
 * reads as exit 1 with empty output, a failure that is not the CLI's.
 */
const SPAWN_TIMEOUT = 60_000;

/** Run a CLI command, capturing stdout/stderr and exit code. */
const run = (args: string, env?: Record<string, string>) => {
  try {
    return {
      stdout: execSync(`node ${BIN} ${args}`, {
        encoding: 'utf-8',
        env: {
          ...process.env,
          AGLEDGER_API_KEY: '',
          AGLEDGER_API_URL: '',
          AGLEDGER_OIDC_TOKEN_CMD: '',
          AGLEDGER_OIDC_TOKEN_FILE: '',
          AGLEDGER_OIDC_AGENT_ID: '',
          AGLEDGER_ON_BEHALF_OF_CMD: '',
          AGLEDGER_ON_BEHALF_OF_FILE: '',
          HOME: tmpdir(),
          ...env,
        },
        timeout: SPAWN_TIMEOUT,
      }).trim(),
      stderr: '',
      exitCode: 0,
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return {
      stdout: (e.stdout || '').trim(),
      stderr: (e.stderr || '').trim(),
      exitCode: e.status ?? 1,
    };
  }
};

const parseJson = (result: ReturnType<typeof run>) => {
  const text = result.stdout || result.stderr;
  return JSON.parse(text.split('\n')[0]);
};

const tmpJson = (data: unknown): string => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-test-'));
  const file = join(dir, 'data.json');
  writeFileSync(file, JSON.stringify(data));
  return file;
};

/** Isolate ~/.agledger to a throwaway dir so login/logout/config tests don't touch real config. */
const isolatedHome = (): string => mkdtempSync(join(tmpdir(), 'cli-home-'));

// ---------------------------------------------------------------------------
// Discovery: the whole CLI surface
// ---------------------------------------------------------------------------
describe('command surface', () => {
  it('list-commands returns 10 CLI-local commands', () => {
    const result = run('list-commands --json');
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.commands).toBeInstanceOf(Array);
    expect(parsed.commands).toHaveLength(10);
    const names = parsed.commands.map((c: { name: string }) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['api', 'discover', 'docs', 'login', 'logout', 'auth', 'config', 'verify', 'list-commands', 'help-json']),
    );
    expect(parsed.note).toContain('agledger api');
  });

  it('list-commands includes no API-backed wrappers', () => {
    const result = run('list-commands --json');
    const names: string[] = JSON.parse(result.stdout).commands.map((c: { name: string }) => c.name);
    for (const removed of ['mandate create', 'receipt submit', 'schema register', 'webhook create', 'verdict render']) {
      expect(names).not.toContain(removed);
    }
  });

  it('verify --help and help-json verify say what each exit code means', () => {
    const help = run('verify --help').stdout;
    expect(help).toContain('EXIT CODES');
    expect(help).toMatch(/\n {2}1 +verification FAILED/);
    expect(help).toMatch(/\n {2}3 +NOT ANCHORED/);
    expect(help).toMatch(/\n {2}4 +COULD NOT VERIFY/);
    const schema = JSON.parse(run('help-json verify').stdout);
    expect(Object.keys(schema.exitCodes)).toEqual(['0', '1', '2', '3', '4']);
    // The target is one export, or the pages of a walk.
    expect(schema.args.file.multiple).toBe(true);
    expect(help).toContain('verify FILE...');
    for (const flag of ['--anchor-doc', '--checkpoints', '--compliance-record', '--as-of']) expect(help).toContain(flag);
    expect(Object.keys(schema.flags)).toEqual(expect.arrayContaining(['anchor-doc', 'checkpoints', 'compliance-record', 'as-of']));
    expect(schema.exitCodes['1']).toContain('evidence of tampering');
    // A command with no codes of its own carries no section.
    expect(run('discover --help').stdout).not.toContain('EXIT CODES');
  });

  it('help-json returns schema for `api` with key flags', () => {
    const result = run('help-json api --json');
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.name).toBe('api');
    expect(parsed.args.method).toBeDefined();
    expect(parsed.args.path).toBeDefined();
    expect(parsed.flags.data).toBeDefined();
    expect(parsed.flags.input).toBeDefined();
    expect(parsed.flags.field).toBeDefined();
    expect(parsed.flags.query).toBeDefined();
    expect(parsed.flags['dry-run']).toBeDefined();
    expect(parsed.flags.paginate).toBeDefined();
    // the schema must surface the short alias so a doc that
    // shows `-F key=val` can be verified against help-json. A flag with no
    // short alias omits `char` entirely.
    expect(parsed.flags.field.char).toBe('F');
    expect(parsed.flags.data.char).toBeUndefined();
  });

  it('help-json returns schema for discover, login, logout, config, auth', () => {
    for (const cmd of ['discover', 'login', 'logout', 'config', 'auth']) {
      const result = run(`help-json ${cmd} --json`);
      expect(result.exitCode, `help-json ${cmd} should succeed`).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.name).toBe(cmd);
    }
  });

  it('help-json lists the flags --help lists: login carries --api-url and --api-key, and a retired flag is absent', () => {
    const login = JSON.parse(run('help-json login --json').stdout);
    expect(Object.keys(login.flags)).toEqual(expect.arrayContaining(['api-url', 'api-key', 'oidc', 'profile']));
    const verify = JSON.parse(run('help-json verify --json').stdout);
    expect(verify.flags['distrusted-keys']).toBeUndefined();
    expect(verify.flags['require-out-of-band-keys']).toBeUndefined();
    for (const [name, def] of Object.entries(verify.flags as Record<string, { description?: string }>)) {
      expect(def.description, `--${name} has a description`).toBeTruthy();
    }
  });

  it('help-json exits 2 for unknown command', () => {
    const result = run('help-json nonexistent --json');
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('COMMAND_NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// `agledger api`: the main event
// ---------------------------------------------------------------------------
describe('agledger api: method + path validation', () => {
  it('rejects unknown method', () => {
    const result = run('api FROGGY /v1/records --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('INVALID_METHOD');
  });

  it('rejects path without leading /', () => {
    const result = run('api GET v1/records --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('INVALID_PATH');
  });

  it('rejects a path containing control characters', () => {
    // \x7f (DEL) is not shell whitespace, so it reaches the arg intact.
    const result = run('api GET /v1/re\x7fcords --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('INVALID_PATH');
  });

  it('normalizes lowercase method', () => {
    const result = run('api get /v1/records --dry-run --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.method).toBe('GET');
  });

  it('requires auth', () => {
    const result = run('api GET /v1/records --json --api-url http://127.0.0.1:45999');
    expect(result.exitCode).not.toBe(0);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('AUTH_REQUIRED');
  });

  it('does NOT auto-prefix /v1/: health path passes through', () => {
    const result = run('api GET /health --dry-run --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.path).toBe('/health');
  });

  it('does NOT auto-prefix /v1/: caller keeps /v1/ explicit', () => {
    const result = run('api GET /v1/records --dry-run --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.path).toBe('/v1/records');
  });
});

describe('agledger api: --data body handling', () => {
  it('accepts --data as JSON body on POST', () => {
    const result = run(
      'api POST /v1/records --data \'{"type":"notarize-generic-v1"}\' --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ type: 'notarize-generic-v1' });
  });

  it('routes --data to query for GET', () => {
    const result = run(
      'api GET /v1/records --data \'{"status":"ACTIVE","limit":10}\' --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.query).toEqual({ status: 'ACTIVE', limit: 10 });
    expect(parsed.body).toBeUndefined();
  });

  it('rejects invalid --data JSON with structured error', () => {
    const result = run('api POST /v1/records --data \'{not-json}\' --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('INVALID_JSON_INPUT');
    expect(parsed.message).toContain('--data');
  });
});

describe('agledger api: --input file and stdin', () => {
  it('reads JSON body from --input file', () => {
    const file = tmpJson({ type: 'principal-gate-generic-v1', criteria: { x: 1 } });
    const result = run(`api POST /v1/records --input ${file} --dry-run --json`, {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ type: 'principal-gate-generic-v1', criteria: { x: 1 } });
  });

  it('returns FILE_READ_ERROR for missing --input path', () => {
    const result = run('api POST /v1/records --input /no/such/file --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('FILE_READ_ERROR');
  });

  it('reads from stdin when --input is -', () => {
    const stdout = execSync(
      `node ${BIN} api POST /v1/records --input - --dry-run --json`,
      {
        encoding: 'utf-8',
        env: { ...process.env, AGLEDGER_API_KEY: 'agl_adm_test', AGLEDGER_API_URL: '', HOME: tmpdir() },
        input: '{"type":"delegated-workflow-v1"}',
        timeout: SPAWN_TIMEOUT,
      },
    );
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.body).toEqual({ type: 'delegated-workflow-v1' });
  });
});

describe('agledger api: -F/--field typed parsing', () => {
  it('treats bare values as strings', () => {
    const result = run('api POST /v1/x -F name=Alice --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ name: 'Alice' });
  });

  it('parses booleans, null, numbers', () => {
    const result = run(
      'api POST /v1/x -F active=true -F disabled=false -F middle=null -F count=42 -F ratio=0.5 --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ active: true, disabled: false, middle: null, count: 42, ratio: 0.5 });
  });

  it('parses nested paths with dot syntax', () => {
    const result = run(
      'api POST /v1/x -F criteria.item_spec=widgets -F criteria.quantity.target=500 --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ criteria: { item_spec: 'widgets', quantity: { target: 500 } } });
  });

  it('appends to arrays with [] syntax', () => {
    const result = run(
      'api POST /v1/webhooks -F url=https://example.com -F eventTypes[]=a -F eventTypes[]=b --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ url: 'https://example.com', eventTypes: ['a', 'b'] });
  });

  it('parses JSON literals for bracketed values', () => {
    // Single-quote the JSON literals so the shell passes them through verbatim.
    const result = run(
      `api POST /v1/x -F 'obj={"k":"v"}' -F 'arr=[1,2,3]' --dry-run --json`,
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ obj: { k: 'v' }, arr: [1, 2, 3] });
  });

  it('returns INVALID_FIELD on missing =', () => {
    const result = run('api POST /v1/x -F broken --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('INVALID_FIELD');
  });
});

describe('agledger api: body-source merging', () => {
  it('merges --data then -F (later wins)', () => {
    const result = run(
      'api POST /v1/x --data \'{"a":1,"b":2}\' -F b=99 -F c=3 --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    const parsed = JSON.parse(result.stdout);
    expect(parsed.body).toEqual({ a: 1, b: 99, c: 3 });
  });

  it('--query overrides body for GET', () => {
    const result = run(
      'api GET /v1/records -F status=ACTIVE --query \'{"limit":5}\' --dry-run --json',
      { AGLEDGER_API_KEY: 'agl_adm_test' },
    );
    const parsed = JSON.parse(result.stdout);
    expect(parsed.query).toEqual({ status: 'ACTIVE', limit: 5 });
  });
});

describe('agledger api: --paginate', () => {
  it('--paginate rejected on non-GET', () => {
    const result = run('api POST /v1/records --paginate --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('INVALID_METHOD');
  });

  it('--paginate --dry-run shows the stream intent', () => {
    const result = run('api GET /v1/records -F limit=50 --paginate --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.paginate).toBe(true);
    expect(parsed.query).toEqual({ limit: 50 });
  });
});

describe('agledger api: --dry-run + --quiet', () => {
  it('--dry-run --quiet produces no output with exit 0', () => {
    const result = run('api POST /v1/records --data \'{"x":1}\' --dry-run --quiet', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
  });

  // README, SKILL.md and --help all promise "exit code only". The error body
  // used to go to stderr anyway: 1301 bytes on a 404, 463 on a bad path, 138
  // on a usage error, while a caller who asked for quiet reads the code.
  it('--quiet keeps a usage error off stderr and keeps its exit code', () => {
    const result = run('api --quiet', { AGLEDGER_API_KEY: 'agl_adm_test', AGLEDGER_API_URL: 'http://127.0.0.1:9' });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('--quiet keeps a CLI-origin error off stderr and keeps its exit code', () => {
    // No URL at all: a CONFIG_ERROR usage failure (exit 2) with a body the
    // caller asked not to see.
    const result = run('api GET /v1/records --quiet', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('--quiet keeps an unknown-flag refusal off stderr', () => {
    const result = run('api GET /v1/records --no-such-flag --quiet', {
      AGLEDGER_API_KEY: 'agl_adm_test',
      AGLEDGER_API_URL: 'http://127.0.0.1:9',
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('--quiet keeps a network error off stderr and keeps exit 9', () => {
    const result = run('api GET /v1/records --quiet', {
      AGLEDGER_API_KEY: 'agl_adm_test',
      AGLEDGER_API_URL: 'http://127.0.0.1:9',
    });
    expect(result.exitCode).toBe(9);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });
});

// ---------------------------------------------------------------------------
// discover / auth
// ---------------------------------------------------------------------------
describe('discover + auth', () => {
  // discover says "call this first", so it must not demand a key.
  // The Server answers /health unauthenticated. What it does need is a URL,
  // and with neither the failure names the missing URL, not a missing key.
  it('discover without a key fails on the missing URL, not on auth', () => {
    const result = run('discover --json');
    expect(result.exitCode).not.toBe(0);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('CONFIG_ERROR');
    expect(String(parsed.message)).toContain('No API URL configured');
  });

  // the old default was https://agledger.example.com, so a missing
  // URL surfaced as a DNS failure against a host the user never named.
  it('never falls back to a placeholder host', () => {
    const result = run('discover --json');
    expect(result.stderr).not.toContain('agledger.example.com');
  });

  it('auth with no key returns authenticated:false and exits 0', () => {
    const result = run('auth --json');
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.authenticated).toBe(false);
  });

  // Regression for an earlier report: `auth` used to read only the --api-key
  // flag/env, so right after a successful `login` (which writes the key to a
  // stored profile) it falsely reported authenticated:false. It must now resolve
  // the stored profile and verify it; here the API is unreachable, so the fix is
  // proven by the command getting PAST the key guard (a network error) instead of
  // the old false short-circuit.
  it('auth resolves a stored profile instead of reporting not-authenticated', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        profiles: { default: { apiKey: 'agl_adm_stored', apiUrl: 'http://127.0.0.1:9' } },
        activeProfile: 'default',
      }),
      { flag: 'w', mode: 0o600 },
    );
    const result = run('auth --json', { HOME: home });
    // Got past the key guard: it attempted verification and hit the unreachable
    // API, rather than the pre-fix `{authenticated:false, "No API key configured"}`.
    expect(result.exitCode).not.toBe(0);
    const combined = result.stdout + result.stderr;
    expect(combined).not.toContain('No API key configured');
    expect(combined).not.toContain('"authenticated":false');
    rmSync(home, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// login + logout + config: CLI-local
// ---------------------------------------------------------------------------
describe('login + logout + config', () => {
  it('login without --api-key fails', () => {
    const home = isolatedHome();
    const result = run('login --json', { HOME: home });
    expect(result.exitCode).toBe(3);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('AUTH_REQUIRED');
    rmSync(home, { recursive: true, force: true });
  });

  it('login stores a key under a profile that does not exist yet, named or default', async () => {
    const { promisify } = await import('node:util');
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ role: 'agent', authorization: req.headers.authorization }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const home = isolatedHome();
    const env = {
      ...process.env,
      AGLEDGER_API_KEY: '',
      AGLEDGER_API_URL: '',
      AGLEDGER_OIDC_TOKEN_CMD: '',
      AGLEDGER_OIDC_TOKEN_FILE: '',
      HOME: home,
    };
    try {
      for (const [args, profile] of [
        [['--profile', 'prod'], 'prod'],
        [[], 'default'],
      ] as const) {
        const { stdout } = await promisify(execFile)(
          'node',
          [BIN, 'login', '--api-url', apiUrl, '--api-key', `agl_agt_${profile}`, ...args, '--json'],
          { env },
        );
        expect(JSON.parse(stdout)).toMatchObject({
          authenticated: true,
          profile,
          account: { authorization: `Bearer agl_agt_${profile}` },
        });
      }
      const config = JSON.parse(readFileSync(join(home, '.agledger', 'config.json'), 'utf-8'));
      expect(config.activeProfile).toBe('default');
      expect(config.profiles.prod).toEqual({ apiKey: 'agl_agt_prod', apiUrl });
      // Any other command still refuses a --profile that names nothing.
      const result = run(`api GET /v1/records --profile nope --api-url ${apiUrl} --json`, { HOME: home });
      expect(result.exitCode).toBe(3);
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('config list on empty config returns empty profiles', () => {
    const home = isolatedHome();
    const result = run('config list --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.profiles).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });

  it('config path returns the config location', () => {
    const home = isolatedHome();
    const result = run('config path --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.path).toBe(join(home, '.agledger', 'config.json'));
    rmSync(home, { recursive: true, force: true });
  });

  it('config use on non-existent profile fails with MISSING_INPUT', () => {
    const home = isolatedHome();
    const result = run('config use nope --json', { HOME: home });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('MISSING_INPUT');
    rmSync(home, { recursive: true, force: true });
  });

  it('logout on non-existent profile says nothing was removed and exits 2', () => {
    const home = isolatedHome();
    const result = run('logout --profile ghost --json', { HOME: home });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('MISSING_INPUT');
    expect(String(parsed.message)).toContain("'ghost'");
    rmSync(home, { recursive: true, force: true });
  });

  it('logout removes a cached OIDC cert when no profile is stored, with and without --all', () => {
    for (const command of ['logout --all --json', 'logout --json']) {
      const home = isolatedHome();
      const certs = join(home, '.agledger', 'oidc-certs');
      mkdirSync(certs, { recursive: true });
      writeFileSync(join(certs, 'abc.json'), '{"cert":"c","privateKey":"k"}');
      const result = run(command, { HOME: home });
      expect(result.exitCode).toBe(0);
      expect(parseJson(result)).toMatchObject({ loggedOut: true, removedCertCache: true });
      expect(existsSync(certs)).toBe(false);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('logout --all with no profile and no cached cert exits 2', () => {
    const home = isolatedHome();
    const result = run('logout --all --json', { HOME: home });
    expect(result.exitCode).toBe(2);
    expect(String(parseJson(result).message)).toContain('no OIDC cert is cached');
    rmSync(home, { recursive: true, force: true });
  });

  it('logout with no profiles at all exits 2 rather than reporting success', () => {
    const home = isolatedHome();
    const result = run('logout --json', { HOME: home });
    expect(result.exitCode).toBe(2);
    expect(parseJson(result).code).toBe('MISSING_INPUT');
    rmSync(home, { recursive: true, force: true });
  });

  // A plain logout used to act on the profile named `default`, so after
  // `config use prod` it removed nothing, exited 0, and left prod in use.
  it('logout with no flags removes the active profile, not one named default', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const configPath = join(configDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        profiles: { default: { apiKey: 'k1' }, prod: { apiKey: 'k2', apiUrl: 'https://prod.example' } },
        activeProfile: 'default',
      }),
      { flag: 'w', mode: 0o600 },
    );
    expect(run('config use prod --json', { HOME: home }).exitCode).toBe(0);

    const result = run('logout --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ loggedOut: true, profile: 'prod', activeProfile: null });
    const final = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(final.profiles).not.toHaveProperty('prod');
    expect(final.profiles).toHaveProperty('default');
    rmSync(home, { recursive: true, force: true });
  });

  // Logging out the active profile used to make the first remaining one active,
  // so an admin profile stored beside an agent one took over the next call.
  it('logout of the active profile leaves none active and says so', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const configPath = join(configDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        profiles: { adm: { apiKey: 'agl_adm_k', apiUrl: 'https://x.example' }, agt: { apiKey: 'agl_agt_k', apiUrl: 'https://x.example' } },
        activeProfile: 'agt',
      }),
      { mode: 0o600 },
    );
    const result = run('logout --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({ loggedOut: true, profile: 'agt', activeProfile: null });
    expect(out.note).toContain('config use');
    expect(out.note).toContain('adm');
    const final = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(final.activeProfile).toBeUndefined();
    expect(final.profiles).toHaveProperty('adm');

    // A profile that was not active leaves the active one alone.
    writeFileSync(configPath, JSON.stringify({ profiles: { adm: { apiKey: 'a' }, agt: { apiKey: 'b' } }, activeProfile: 'agt' }), { mode: 0o600 });
    const other = JSON.parse(run('logout --profile adm --json', { HOME: home }).stdout);
    expect(other).toMatchObject({ profile: 'adm', activeProfile: 'agt' });
    expect(other.note).toBeUndefined();
    rmSync(home, { recursive: true, force: true });
  });

  it('logout --all with nothing stored exits 2 like a plain logout', () => {
    const home = isolatedHome();
    const result = run('logout --all --json', { HOME: home });
    expect(result.exitCode).toBe(2);
    expect(parseJson(result).code).toBe('MISSING_INPUT');
    rmSync(home, { recursive: true, force: true });
  });

  it('logout --all removes every profile and the active one', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ profiles: { a: { apiKey: 'k' }, b: { apiKey: 'k' } }, activeProfile: 'a' }), { mode: 0o600 });
    const result = run('logout --all --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ loggedOut: true, removedProfiles: ['a', 'b'] });
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual({ profiles: {} });
    rmSync(home, { recursive: true, force: true });
  });

  // A --profile naming nothing was ignored whenever env or flag credentials
  // were set, running the call as a credential the caller did not mean.
  it('--profile naming no stored profile exits 3 even with env or flag credentials', () => {
    const home = isolatedHome();
    const env = { HOME: home, AGLEDGER_API_KEY: 'agl_agt_env', AGLEDGER_API_URL: 'http://127.0.0.1:9' };
    for (const cmd of [
      'api GET /v1/auth/me --profile nope --json',
      'api GET /v1/auth/me --profile nope --api-key agl_agt_flag --api-url http://127.0.0.1:9 --json',
      'api GET /v1/auth/me --profile nope --dry-run --json',
    ]) {
      const result = run(cmd, env);
      expect(result.exitCode, cmd).toBe(3);
      const parsed = parseJson(result);
      expect(parsed.code).toBe('AUTH_REQUIRED');
      expect(String(parsed.message)).toBe("Profile 'nope' not found.");
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves auth from a stored profile when no --api-key flag/env is set', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        profiles: { default: { apiKey: 'agl_adm_fromprofile', apiUrl: 'https://stored.example' } },
        activeProfile: 'default',
      }),
      { flag: 'w', mode: 0o600 },
    );

    // No --api-key flag, and the env keys are blanked by `run`. The call must
    // still resolve credentials from the active stored profile.
    const result = run('api GET /v1/records --dry-run --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.auth.source).toBe('profile');
    expect(parsed.auth.profile).toBe('default');
    expect(parsed.auth.apiUrl).toBe('https://stored.example');
    expect(parsed.auth.apiKey).toBe('****file'); // masked: last 4 chars of agl_adm_fromprofile
    rmSync(home, { recursive: true, force: true });
  });

  it('--profile selects a specific stored profile for credentials', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        profiles: {
          default: { apiKey: 'agl_adm_defaultkey', apiUrl: 'https://default.example' },
          prod: { apiKey: 'agl_adm_prodkey', apiUrl: 'https://prod.example' },
        },
        activeProfile: 'default',
      }),
      { flag: 'w', mode: 0o600 },
    );

    const result = run('api GET /v1/records --profile prod --dry-run --json', { HOME: home });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.auth.profile).toBe('prod');
    expect(parsed.auth.apiUrl).toBe('https://prod.example');
    expect(parsed.auth.apiKey).toBe('****dkey');
    rmSync(home, { recursive: true, force: true });
  });

  it('--api-key flag outranks a stored profile', () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        profiles: { default: { apiKey: 'agl_adm_profilekey', apiUrl: 'https://profile.example' } },
        activeProfile: 'default',
      }),
      { flag: 'w', mode: 0o600 },
    );

    const result = run('api GET /v1/records --api-key agl_adm_flagkey --dry-run --json', {
      HOME: home,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.auth.source).toBe('flag-or-env');
    expect(parsed.auth.apiKey).toBe('****gkey');
    rmSync(home, { recursive: true, force: true });
  });

  it('config round-trip: write via util, read back', () => {
    const home = isolatedHome();
    // Seed config manually (login requires a live API).
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const configPath = join(configDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify(
        { profiles: { default: { apiKey: 'k1' }, prod: { apiKey: 'k2', apiUrl: 'https://prod' } }, activeProfile: 'default' },
        null,
        2,
      ),
      { flag: 'w', mode: 0o600 },
    );

    const list = run('config list --json', { HOME: home });
    const parsed = JSON.parse(list.stdout);
    expect(parsed.activeProfile).toBe('default');
    expect(parsed.profiles).toHaveLength(2);

    const switched = run('config use prod --json', { HOME: home });
    expect(switched.exitCode).toBe(0);
    const updated = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(updated.activeProfile).toBe('prod');

    const removed = run('logout --profile default --json', { HOME: home });
    expect(removed.exitCode).toBe(0);
    const final = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(final.profiles).not.toHaveProperty('default');
    expect(final.profiles).toHaveProperty('prod');

    rmSync(home, { recursive: true, force: true });
  });

});

// ---------------------------------------------------------------------------
// Exit codes + error output
// ---------------------------------------------------------------------------
describe('exit codes', () => {
  it('unknown command exits non-zero', () => {
    const result = run('nonexistent');
    expect(result.exitCode).not.toBe(0);
  });

  it('missing required arg exits 2', () => {
    const result = run('api --json');
    expect(result.exitCode).toBe(2);
  });
});

describe('error output format', () => {
  it('auth error is valid JSON with code, message, suggestion', () => {
    const result = run('api GET /v1/records --json --api-url http://127.0.0.1:45999');
    const parsed = parseJson(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe('AUTH_REQUIRED');
    expect(parsed.message).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// verify: offline audit-export verification (no network, no API key required)
// ---------------------------------------------------------------------------
describe('verify command', () => {
  // Server 3.0.0 exports, frozen: these tests pin its Ed25519 vault key and rebuild exports from it.
  const VECTORS = resolve(import.meta.dirname, 'fixtures/server-3.0.0/export');

  it('exits 0 on a valid export', () => {
    const result = run(`verify ${VECTORS}/valid.json --json`);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.valid).toBe(true);
    expect(parsed.verifiedEntries).toBe(3);
    expect(parsed.totalEntries).toBe(3);
    expect(parsed.brokenAt).toBeUndefined();
  });

  it('exits 1 on tampered payload and surfaces brokenAt', () => {
    const result = run(`verify ${VECTORS}/hash-mismatch.json --json`);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.valid).toBe(false);
    expect(parsed.brokenAt.position).toBe(2);
    expect(parsed.brokenAt.code).toBe('CHAIN_HASH_MISMATCH');
  });

  it('exits 1 on an export cut below the checkpoint position it states, and says what the count was held to', () => {
    const whole = JSON.parse(readFileSync(`${VECTORS}/valid.json`, 'utf-8'));
    const cut = tmpJson({
      ...whole,
      exportMetadata: { ...whole.exportMetadata, totalEntries: 3, expectedEntries: 3 },
      entries: whole.entries.slice(0, 2),
    });
    const result = run(`verify ${cut} --json`);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.brokenAt).toMatchObject({ position: 3, code: 'CHECKPOINT_ROW_MISSING' });
    expect(parsed.entryCount).toEqual({ expectedEntries: 3, statedEntries: 3 });
  });

  it('exits 1 on broken chain', () => {
    const result = run(`verify ${VECTORS}/link-broken.json --json`);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.brokenAt.code).toBe('CHAIN_LINK_BROKEN');
  });

  it('requires no API key (runs fully offline)', () => {
    const result = run(`verify ${VECTORS}/valid.json --json`, {
      AGLEDGER_API_KEY: '',
      AGLEDGER_API_URL: '',
    });
    expect(result.exitCode).toBe(0);
  });

  it('accepts --keys override', () => {
    const result = run(
      `verify ${VECTORS}/valid.json --keys ${VECTORS}/keys-oob.json --json`,
    );
    expect(result.exitCode).toBe(0);
  });

  it('accepts the raw GET /v1/verification-keys envelope shape for --keys', () => {
    // The endpoint returns `{ data: [{ keyId, publicKey }], ... }`, not a bare
    // array; the CLI must unwrap `.data` so a saved GET response works as the
    // --help text promises, without hand-extracting the array first.
    const map = JSON.parse(readFileSync(`${VECTORS}/keys-oob.json`, 'utf-8')) as Record<
      string,
      string
    >;
    const envelope = {
      data: Object.entries(map).map(([keyId, publicKey]) => ({ keyId, publicKey })),
      canonicalization: 'RFC8949-CDE',
      payloadFormat: 'spki-der-base64',
    };
    const dir = mkdtempSync(join(tmpdir(), 'agledger-keys-'));
    const keysFile = join(dir, 'vkeys.json');
    writeFileSync(keysFile, JSON.stringify(envelope));
    try {
      const result = run(
        `verify ${VECTORS}/valid.json --keys ${keysFile} --require-supplied-keys --json`,
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('labels the short-circuited signature "not-checked", not "skipped"', () => {
    // On an upstream chain break, downstream entries never reach the signature
    // check; the label must read as a consequence of the break, not a benign skip.
    const result = run(`verify ${VECTORS}/hash-mismatch.json --json`);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout);
    const broken = parsed.entries.find((e: { valid: boolean }) => !e.valid);
    expect(broken.signature).toBe('not-checked');
  });

  const PIN = 'sha256:15d63684b387235c47fe3a81e3004b928f4ea535236a2c1b47465ce5fdd7ce0e';

  it('reports keyTrust no_anchor in JSON without --trust-anchor, and walked with one', () => {
    const none = JSON.parse(run(`verify ${VECTORS}/valid.json --json`).stdout);
    expect(none.keyTrust.status).toBe('no_anchor');
    expect(none.optionalChecks.key_anchoring).toBe('skipped_no_input');
    const pinned = run(`verify ${VECTORS}/valid.json --trust-anchor ${PIN} --json`);
    expect(pinned.exitCode).toBe(0);
    const parsed = JSON.parse(pinned.stdout);
    expect(parsed.keyTrust).toMatchObject({ status: 'walked', anchoredFromPinned: true, unanchoredKeyIds: [] });
    expect(parsed.optionalChecks.key_anchoring).toBe('applied');
  });

  it('an untampered export pinned on a key nothing links to is not anchored (exit 3), not tampered', () => {
    const result = run(`verify ${VECTORS}/valid.json --trust-anchor sha256:${'ab'.repeat(32)} --json`);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      verdict: 'unanchored',
      valid: false,
      brokenAt: { position: 1, code: 'CHAIN_SIGNING_KEY_UNANCHORED' },
    });
    // Tampered as well: it fails without the pin, so it keeps the tamper code.
    expect(run(`verify ${VECTORS}/hash-mismatch.json --trust-anchor sha256:${'ab'.repeat(32)} --json`).exitCode).toBe(1);
  });

  it('--expected-entry-count fails a tail-cut export whose own counts were deleted, which otherwise passes', () => {
    const exp = JSON.parse(readFileSync(`${VECTORS}/valid.json`, 'utf8')) as {
      exportMetadata: Record<string, unknown>;
      entries: unknown[];
    };
    const full = exp.entries.length;
    exp.entries = exp.entries.slice(0, -1);
    delete exp.exportMetadata.expectedEntries;
    delete exp.exportMetadata.totalEntries;
    // The checkpoint evidence states the last position too.
    delete exp.exportMetadata.checkpointEvidence;
    const dir = mkdtempSync(join(tmpdir(), 'count-'));
    const file = join(dir, 'cut.json');
    writeFileSync(file, JSON.stringify(exp));
    try {
      expect(run(`verify ${file} --trust-anchor ${PIN} --json`).exitCode).toBe(0);
      const held = run(`verify ${file} --trust-anchor ${PIN} --expected-entry-count ${full} --json`);
      expect(held.exitCode).toBe(1);
      expect(JSON.parse(held.stdout)).toMatchObject({ brokenAt: { code: 'CHAIN_POSITION_GAP' }, optionalChecks: { entry_count: 'applied' } });
      expect(run(`verify ${VECTORS}/valid.json --trust-anchor ${PIN} --expected-entry-count ${full} --json`).exitCode).toBe(0);
      const bad = run(`verify ${file} --expected-entry-count -1 --json`);
      expect(bad.exitCode).toBe(2);
      const nonInteger = run(`verify ${file} --expected-entry-count 1.5 --json`);
      expect(nonInteger.exitCode).toBe(2);
      expect(parseJson(nonInteger)).toMatchObject({ code: 'INVALID_FIELD', message: '--expected-entry-count must be a non-negative integer (got 1.5)' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--allow-after-retirement is accepted, and the help no longer says such messages are only reported', () => {
    expect(run(`verify ${VECTORS}/valid.json --allow-after-retirement --json`).exitCode).toBe(0);
    const help = run('verify --help').stdout;
    expect(help).toContain('--allow-after-retirement');
    expect(help).not.toContain('is reported as after retirement');
  });

  it('a pinned key distrusted with no instant, and --distrusted-key without --trust-anchor, are usage errors', () => {
    const result = run(`verify ${VECTORS}/valid.json --trust-anchor ${PIN} --distrusted-key ${PIN} --json`);
    expect(result.exitCode).toBe(2);
    expect(result.stdout + result.stderr).toContain('INVALID_FIELD');
    const alone = run(`verify ${VECTORS}/valid.json --distrusted-key ${PIN} --json`);
    expect(alone.exitCode).toBe(2);
    expect(alone.stdout + alone.stderr).toContain('MISSING_INPUT');
  });

  it('a pin beside a dated --distrusted-key for the same key is taken: it vouches for what the key signed before the instant', () => {
    const after = run(`verify ${VECTORS}/valid.json --trust-anchor ${PIN} --distrusted-key ${PIN}@2099-01-01T00:00:00Z --json`);
    expect(after.exitCode).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({ verdict: 'trusted', keyTrust: { accounted: [] } });
    // An export accounts for nothing: what the key signed from the instant on fails.
    const before = run(`verify ${VECTORS}/valid.json --trust-anchor ${PIN} --distrusted-key ${PIN}@2026-09-01T00:00:00Z --json`);
    expect(before.exitCode).toBe(1);
    expect(JSON.parse(before.stdout).brokenAt).toMatchObject({ code: 'CHAIN_KEY_EXPIRED' });
  });

  it('a malformed --trust-anchor is a usage error naming the flag, not the keys file', () => {
    const result = run(`verify ${VECTORS}/valid.json --trust-anchor 15d63684 --json`);
    expect(result.exitCode).toBe(2);
    const out = result.stdout + result.stderr;
    expect(out).toContain('INVALID_FIELD');
    expect(out).toContain('--trust-anchor sha256:<64 hex>');
    expect(out).not.toContain('--keys file');
  });

  // The same inputs, messages and exit codes as @agledger/verify and the
  // Python agledger-verify: each is refused before the export is read.
  const APIN = `sha256:${'a'.repeat(64)}`;
  it.each([
    [`/nonexistent --trust-anchor abc`, '--trust-anchor "abc" is not sha256:<64 hex>. Each anchor is the full SHA-256'],
    [`/nonexistent --trust-anchor ${APIN},${APIN}`, `--trust-anchor "${APIN},${APIN}" is not sha256:<64 hex>.`],
    [`/nonexistent --trust-anchor ${APIN} --distrusted-key ${APIN}@2026-02-30T00:00:00Z`, `--distrusted-key "${APIN}@2026-02-30T00:00:00Z" is not sha256:<64 hex>, optionally followed by @<RFC 3339 instant>`],
    [`/nonexistent --trust-anchor ${APIN} --distrusted-key ${APIN} --distrusted-key ${APIN}`, `--distrusted-key names ${APIN} twice.`],
    [`/nonexistent --distrusted-key ${APIN}`, '--distrusted-key acts only inside the key-statement walk, which runs from --trust-anchor; pass the pin as well.'],
    [`/nonexistent --trust-anchor ${APIN} --distrusted-key ${APIN}`, `${APIN} is a --trust-anchor and a --distrusted-key with no instant, which leaves the pin nothing to vouch for. Give the distrust entry the instant the key leaked`],
    [`/nonexistent --trust-anchor ${APIN} --distrusted-key ${APIN}@2026-09-01T00:00:00Z`, 'Cannot read /nonexistent: no such file or directory.'],
    [`/nonexistent --trust-anchor ${APIN}`, 'Cannot read /nonexistent: no such file or directory.'],
    [`/nonexistent --distrusted-keys ${APIN}`, '--distrusted-keys is now --distrusted-key, given once per key: --distrusted-key sha256:<hex>[@<RFC 3339 instant>].'],
    [`/nonexistent --require-out-of-band-keys`, '--require-out-of-band-keys is now --require-supplied-keys'],
  ])('verify %s exits 2 with the shared message', (args, message) => {
    const result = run(`verify ${args} --json`);
    expect(result.exitCode).toBe(2);
    expect(String(parseJson(result).message).startsWith(message)).toBe(true);
  });

  it('usage error exit 2 on missing file arg', () => {
    const result = run('verify --json');
    expect(result.exitCode).toBe(2);
  });

  // A live API 2.0.0 export whose create, completion and verdict were sent
  // under a cert with signed bodies, and the cert's public key as the agent
  // kept it.
  const LIVE = resolve(import.meta.dirname, '../testdata/live-2.0.0');

  it('says how many inlined evidence bodies re-bound, failed, or could not be re-bound', () => {
    expect(evidenceBodiesLine({ present: 0, verified: 0, clientHashed: 0, failed: 0 })).toBeNull();
    expect(evidenceBodiesLine({ present: 2, verified: 2, clientHashed: 0, failed: 0 })).toBe(
      'Evidence: 2/2 inlined evidence bodies hash (RFC 8785, SHA-256) to the hash their entry signs.',
    );
    expect(evidenceBodiesLine({ present: 3, verified: 1, clientHashed: 1, failed: 1 })).toBe(
      'Evidence: 1/3 inlined evidence bodies hash (RFC 8785, SHA-256) to the hash their entry signs; 1 failed CHAIN_EVIDENCE_BINDING_MISMATCH; 1 on an encrypted-mode completion, whose signed hash covers a cleartext the export does not carry, so not re-bound.',
    );
  });

  it('the history-seal lines count the sealed entries and name each key no seal covers', () => {
    expect(historySealLines({ sealed: 0, unsealed: 0, unsealedKeys: [] }, 3, true)).toEqual([]);
    expect(historySealLines({ sealed: 3, unsealed: 0, unsealedKeys: [] }, 3, true)).toEqual([
      "Sealed: 3 of 3 entries are signed by an Ed25519, ES256 or ES384 key and sit at or below their chain's tip in the history seal an ML-DSA key signed at that key's retirement.",
    ]);
    // On a failed run the count covers only the entries that passed, so it is left out.
    expect(historySealLines({ sealed: 2, unsealed: 0, unsealedKeys: [] }, 3, false)).toEqual([]);
    const unsealed = historySealLines({ sealed: 0, unsealed: 3, unsealedKeys: [{ keyId: 'abcd', detail: 'Retire it on the Server and take the export again.' }] }, 3, true);
    expect(unsealed).toEqual(['Unsealed key abcd: Retire it on the Server and take the export again.']);
  });

  it('the JSON output carries the history-seal counts', () => {
    const parsed = JSON.parse(run(`verify ${VECTORS}/valid.json --json`).stdout);
    expect(parsed.historySeal).toEqual({ sealed: 0, unsealed: 0, unsealedKeys: [] });
    expect(parsed.optionalChecks.history_seal).toBe('skipped_no_input');
  });

  it('the peer-message line tells a key that did not match from a hub given no key', () => {
    expect(peerMessagesLine({ present: 0, verified: 0, failed: 0, afterRetirement: 0 }, true)).toBeNull();
    expect(peerMessagesLine({ present: 2, verified: 2, failed: 0, afterRetirement: 0 }, true)).toBe(
      'Peer messages: 2/2 sealed federation messages re-verified under --federation-key.',
    );
    expect(peerMessagesLine({ present: 3, verified: 0, failed: 0, afterRetirement: 0 }, false)).toContain('the peer signatures were not checked');
    const wrong = peerMessagesLine({ present: 5, verified: 0, failed: 5, afterRetirement: 0 }, true)!;
    expect(wrong).toBe('Peer messages: 0/5 re-verified; 5 failed CHAIN_FEDERATION_WIRE_INVALID.');
    expect(peerMessagesLine({ present: 5, verified: 1, failed: 2, afterRetirement: 0 }, true)).toBe(
      'Peer messages: 1/5 re-verified; 2 failed CHAIN_FEDERATION_WIRE_INVALID; 2 come from a hub with no --federation-key and were hashed and matched to their entry only.',
    );
    expect(peerMessagesLine({ present: 2, verified: 0, failed: 1, afterRetirement: 0 }, false)).toBe(
      'Peer messages: 0/2 re-verified; 1 failed CHAIN_FEDERATION_WIRE_INVALID; 1 were hashed and matched to their entry only; pass --federation-key <hubId>=<key> for each peer to re-verify them.',
    );
  });

  it('--federation-key is checked before anything is verified', () => {
    const bad = run(`verify ${VECTORS}/valid.json --federation-key hub-b=not-a-key --json`);
    expect(bad.exitCode).toBe(2);
    expect(parseJson(bad).code).toBe('INVALID_FIELD');
    expect(parseJson(bad).message).toContain('hub-b');
    const shapeless = run(`verify ${VECTORS}/valid.json --federation-key hub-b --json`);
    expect(shapeless.exitCode).toBe(2);
    expect(parseJson(shapeless).suggestion).toContain('<hubId>=<key>');
  });

  it('the peer-message line names messages signed under a key the peer had retired', () => {
    expect(peerMessagesLine({ present: 2, verified: 2, failed: 0, afterRetirement: 1 }, true)).toBe(
      'Peer messages: 2/2 sealed federation messages re-verified under --federation-key. 1 of them signed by the peer under a key it had already retired, accepted because --allow-after-retirement was given: in order when the receiver\'s federation.peer_revoked entry for the peer comes after them.',
    );
  });

  it('--federation-key-history is trusted from the --federation-key for its hub, refused without one, and refused when no statement left admits the key', () => {
    const HISTORY = resolve(import.meta.dirname, '../testdata/federation-key-history/succession.json');
    const doc = JSON.parse(readFileSync(HISTORY, 'utf8')) as { hubId: string; statements: Array<{ payload: string; subjectSignature: string }> };
    const newest = (JSON.parse(doc.statements[2]!.payload) as { subject: { publicKey: string } }).subject.publicKey;
    const oldest = (JSON.parse(doc.statements[0]!.payload) as { subject: { publicKey: string } }).subject.publicKey;
    const ok = run(`verify ${VECTORS}/valid.json --federation-key ${doc.hubId}=${newest} --federation-key-history ${HISTORY} --json`);
    expect(ok.exitCode).toBe(0);
    const alone = run(`verify ${VECTORS}/valid.json --federation-key-history ${HISTORY} --json`);
    expect(alone.exitCode).toBe(2);
    expect(parseJson(alone).message).toContain('no --federation-key names that hub');
    const dir = mkdtempSync(join(tmpdir(), 'fedhist-'));
    // Spoil the subject's signature on each statement named: a statement that does not verify takes no part.
    const spoiled = (name: string, statements: number[]): string => {
      const altered = structuredClone(doc);
      for (const i of statements) {
        const sig = altered.statements[i]!.subjectSignature;
        altered.statements[i]!.subjectSignature = (sig[0] === '0' ? '1' : '0') + sig.slice(1);
      }
      writeFileSync(join(dir, name), JSON.stringify(altered));
      return join(dir, name);
    };
    // The succession to the newest key still verifies, so a pin on it is admitted.
    const one = run(`verify ${VECTORS}/valid.json --federation-key ${doc.hubId}=${newest} --federation-key-history ${spoiled('one.json', [1])} --json`);
    expect(one.exitCode).toBe(0);
    // The oldest key rests only on its genesis and the succession it hands over in.
    const bad = run(`verify ${VECTORS}/valid.json --federation-key ${doc.hubId}=${oldest} --federation-key-history ${spoiled('both.json', [0, 1])} --json`);
    expect(bad.exitCode).toBe(2);
    expect(parseJson(bad).message).toMatch(/--federation-key-history: no key pinned for hub .* is a key the history given for it admits.*2 statement\(s\) do not verify and take no part/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('an export with no sealed peer message reports federationWire as absent, with or without a key', () => {
    const key = 'MCowBQYDK2VwAyEA' + 'A'.repeat(43) + '=';
    const result = run(`verify ${VECTORS}/valid.json --federation-key hub-b=${key} --json`);
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out.federationWire).toEqual({ present: 0, verified: 0, failed: 0, afterRetirement: 0 });
    expect(out.optionalChecks.federation_wire).toBe('skipped_no_input');
  });

  it('counts sealed agent signatures but checks none without --agent-keys', () => {
    const result = run(`verify ${LIVE}/export-cert-lifecycle.json --json`);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.agentSignatures).toEqual({ present: 6, verified: 0 });
    expect(parsed.optionalChecks.agent_signature).toBe('skipped_no_input');
  });

  it('re-verifies every sealed agent signature with --agent-keys, unwrapping {publicKeyJwk}', () => {
    const result = run(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${LIVE}/agent-cert-key.json --json`);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.valid).toBe(true);
    expect(parsed.agentSignatures).toEqual({ present: 6, verified: 6 });
    expect(parsed.optionalChecks.agent_signature).toBe('applied');
  });

  it('reads entries wrapped as { certId, publicKeyJwk } in a list, a JWK Set and alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agl-agent-keys-'));
    const jwk = JSON.parse(readFileSync(`${LIVE}/agent-cert-key.json`, 'utf8')).publicKeyJwk;
    const entry = { certId: 'cert-1', publicKeyJwk: jwk };
    for (const [name, body] of [['list.json', [entry]], ['set.json', { keys: [entry] }], ['one.json', entry]] as const) {
      writeFileSync(join(dir, name), JSON.stringify(body));
      const result = run(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${join(dir, name)} --json`);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).agentSignatures).toEqual({ present: 6, verified: 6 });
    }
  });

  it('accepts a bare JWK list and a JWK Set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agl-agent-keys-'));
    const jwk = JSON.parse(readFileSync(`${LIVE}/agent-cert-key.json`, 'utf8')).publicKeyJwk;
    for (const [name, body] of [['list.json', [jwk]], ['set.json', { keys: [jwk] }]] as const) {
      writeFileSync(join(dir, name), JSON.stringify(body));
      const result = run(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${join(dir, name)} --json`);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).agentSignatures.verified).toBe(6);
    }
  });

  it('a key for another cert matches nothing and verifies nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agl-agent-keys-'));
    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ format: 'jwk' });
    writeFileSync(join(dir, 'other.json'), JSON.stringify([other]));
    const result = run(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${join(dir, 'other.json')} --json`);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).agentSignatures).toEqual({ present: 6, verified: 0 });
  });

  // Human output needs a TTY (piped stdout means JSON), so run under script(1).
  const human = (args: string): string =>
    execSync(`script -qec ${JSON.stringify(`node ${BIN} ${args}`)} /dev/null`, {
      encoding: 'utf-8',
      env: { ...process.env, HOME: tmpdir(), NO_COLOR: '1' },
    });

  it('human output says how many agent signatures were checked, and PASS speaks for the Server signatures only', () => {
    const none = human(`verify ${LIVE}/export-cert-lifecycle.json`);
    expect(none).toMatch(/Entry count: \d+, as the export states, unsigned; it names no checkpoint for this record yet, so a chain cut from the end with the count edited would pass\./);
    expect(none).toContain('Agent signatures: 6 sealed on the chain, not checked. Pass --agent-keys');
    expect(none).toContain('every Server signature verifies');
    expect(none).not.toContain('every signature verified');

    const dir = mkdtempSync(join(tmpdir(), 'agl-agent-keys-'));
    writeFileSync(join(dir, 'other.json'), JSON.stringify([generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ format: 'jwk' })]));
    const miss = human(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${join(dir, 'other.json')}`);
    expect(miss).toContain('0/6 re-verified offline; 6 name a key that is not in --agent-keys and were not checked');
    expect(miss).not.toContain('Pass --agent-keys');

    const all = human(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${LIVE}/agent-cert-key.json`);
    expect(all).toContain('Agent signatures: 6/6 re-verified offline against --agent-keys.');
  });

  it('human output lists a key note: an honest rotation off a key distrusted after it passes, and says what was voided', () => {
    const fx = resolve(import.meta.dirname, 'fixtures/distrusted-rotation');
    const { pin, distrust } = JSON.parse(readFileSync(join(fx, 'meta.json'), 'utf-8')) as { pin: string; distrust: string };
    const out = human(`verify ${fx}/export.json --keys ${fx}/keys.json --trust-anchor ${pin} --distrusted-key ${distrust}`);
    expect(out).toContain('PASS  Record:');
    expect(out).toMatch(/Key note: \([0-9a-f]{16}\) a succession by [0-9a-f]{16}, which --distrusted-key distrusts/);
  });

  describe('an export after a dated distrust entry', () => {
    // A live API 2.0.0 export of a record its first key K signed, taken after
    // the Server retired K with force from its successor F and restarted with
    // VAULT_DISTRUSTED_KEYS=sha256:<K>@<instant>: signingKeyWindows lists K
    // retired at that instant, with distrustedFrom.
    const X = resolve(import.meta.dirname, '../testdata/live-2.0.0/export-dated-distrust.json');
    const F = 'sha256:78e7bba47a2dccdb1dbf4f2dc81dc58a5c58735abe480de49d05081d3452aa3a';
    const K = 'sha256:b649db0ec7c5c0fd921c2cb4d40466d91f4d98252dad2f7c0243851167b2d09e';
    const FROM = '2026-10-05T23:03:51.537314Z';

    it('pinned on F alone fails CHAIN_KEY_WINDOW_DRIFT naming the --distrusted-key the Server applies, in JSON and human output', () => {
      const json = run(`verify ${X} --trust-anchor ${F} --json`);
      expect(json.exitCode).toBe(1);
      const parsed = JSON.parse(json.stdout);
      expect(parsed).toMatchObject({ verdict: 'failed', brokenAt: { position: 0, code: 'CHAIN_KEY_WINDOW_DRIFT' } });
      const advice = `this walk was given no distrust entry for it. If the operator confirms it, give --distrusted-key ${K}@${FROM}.`;
      expect(parsed.brokenAt.detail).toContain(advice);
      expect(parsed.keyTrust.findings[0].detail).toContain(advice);
      expect(json.stdout).not.toMatch(/distrustedKeys|trustAnchors/);

      // A failing run exits 1, which execSync raises; the rendered report rides on the error.
      let text: string;
      let status = 0;
      try {
        text = human(`verify ${X} --trust-anchor ${F}`);
      } catch (err) {
        text = String((err as { stdout?: string }).stdout);
        status = (err as { status?: number }).status ?? -1;
      }
      expect(status).toBe(1);
      expect(text).toContain('FAIL  Record:');
      expect(text).toContain('Key finding: CHAIN_KEY_WINDOW_DRIFT (b649db0ec7c5c0fd): retiredAt 2026-10-05T23:03:51.537Z is listed as the Server\'s distrust cutoff');
      expect(text.replaceAll(/\r?\n\s*/g, ' ')).toContain(advice);
      expect(text).not.toMatch(/distrustedKeys|trustAnchors/);
    });

    it('rewords prose only: a data field that spells an option name passes through as it is', () => {
      const doc = JSON.parse(readFileSync(X, 'utf-8'));
      doc.verificationGuide = { ...doc.verificationGuide, unsignedFields: ['trustAnchors', 'requireKeyId'] };
      const dir = mkdtempSync(join(tmpdir(), 'agl-datafield-'));
      try {
        writeFileSync(join(dir, 'export.json'), JSON.stringify(doc));
        const json = run(`verify ${join(dir, 'export.json')} --trust-anchor ${F} --json`);
        expect(json.exitCode).toBe(1);
        const parsed = JSON.parse(json.stdout);
        expect(parsed.unsignedProjectionFields).toEqual(['trustAnchors', 'requireKeyId']);
        expect(parsed.brokenAt.detail).toContain(`give --distrusted-key ${K}@${FROM}.`);
        expect(parsed.keyTrust.findings[0].detail).toContain(`give --distrusted-key ${K}@${FROM}.`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('pinned on F with K at the listed instant passes; at a later instant fails saying the entries disagree; at an earlier one passes with a note', () => {
      const same = run(`verify ${X} --trust-anchor ${F} --distrusted-key ${K}@${FROM} --json`);
      expect(same.exitCode).toBe(0);
      expect(JSON.parse(same.stdout)).toMatchObject({ verdict: 'trusted', keyTrust: { findings: [], notes: [] } });

      const later = run(`verify ${X} --trust-anchor ${F} --distrusted-key ${K}@2026-10-05T23:04:00Z --json`);
      expect(later.exitCode).toBe(1);
      expect(JSON.parse(later.stdout).brokenAt.detail).toContain(
        `the distrust entry given for it (from 2026-10-05T23:04:00.000000Z) and the one the listing says the Server applies (VAULT_DISTRUSTED_KEYS, from ${FROM}) disagree.`,
      );

      const earlier = human(`verify ${X} --trust-anchor ${F} --distrusted-key ${K}@2026-10-05T23:03:50Z`);
      expect(earlier).toContain('PASS  Record:');
      expect(earlier).toContain(`Key note: (b649db0ec7c5c0fd) --distrusted-key gives b649db0ec7c5c0fd the instant 2026-10-05T23:03:50.000000Z, and the listing says the Server distrusts it from ${FROM}`);
    });
  });

  it('human output says PASS only for an anchored chain, and never reads an unanchored one as a clean pass', () => {
    const none = human(`verify ${VECTORS}/valid.json`);
    expect(none).toContain('VERIFIED, NOT ANCHORED  Record:');
    expect(none).not.toContain('PASS');
    expect(none).toContain('Nothing failed, but this is NOT a trusted verdict: no --trust-anchor was given');
    expect(none).toContain('Keys: not anchored (no --trust-anchor given), checked against keys nobody pinned.');
    expect(none).not.toContain('linked to your trust anchor');

    const pinned = human(`verify ${VECTORS}/valid.json --trust-anchor ${PIN}`);
    expect(pinned).toContain('PASS  Record:');
    expect(pinned).toContain(`Keys: 1 anchored to --trust-anchor ${PIN}.`);
    expect(pinned).toContain('every Server signature verified under a key linked to your trust anchor');

    // A failing run exits 1, which execSync raises; the rendered report rides on the error.
    let substituted = '';
    try {
      human(`verify ${VECTORS}/key-substitution.json --trust-anchor ${PIN}`);
    } catch (err) {
      substituted = String((err as { stdout?: string }).stdout);
    }
    expect(substituted).toContain('FAIL  Record:');
    expect(substituted).toContain('Broken at position 2: CHAIN_SIGNING_KEY_UNANCHORED');
    expect(substituted).not.toContain('linked to your trust anchor');
    expect(substituted).not.toContain('Hash chain contiguous');
  });

  it('the headline words and exit code per verdict, as @agledger/verify and the Python agledger-verify print them', () => {
    const cases: Array<[string, number, string]> = [
      [`verify ${VECTORS}/valid.json --trust-anchor ${PIN}`, 0, 'PASS  Record:'],
      [`verify ${VECTORS}/valid.json`, 0, 'VERIFIED, NOT ANCHORED  Record:'],
      [`verify ${VECTORS}/valid.json --trust-anchor sha256:${'ab'.repeat(32)}`, 3, 'NOT ANCHORED  Record:'],
      [`verify ${VECTORS}/hash-mismatch.json --trust-anchor ${PIN}`, 1, 'FAIL  Record:'],
    ];
    const verdicts = ['trusted', 'unanchored', 'unanchored', 'failed'];
    cases.forEach(([args, code, headline], i) => {
      let stdout: string;
      let status = 0;
      try {
        stdout = human(args);
      } catch (err) {
        stdout = String((err as { stdout?: string }).stdout);
        status = (err as { status?: number }).status ?? -1;
      }
      expect(status).toBe(code);
      expect(stdout.startsWith(headline)).toBe(true);
      const json = run(`${args} --json`);
      expect(json.exitCode).toBe(code);
      expect(JSON.parse(json.stdout).verdict).toBe(verdicts[i]);
    });
  });

  it('a pinned run that verified no signature under an anchored key is unanchored, not trusted', () => {
    const unsigned = `${VECTORS}/unsigned.json --keys ${VECTORS}/keys-oob.json --trust-anchor ${PIN}`;
    const json = run(`verify ${unsigned} --json`);
    // A pin was asked for and not met: exit 3, as agledger-verify exits.
    expect(json.exitCode).toBe(3);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.keyTrust.status).toBe('no_anchored_signature');
    expect(parsed.verdict).toBe('unanchored');

    let out = '';
    try {
      human(`verify ${unsigned}`);
    } catch (err) {
      expect((err as { status?: number }).status).toBe(3);
      out = String((err as { stdout?: string }).stdout);
    }
    expect(out.startsWith('VERIFIED, NOT ANCHORED  Record:')).toBe(true);
    expect(out).not.toContain('PASS');
    expect(out).toContain('Nothing failed, but this is NOT a trusted verdict: the --trust-anchor was walked, but no signature here verified under a key it anchors.');
    expect(out).toContain(`Keys: walked from --trust-anchor ${PIN}; no signature verified under an anchored key.`);
    expect(out).not.toContain('linked to your trust anchor.');
  });

  it('takes FILE after a repeatable flag, and refuses a missing FILE without advertising retired flags', () => {
    const after = run(`verify --trust-anchor ${PIN} --distrusted-key sha256:${'cd'.repeat(32)} ${VECTORS}/valid.json --json`);
    expect(after.exitCode).toBe(0);
    expect(JSON.parse(after.stdout).keyTrust.status).toBe('walked');

    const missing = run(`verify --trust-anchor ${PIN} --json`);
    expect(missing.exitCode).toBe(2);
    expect(JSON.parse(missing.stdout || missing.stderr).code).toBe('MISSING_INPUT');
    expect(missing.stdout + missing.stderr).not.toContain('--distrusted-keys');
    expect(run('verify --help').stdout).not.toContain('--distrusted-keys');
  });

  it('human output names unsigned entries as covered by the hash chain only', () => {
    const out = human(`verify ${VECTORS}/unsigned.json --keys ${VECTORS}/keys-oob.json`);
    expect(out).toContain('Unsigned: 3 of 3 entries carry no signature');
  });

  it('refuses a file that is not an agent cert key JWK with a usage error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agl-agent-keys-'));
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ kty: 'OKP', crv: 'Ed25519' }));
    const result = run(`verify ${LIVE}/export-cert-lifecycle.json --agent-keys ${join(dir, 'bad.json')} --json`);
    expect(result.exitCode).toBe(2);
    expect(result.stdout + result.stderr).toContain('INVALID_FIELD');
  });

  it('refuses a --keys window that is not RFC 3339 with a usage error naming the key', () => {
    const exp = JSON.parse(readFileSync(`${LIVE}/export-cert-lifecycle.json`, 'utf8')) as { exportMetadata: { signingPublicKeys: Record<string, string> } };
    const [keyId, publicKey] = Object.entries(exp.exportMetadata.signingPublicKeys)[0]!;
    const dir = mkdtempSync(join(tmpdir(), 'agl-keys-'));
    writeFileSync(join(dir, 'keys.json'), JSON.stringify({ data: [{ keyId, publicKey, activatedAt: 'yesterday' }] }));
    const result = run(`verify ${LIVE}/export-cert-lifecycle.json --keys ${join(dir, 'keys.json')} --json`);
    expect(result.exitCode).toBe(2);
    expect(parseJson(result)).toMatchObject({ code: 'INVALID_FIELD', message: expect.stringContaining(`(key ${keyId}) has activatedAt "yesterday", which is not an RFC 3339 instant`) });
  });
});

// ---------------------------------------------------------------------------
// verify: full vendored conformance corpus, manifest-driven. Every vector in
// manifest-export.json runs through the built CLI, so a regression in the
// verify-core dispatch (e.g. an Ed25519-only build) fails here instead of
// staying green behind the handful of hand-picked vectors above.
// ---------------------------------------------------------------------------
describe('verify command: conformance corpus (manifest-export.json)', () => {
  // The rules are the corpus's own SPEC.md ("What a runner does"): a vector is
  // skipped only when this host cannot compute an algorithm its
  // requiresAlgorithms names; a fail's first failure carries failureCode (at
  // brokenAt when given); expectVerdict, when present, is the verdict, and
  // absent, a pass given trustAnchors reads trusted; and
  // expectSignatureCoverage, when present, equals the reported counts.
  const CONFORMANCE = resolve(import.meta.dirname, '../testdata/conformance');
  /** Server 3.0.0 output, frozen: the pinned-on-anchoredFrom replay below holds a property of that corpus. */
  const SERVER_3 = resolve(import.meta.dirname, 'fixtures/server-3.0.0');
  interface ManifestVector {
    file: string;
    kind: string;
    expect: 'pass' | 'fail';
    failureCode?: string;
    brokenAt?: number;
    options?: {
      keysFile?: string;
      requireKeyId?: string;
      requireSuppliedKeys?: boolean;
      /**
       * A JSON array of agent cert public keys. Unmapped, a vector expecting
       * CHAIN_AGENT_SIGNATURE_INVALID runs with no agent keys, the check
       * reports skipped_no_input, the export passes, and the suite fails on a
       * vector that was never actually exercised.
       */
      agentKeysFile?: string;
      /** `sha256:<hex>` pins, each given as a --trust-anchor. */
      trustAnchors?: string[];
    };
    expectSignatureCoverage?: { signed: number; unsigned: number; skipped: number };
    /** The verdict to compare; absent, a pass given trustAnchors reads `trusted`. */
    expectVerdict?: string;
    /** Every signature algorithm the vector needs. */
    requiresAlgorithms: string[];
  }
  const loadManifest = (root: string) =>
    (JSON.parse(readFileSync(join(root, 'manifest-export.json'), 'utf-8')) as { vectors: ManifestVector[] }).vectors;
  const vectors = loadManifest(CONFORMANCE);

  /** The algorithms a vector names that this host cannot compute: the one reason to skip it. */
  const uncomputable = (vector: ManifestVector): string[] =>
    vector.requiresAlgorithms.filter((name) => {
      const algorithm = algorithmByName(name);
      return algorithm === null || !runtimeCanCompute(algorithm);
    });

  const flagsFor = (vector: ManifestVector, root = CONFORMANCE): string => {
    let flags = vector.options?.keysFile
      ? ` --keys ${join(root, vector.options.keysFile)}`
      : '';
    if (vector.options?.requireKeyId) flags += ` --require-key-id ${vector.options.requireKeyId}`;
    if (vector.options?.agentKeysFile) {
      flags += ` --agent-keys ${join(root, vector.options.agentKeysFile)}`;
    }
    if (vector.options?.requireSuppliedKeys) flags += ' --require-supplied-keys';
    for (const anchor of vector.options?.trustAnchors ?? []) flags += ` --trust-anchor ${anchor}`;
    return flags;
  };
  // An option flagsFor does not map runs the vector without it, and a renamed
  // key then passes or fails for the wrong reason.
  it('maps every option the manifest uses, and every vector names its algorithms', () => {
    const mapped = new Set(['keysFile', 'requireKeyId', 'requireSuppliedKeys', 'agentKeysFile', 'trustAnchors']);
    const used = new Set(vectors.flatMap((v) => Object.keys(v.options ?? {})));
    expect([...used].filter((k) => !mapped.has(k))).toEqual([]);
    for (const v of vectors) expect(Array.isArray(v.requiresAlgorithms) && v.requiresAlgorithms.length > 0, v.file).toBe(true);
  });
  interface Parsed {
    verdict: string;
    valid: boolean;
    brokenAt?: { code: string; position: number };
    keyTrust: { status: string };
    signatureCoverage: { signed: number; unsigned: number; skipped: number };
  }

  for (const vector of vectors) {
    const label =
      vector.expect === 'pass'
        ? `${vector.file} -> pass`
        : `${vector.file} -> fail (${vector.failureCode})`;
    it.skipIf(uncomputable(vector).length > 0)(label, () => {
      const result = run(`verify ${join(CONFORMANCE, vector.file)}${flagsFor(vector)} --json`);
      const parsed = JSON.parse(result.stdout) as Parsed;
      const pinned = (vector.options?.trustAnchors ?? []).length > 0;
      // Without a pin the JSON must say no key was anchored.
      if (!pinned) expect(parsed.keyTrust.status).toBe('no_anchor');
      if (vector.expectVerdict !== undefined) expect(parsed.verdict).toBe(vector.expectVerdict);
      else if (vector.expect === 'pass' && pinned) expect(parsed.verdict).toBe('trusted');
      if (vector.expectSignatureCoverage) {
        const { signed, unsigned, skipped } = parsed.signatureCoverage;
        expect({ signed, unsigned, skipped }).toEqual(vector.expectSignatureCoverage);
      }
      if (vector.expect === 'pass') {
        // A pinned run that does not anchor exits 3, as agledger-verify does.
        expect(result.exitCode).toBe(pinned && parsed.verdict !== 'trusted' ? 3 : 0);
        expect(parsed.valid).toBe(true);
        expect(parsed.brokenAt).toBeUndefined();
      } else {
        expect(result.exitCode).toBe(1);
        expect(parsed.valid).toBe(false);
        expect(parsed.brokenAt?.code).toBe(vector.failureCode);
        if (vector.brokenAt !== undefined) {
          expect(parsed.brokenAt?.position).toBe(vector.brokenAt);
        }
      }
    });
  }

  // Server 3.0.0 exports are each signed by one key line, so pinned on the key
  // each export names every verdict holds except the substituted key, which no
  // signed statement admits. From Server 4.0.0 a walk pinned on an ML-DSA key
  // alone does not reach the classical keys it succeeded, so the live corpus
  // pins those vectors itself.
  const STRANGER = `sha256:${'ab'.repeat(32)}`;
  for (const vector of loadManifest(SERVER_3)) {
    const substituted = vector.expect === 'pass' && vector.file === 'export/key-substitution.json';
    it(`server-3.0.0 ${vector.file} --trust-anchor -> ${substituted ? 'fail (CHAIN_SIGNING_KEY_UNANCHORED)' : vector.expect}`, () => {
      const exp = JSON.parse(readFileSync(join(SERVER_3, vector.file), 'utf-8')) as {
        exportMetadata: { anchoredFrom?: string | null };
      };
      const anchor = exp.exportMetadata.anchoredFrom ?? STRANGER;
      const result = run(`verify ${join(SERVER_3, vector.file)}${flagsFor(vector, SERVER_3)} --trust-anchor ${anchor} --json`);
      const parsed = JSON.parse(result.stdout) as Parsed;
      const pass = vector.expect === 'pass' && !substituted;
      expect(result.exitCode).toBe(pass ? (parsed.keyTrust.status === 'walked' ? 0 : 3) : 1);
      expect(parsed.valid).toBe(pass);
      // Trusted only when a signature verified under an anchored key: a pass
      // over unsigned entries alone is unanchored however the walk went.
      if (pass) {
        expect(parsed.verdict).toBe(parsed.keyTrust.status === 'walked' ? 'trusted' : 'unanchored');
        if (vector.file === 'export/unsigned.json') expect(parsed.keyTrust.status).toBe('no_anchored_signature');
      }
      if (substituted) expect(parsed.brokenAt).toMatchObject({ code: 'CHAIN_SIGNING_KEY_UNANCHORED', position: 2 });
      else if (!pass) expect(parsed.brokenAt?.code).toBe(vector.failureCode);
    });
  }
});

// ---------------------------------------------------------------------------
// first-run and error-surface contracts
// ---------------------------------------------------------------------------
describe('keyless discovery + error surfaces', () => {
  // These paths answer without an Authorization header, so the CLI
  // must not refuse them client-side. A bogus URL is fine: we assert the
  // request was attempted (a network failure), never AUTH_REQUIRED.
  // A closed port on loopback: connects fast and fails with ECONNREFUSED.
  const unreachable = 'http://127.0.0.1:45999';

  for (const cmd of [
    'api GET /health',
    'api GET /llms.txt',
    'api GET /openapi.json',
    'api GET /v1/conformance',
  ]) {
    it(`\`${cmd}\` is attempted without a key`, () => {
      const result = run(`${cmd} --json --api-url ${unreachable}`);
      const parsed = parseJson(result);
      expect(parsed.code).not.toBe('AUTH_REQUIRED');
      expect(parsed.code).toBe('NETWORK_ERROR');
    });
  }

  it('a write still requires a key', () => {
    const result = run(`api POST /v1/records --data '{"x":1}' --json --api-url ${unreachable}`);
    expect(parseJson(result).code).toBe('AUTH_REQUIRED');
  });

  it('a non-public GET still requires a key', () => {
    const result = run(`api GET /v1/records --json --api-url ${unreachable}`);
    expect(parseJson(result).code).toBe('AUTH_REQUIRED');
  });

  // "fetch failed" alone could not distinguish DNS from refusal.
  it('NETWORK_ERROR names the URL it tried and the cause code', () => {
    const result = run(`api GET /health --json --api-url ${unreachable}`);
    const parsed = parseJson(result);
    expect(String(parsed.message)).toContain(unreachable);
    expect(String(parsed.message)).toMatch(/ECONNREFUSED|ENOTFOUND|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT/);
  });

  // verify has neither --data nor --input, so it must not borrow
  // the api command's recovery text.
  it('verify does not suggest flags it does not have', () => {
    const result = run('verify /nonexistent-path-for-test.json --json');
    expect(result.exitCode).not.toBe(0);
    const suggestion = String(parseJson(result).suggestion ?? '');
    expect(suggestion).not.toContain('--data');
    expect(suggestion).not.toContain('--input');
  });

  it('verify does not suggest api-only flags on malformed JSON either', () => {
    const bad = tmpJson('not-an-export');
    writeFileSync(bad, '{ this is not json');
    const result = run(`verify ${bad} --json`);
    expect(result.exitCode).not.toBe(0);
    const suggestion = String(parseJson(result).suggestion ?? '');
    expect(suggestion).not.toContain('--data');
    expect(suggestion).not.toContain('--input');
  });

  // An unknown verb gave no nearest match and no way forward.
  it('an unknown command suggests a nearest match and a way forward', () => {
    const result = run('discovr --json');
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('COMMAND_NOT_FOUND');
    expect(parsed.didYouMean).toBe('discover');
    expect(String(parsed.suggestion)).toContain('list-commands');
  });
});

// ---------------------------------------------------------------------------
// --dry-run must describe the call the CLI would actually make
// ---------------------------------------------------------------------------
describe('--dry-run reports the real resolved URL', () => {
  // The agledger.example.com placeholder was removed from createApiClient,
  // but resolvedAuth kept its own copy. The result was a
  // dry run that reported a host the real call refuses to use: --dry-run
  // printed apiUrl agledger.example.com and exited 0, while the identical
  // invocation without --dry-run exited 2 with CONFIG_ERROR.
  it('never invents a placeholder host when no URL is configured', () => {
    const result = run('api GET /v1/records --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(JSON.stringify(parsed)).not.toContain('agledger.example.com');
    expect(parsed.auth.apiUrl).toBeNull();
  });

  it('names the error the real call would raise when no URL is configured', () => {
    const result = run('api GET /v1/records --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    const parsed = JSON.parse(result.stdout);
    expect(String(parsed.auth.apiUrlSource)).toContain('CONFIG_ERROR');
  });

  it('agrees with the real call: dry-run URL null iff the real call exits 2', () => {
    const dry = run('api GET /v1/records --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
    });
    const real = run('api GET /v1/records --json', { AGLEDGER_API_KEY: 'agl_adm_test' });
    expect(JSON.parse(dry.stdout).auth.apiUrl).toBeNull();
    expect(real.exitCode).toBe(2);
    expect(parseJson(real).code).toBe('CONFIG_ERROR');
  });

  it('names the error the real call would raise when the URL is unusable', () => {
    const dry = run('api GET /v1/records --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
      AGLEDGER_API_URL: 'not-a-url',
    });
    expect(dry.exitCode).toBe(0);
    expect(String(JSON.parse(dry.stdout).auth.apiUrlSource)).toContain('CONFIG_ERROR');
  });

  it('echoes the configured URL when one IS supplied', () => {
    const result = run('api GET /v1/records --dry-run --json', {
      AGLEDGER_API_KEY: 'agl_adm_test',
      AGLEDGER_API_URL: 'https://agledger.internal.example.com',
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.auth.apiUrl).toBe('https://agledger.internal.example.com');
    expect(parsed.auth.apiUrlSource).toBeUndefined();
  });
});

describe('the API URL is checked before the credential', () => {
  it('with neither a URL nor a key, the missing URL is reported (exit 2 CONFIG_ERROR)', () => {
    const result = run('api GET /v1/records --json');
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('CONFIG_ERROR');
    expect(String(parsed.message)).toContain('No API URL configured');
  });

  // "Invalid URL" used to surface at request time as UNKNOWN_ERROR, exit 1.
  for (const [label, args, env] of [
    ['--api-url', '--api-url not-a-url', {}],
    ['AGLEDGER_API_URL', '', { AGLEDGER_API_URL: 'not-a-url' }],
    ['--api-url without a scheme', '--api-url localhost:3100', {}],
  ] as const) {
    it(`a malformed URL from ${label} is CONFIG_ERROR, exit 2, with or without a key`, () => {
      for (const key of ['', 'agl_adm_test']) {
        const result = run(`api GET /v1/records --json ${args}`, { ...env, AGLEDGER_API_KEY: key });
        expect(result.exitCode).toBe(2);
        const parsed = parseJson(result);
        expect(parsed.code).toBe('CONFIG_ERROR');
        expect(String(parsed.message)).toContain(`API URL from ${label.split(' ')[0]!}`);
      }
    });
  }

  it("a malformed URL stored on a profile is CONFIG_ERROR, exit 2, naming the profile", () => {
    const home = isolatedHome();
    const configDir = join(home, '.agledger');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ profiles: { prod: { apiKey: 'agl_adm_k', apiUrl: 'not-a-url' } }, activeProfile: 'prod' }),
      { flag: 'w', mode: 0o600 },
    );
    const result = run('api GET /health --json', { HOME: home });
    expect(result.exitCode).toBe(2);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('CONFIG_ERROR');
    expect(String(parsed.message)).toContain("profile 'prod'");
    rmSync(home, { recursive: true, force: true });
  });

  it('login --oidc refuses a malformed URL before running the token source', () => {
    const home = isolatedHome();
    const result = run(`login --oidc --oidc-token-cmd 'exit 7' --api-url not-a-url --json`, { HOME: home });
    expect(result.exitCode).toBe(2);
    expect(parseJson(result).code).toBe('CONFIG_ERROR');
    rmSync(home, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// OIDC token sources: precedence, stored sources, failures
// ---------------------------------------------------------------------------
describe('OIDC token sources', () => {
  const unreachable = 'http://127.0.0.1:45999';
  const JWT = `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from('{"sub":"agent-1"}').toString('base64url')}.c2ln`;
  const withProfile = (profiles: Record<string, unknown>): string => {
    const home = isolatedHome();
    mkdirSync(join(home, '.agledger'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, '.agledger', 'config.json'),
      JSON.stringify({ profiles, activeProfile: Object.keys(profiles)[0] }),
      { mode: 0o600 },
    );
    return home;
  };

  it('AGLEDGER_OIDC_TOKEN_CMD is used when no API key is set, and --dry-run names it without running it', () => {
    const result = run(`api GET /v1/records --dry-run --json --api-url ${unreachable}`, {
      AGLEDGER_OIDC_TOKEN_CMD: 'exit 99',
    });
    expect(result.exitCode).toBe(0);
    const auth = JSON.parse(result.stdout).auth;
    expect(auth.credential).toBe('oidc-cert');
    expect(auth.oidcTokenSource).toBe('AGLEDGER_OIDC_TOKEN_CMD');
    expect(auth.source).toBe('env');
    expect(auth.apiKey).toBeNull();
  });

  it('an API key outranks both token sources', () => {
    const result = run(`api GET /v1/records --dry-run --json --api-url ${unreachable}`, {
      AGLEDGER_API_KEY: 'agl_agt_explicit',
      AGLEDGER_OIDC_TOKEN_CMD: 'exit 99',
      AGLEDGER_OIDC_TOKEN_FILE: '/tmp/x',
    });
    const auth = JSON.parse(result.stdout).auth;
    expect(auth.credential).toBe('api-key');
    expect(auth.apiKey).toBe('****icit');
  });

  it('the command outranks the file', () => {
    const result = run(`api GET /v1/records --dry-run --json --api-url ${unreachable}`, {
      AGLEDGER_OIDC_TOKEN_CMD: 'exit 99',
      AGLEDGER_OIDC_TOKEN_FILE: '/tmp/x',
    });
    expect(JSON.parse(result.stdout).auth.oidcTokenSource).toBe('AGLEDGER_OIDC_TOKEN_CMD');
    const fileOnly = run(`api GET /v1/records --dry-run --json --api-url ${unreachable}`, {
      AGLEDGER_OIDC_TOKEN_FILE: '/tmp/x',
    });
    expect(JSON.parse(fileOnly.stdout).auth.oidcTokenSource).toBe('AGLEDGER_OIDC_TOKEN_FILE');
  });

  it('an env token source outranks a stored profile key', () => {
    const home = withProfile({ default: { apiKey: 'agl_adm_stored', apiUrl: unreachable } });
    const result = run('api GET /v1/records --dry-run --json', { HOME: home, AGLEDGER_OIDC_TOKEN_FILE: '/tmp/x' });
    expect(JSON.parse(result.stdout).auth.credential).toBe('oidc-cert');
    rmSync(home, { recursive: true, force: true });
  });

  it('a profile stored by `login --oidc` resolves to its token source', () => {
    const home = withProfile({
      work: { apiUrl: unreachable, oidc: { tokenCommand: 'exit 99', agentId: 'a-1' } },
    });
    const result = run('api GET /v1/records --dry-run --json', { HOME: home });
    const auth = JSON.parse(result.stdout).auth;
    expect(auth.credential).toBe('oidc-cert');
    expect(auth.source).toBe('profile');
    expect(auth.oidcTokenSource).toBe("profile 'work' oidc.tokenCommand");
    const listed = JSON.parse(run('config list --json', { HOME: home }).stdout);
    expect(listed.profiles[0].credential).toBe('oidc-cert');
    rmSync(home, { recursive: true, force: true });
  });

  it('a failing token command exits 3 naming the variable and carrying its stderr', () => {
    const result = run(`api GET /v1/records --json --api-url ${unreachable}`, {
      AGLEDGER_OIDC_TOKEN_CMD: 'echo "idp unreachable" >&2; exit 4',
    });
    expect(result.exitCode).toBe(3);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('OIDC_TOKEN_SOURCE_FAILED');
    expect(parsed.message).toContain('AGLEDGER_OIDC_TOKEN_CMD');
    expect(parsed.message).toContain('idp unreachable');
  });

  it('an unreadable token file exits 3 naming the variable', () => {
    const result = run(`api GET /v1/records --json --api-url ${unreachable}`, {
      AGLEDGER_OIDC_TOKEN_FILE: '/nonexistent/agledger-token',
    });
    expect(result.exitCode).toBe(3);
    const parsed = parseJson(result);
    expect(parsed.code).toBe('OIDC_TOKEN_SOURCE_FAILED');
    expect(parsed.message).toContain('AGLEDGER_OIDC_TOKEN_FILE');
  });

  it('--verbose names the source and never prints the token', () => {
    const result = run(`api GET /v1/records --json --verbose --api-url ${unreachable}`, {
      AGLEDGER_OIDC_TOKEN_CMD: `printf '%s' '${JWT}'`,
    });
    // The exchange cannot reach the Server, so the run fails; the diagnostics come first.
    const lines = result.stderr.split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ verbose: true, event: 'auth', credential: 'oidc-cert', source: 'AGLEDGER_OIDC_TOKEN_CMD' });
    expect(result.stderr).not.toContain(JWT);
    expect(result.stdout).not.toContain(JWT);
  });

  it('--verbose names an API key source without printing the key', () => {
    const result = run(`api GET /health --json --verbose --api-url ${unreachable}`, {
      AGLEDGER_API_KEY: 'agl_agt_verysecretvalue',
    });
    const first = JSON.parse(result.stderr.split('\n')[0]!);
    expect(first).toMatchObject({ event: 'auth', credential: 'api-key', source: 'AGLEDGER_API_KEY' });
    expect(result.stderr).not.toContain('verysecretvalue');
  });

  it('the no-credential error lists the API key and both token sources', () => {
    const parsed = parseJson(run(`api GET /v1/records --json --api-url ${unreachable}`));
    expect(parsed.code).toBe('AUTH_REQUIRED');
    for (const name of ['AGLEDGER_API_KEY', 'AGLEDGER_OIDC_TOKEN_CMD', 'AGLEDGER_OIDC_TOKEN_FILE']) {
      expect(parsed.suggestion).toContain(name);
    }
  });

  it('login --oidc without a token source fails before any request', () => {
    const home = isolatedHome();
    const result = run(`login --oidc --json --api-url ${unreachable}`, { HOME: home });
    expect(result.exitCode).toBe(3);
    expect(parseJson(result).suggestion).toContain('AGLEDGER_OIDC_TOKEN_CMD');
    rmSync(home, { recursive: true, force: true });
  });

  it('login --oidc refuses an API key alongside it', () => {
    const home = isolatedHome();
    const result = run(`login --oidc --json --api-url ${unreachable}`, {
      HOME: home,
      AGLEDGER_API_KEY: 'agl_agt_x',
      AGLEDGER_OIDC_TOKEN_CMD: 'exit 99',
    });
    expect(result.exitCode).toBe(2);
    rmSync(home, { recursive: true, force: true });
  });

  it('login --oidc with a token file saves without exchanging, so the token stays unspent', () => {
    const home = isolatedHome();
    const file = tmpJson('x');
    writeFileSync(file, `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from('{"sub":"pod-a"}').toString('base64url')}.c2ln`);
    // The URL is unreachable: any exchange attempt would fail with NETWORK_ERROR.
    const result = run(`login --oidc --oidc-token-file ${file} --json --api-url ${unreachable}`, { HOME: home });
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({ saved: true, verified: false, tokenSource: 'file', oidcSub: 'pod-a' });
    const cfg = JSON.parse(readFileSync(join(home, '.agledger', 'config.json'), 'utf8'));
    expect(cfg.profiles.default.oidc).toEqual({ tokenFile: file });
    rmSync(home, { recursive: true, force: true });
  });

  it('login --oidc stores nothing when the token source fails', () => {
    const home = isolatedHome();
    const result = run(`login --oidc --json --api-url ${unreachable}`, {
      HOME: home,
      AGLEDGER_OIDC_TOKEN_CMD: 'exit 5',
    });
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(run('config list --json', { HOME: home }).stdout).profiles).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// --paginate under OIDC: one client, one exchange, for every page
// ---------------------------------------------------------------------------
describe('--paginate with an OIDC token source', () => {
  it('exchanges once for the whole walk, as a token file requires', async () => {
    const { createServer } = await import('node:http');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    let exchanges = 0;
    const bearers: string[] = [];
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/auth/oidc/cert') {
        exchanges += 1;
        // The real Server refuses a token id it has already exchanged.
        if (exchanges > 1) {
          res.statusCode = 409;
          res.end(JSON.stringify({ detail: 'This OIDC token id has already been exchanged' }));
          return;
        }
        const t = Date.now();
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            certJws: 'cert-1',
            cert: { id: 'c1', issuedAt: new Date(t).toISOString(), expiresAt: new Date(t + 600_000).toISOString() },
          }),
        );
        return;
      }
      bearers.push(String(req.headers.authorization));
      const page = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('cursor') ?? '0');
      res.end(JSON.stringify({ data: [{ n: page }], hasMore: page < 2, nextCursor: String(page + 1) }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const file = tmpJson('x');
    writeFileSync(
      file,
      `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from('{"sub":"a"}').toString('base64url')}.c2ln`,
    );
    try {
      const { stdout } = await promisify(execFile)('node', [BIN, 'api', 'GET', '/v1/records', '--paginate', '--json'], {
        env: {
          ...process.env,
          AGLEDGER_API_KEY: '',
          AGLEDGER_OIDC_TOKEN_CMD: '',
          AGLEDGER_ON_BEHALF_OF_CMD: '',
          AGLEDGER_ON_BEHALF_OF_FILE: '',
          AGLEDGER_API_URL: `http://127.0.0.1:${port}`,
          AGLEDGER_OIDC_TOKEN_FILE: file,
          HOME: isolatedHome(),
        },
      });
      expect(stdout.trim().split('\n').map((l) => JSON.parse(l).n)).toEqual([0, 1, 2]);
      expect(exchanges).toBe(1);
      expect(bearers).toEqual(['Bearer cert-1', 'Bearer cert-1', 'Bearer cert-1']);
    } finally {
      server.close();
    }
  });
});

describe('a refused OIDC cert exchange reaches the user', () => {
  it('AGLEDGER_OIDC_AGENT_ID is sent as an assertion, and a 403 CERT_AGENT_BINDING_MISMATCH forwards its recoveryHint and exits 4', async () => {
    const { createServer } = await import('node:http');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const recoveryHint =
      'Bind the agent to this identity, then retry with agentId omitted (or equal to that agent). ' +
      'PATCH /v1/agents/agent-2 with { "oidcIss": "https://idp.example", "oidcSub": "<the sub in your token>" }';
    let sentAgentId: unknown;
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d: Buffer) => (raw += d.toString('utf8')));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/auth/oidc/cert') {
          sentAgentId = (JSON.parse(raw) as { agentId?: unknown }).agentId;
          res.statusCode = 403;
          res.end(
            JSON.stringify({
              type: '/problems/forbidden',
              title: 'Forbidden',
              status: 403,
              detail: 'The body names agent agent-2, but this token binds to no agent.',
              error: 'CERT_AGENT_BINDING_MISMATCH',
              recoveryHint,
              retryable: false,
            }),
          );
          return;
        }
        res.statusCode = 500;
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const jwt = `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from('{"sub":"a"}').toString('base64url')}.c2ln`;
    try {
      const failed = (await promisify(execFile)('node', [BIN, 'api', 'GET', '/v1/auth/me', '--json'], {
        env: {
          ...process.env,
          AGLEDGER_API_KEY: '',
          AGLEDGER_OIDC_TOKEN_FILE: '',
          AGLEDGER_ON_BEHALF_OF_CMD: '',
          AGLEDGER_ON_BEHALF_OF_FILE: '',
          AGLEDGER_API_URL: `http://127.0.0.1:${port}`,
          AGLEDGER_OIDC_TOKEN_CMD: `printf '%s' '${jwt}'`,
          AGLEDGER_OIDC_AGENT_ID: 'agent-2',
          HOME: isolatedHome(),
        },
      }).catch((e: unknown) => e)) as { code?: number; stderr?: string };
      expect(sentAgentId).toBe('agent-2');
      expect(failed.code).toBe(4);
      const err = JSON.parse(String(failed.stderr).trim().split('\n').at(-1) ?? '{}');
      expect(err.code).toBe('OIDC_EXCHANGE_FAILED');
      expect(err.status).toBe(403);
      expect(err.message).toContain('this token binds to no agent');
      expect(err.apiError.error).toBe('CERT_AGENT_BINDING_MISMATCH');
      expect(err.apiError.recoveryHint).toBe(recoveryHint);
      expect(String(failed.stderr)).not.toContain(jwt);
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// A write that outlives the client timeout
// ---------------------------------------------------------------------------
describe('agledger api: a timed-out write carries its Idempotency-Key', () => {
  /** Async, so a server in this process can answer while the CLI runs. */
  const runAsync = (args: string[], env: Record<string, string>) =>
    new Promise<{ stdout: string; stderr: string; exitCode: number }>((done) => {
      execFile(
        'node',
        [BIN, ...args],
        { env: { ...process.env, AGLEDGER_API_KEY: 'agl_agt_t', HOME: tmpdir(), ...env }, timeout: SPAWN_TIMEOUT },
        (err, stdout, stderr) => {
          const code = (err as { code?: number } | null)?.code;
          done({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: err ? (typeof code === 'number' ? code : 1) : 0 });
        },
      );
    });

  /** Holds the first POST past the CLI's timeout; answers a repeat of its key from the first. */
  const startServer = async () => {
    const seen = new Map<string, string>();
    const keys: Array<string | undefined> = [];
    const server: Server = createServer((req: IncomingMessage, res) => {
      const key = req.headers['idempotency-key'] as string | undefined;
      keys.push(key);
      if (req.method === 'POST' && key) {
        const existing = seen.get(key);
        if (existing === undefined) {
          seen.set(key, `rec-${seen.size + 1}`);
          return; // hold: the client times out first
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: existing }));
        return;
      }
      // Held GETs too, to prove a read claims no key.
      if (req.url === '/slow') return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { server, url, keys, seen };
  };

  it('names the key on TIMEOUT, and rerunning with it replays instead of duplicating', async () => {
    const { server, url, keys, seen } = await startServer();
    try {
      const env = { AGLEDGER_API_URL: url, AGLEDGER_TIMEOUT: '0.4' };
      const first = await runAsync(['api', 'POST', '/v1/records', '-F', 'type=x', '--json'], env);
      expect(first.exitCode).toBe(10);
      const err = JSON.parse(first.stderr.split('\n')[0]);
      expect(err.code).toBe('TIMEOUT');
      expect(err.idempotencyKey).toBe(keys[0]);
      expect(err.suggestion).toContain(`--idempotency-key ${err.idempotencyKey}`);
      expect(err.suggestion).not.toContain('Retry the same command.');
      expect(err.suggestion).toContain('AGLEDGER_TIMEOUT');

      const second = await runAsync(
        ['api', 'POST', '/v1/records', '-F', 'type=x', '--idempotency-key', err.idempotencyKey, '--json'],
        env,
      );
      expect(second.exitCode).toBe(0);
      expect(JSON.parse(second.stdout)).toEqual({ id: 'rec-1' });
      expect(seen.size).toBe(1);
    } finally {
      server.close();
    }
  });

  it('AGLEDGER_TIMEOUT must be a positive number of seconds, or the call exits 2 CONFIG_ERROR', async () => {
    for (const bad of ['0', '-5', 'abc', '', '2147484']) {
      const result = await runAsync(['api', 'GET', '/health', '--json'], { AGLEDGER_API_URL: 'http://127.0.0.1:1', AGLEDGER_TIMEOUT: bad });
      expect(result.exitCode, bad).toBe(2);
      const err = JSON.parse(result.stderr.split('\n')[0]);
      expect(err.code).toBe('CONFIG_ERROR');
      expect(err.message).toContain('AGLEDGER_TIMEOUT');
    }
  });

  it('a timed-out GET claims no key', async () => {
    const { server, url } = await startServer();
    try {
      const result = await runAsync(['api', 'GET', '/slow', '--json'], {
        AGLEDGER_API_URL: url,
        AGLEDGER_TIMEOUT: '0.4',
      });
      expect(result.exitCode).toBe(10);
      const err = JSON.parse(result.stderr.split('\n')[0]);
      expect(err.code).toBe('TIMEOUT');
      expect(err).not.toHaveProperty('idempotencyKey');
      expect(err.suggestion).not.toContain('idempotency');
    } finally {
      server.close();
    }
  });

  it('--verbose shows the key a POST is sent under, and none for a GET', async () => {
    const { server, url } = await startServer();
    try {
      const env = { AGLEDGER_API_URL: url, AGLEDGER_TIMEOUT: '0.4' };
      const post = await runAsync(['api', 'POST', '/v1/records', '--verbose', '--idempotency-key', 'my-key', '--json'], env);
      const lines = post.stderr.split('\n').map((l) => JSON.parse(l));
      expect(lines.find((l) => l.event === 'request')).toMatchObject({ method: 'POST', idempotencyKey: 'my-key' });
      const get = await runAsync(['api', 'GET', '/health', '--verbose', '--json'], env);
      expect(get.stderr).not.toContain('idempotencyKey');
    } finally {
      server.close();
    }
  });

  it('a connection dropped after the request went out carries the key too', async () => {
    const server = createServer((req) => req.socket.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const result = await runAsync(['api', 'POST', '/v1/records', '--json'], { AGLEDGER_API_URL: url });
      expect(result.exitCode).toBe(9);
      const err = JSON.parse(result.stderr.split('\n')[0]);
      expect(err.code).toBe('NETWORK_ERROR');
      expect(err.suggestion).toContain(`--idempotency-key ${err.idempotencyKey}`);
    } finally {
      server.close();
    }
  });

  it('a refused connection never sent anything, so it names no key', async () => {
    // A port that was just listening and is not now. (Port 9 is on fetch's blocked list, which fails differently.)
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as { port: number }).port;
    await new Promise((r) => probe.close(r));
    const result = await runAsync(['api', 'POST', '/v1/records', '--json'], { AGLEDGER_API_URL: `http://127.0.0.1:${port}` });
    const err = JSON.parse(result.stderr.split('\n')[0]);
    expect(err.code).toBe('NETWORK_ERROR');
    expect(err).not.toHaveProperty('idempotencyKey');
  });
});

describe('verify command: an embedded checkpoint and Receipts', () => {
  const EVIDENCE = join(import.meta.dirname, 'fixtures', 'evidence-4.0.0');
  const human = (args: string): string =>
    execSync(`script -qec ${JSON.stringify(`node ${BIN} ${args}`)} /dev/null`, {
      encoding: 'utf-8',
      env: { ...process.env, HOME: tmpdir(), NO_COLOR: '1' },
    });

  it('holds the chain to the checkpoint the export embeds', () => {
    const ok = run(`verify ${join(EVIDENCE, 'checkpoint.json')} --json`);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout).checkpointEvidence).toEqual({ position: 5, state: 'verified' });
    expect(human(`verify ${join(EVIDENCE, 'checkpoint.json')}`)).toContain('Checkpoint: the signed checkpoint at position 5 verified; the chain is held to it.');

    const cut = run(`verify ${join(EVIDENCE, 'checkpoint-cut.json')} --json`);
    expect(cut.exitCode).toBe(1);
    expect(JSON.parse(cut.stdout).brokenAt.code).toBe('CHECKPOINT_ROW_MISSING');
  });

  it('verifies the Receipts of a ?receipts=true export', () => {
    expect(human(`verify ${join(EVIDENCE, 'receipts.json')}`)).toContain('Receipts: 5/5 verified.');
    const swapped = run(`verify ${join(EVIDENCE, 'receipts-swapped.json')} --json`);
    expect(swapped.exitCode).toBe(1);
    expect(JSON.parse(swapped.stdout).brokenAt.code).toBe('RECEIPT_INVALID');
  });
});

describe('verify flagWording', () => {
  it.each([
    ['If the operator confirms it, give distrustedKeys sha256:ab@x.', 'If the operator confirms it, give --distrusted-key sha256:ab@x.'],
    ['distrustedKeys gives k the instant t', '--distrusted-key gives k the instant t'],
    [`if k leaked as well, add sha256:${'c'.repeat(64)} to distrustedKeys too.`, `if k leaked as well, add --distrusted-key sha256:${'c'.repeat(64)} too.`],
    ['k is in distrustedKeys, and this closure still counts', 'k is given as a --distrusted-key, and this closure still counts'],
    ['If k is honest, pin sha256:e in trustAnchors (VAULT_TRUST_ANCHORS on the Server)', 'If k is honest, pin sha256:e with --trust-anchor (VAULT_TRUST_ANCHORS on the Server)'],
    ['No trustAnchors were given, so ... (sha256:<hex>) as trustAnchors.', 'No --trust-anchor was given, so ... (sha256:<hex>) as --trust-anchor.'],
    ['(requireKeyId, or requireSuppliedKeys refusing a key)', '(--require-key-id, or --require-supplied-keys refusing a key)'],
    ['distrustedFrom and VAULT_DISTRUSTED_KEYS stay as they are', 'distrustedFrom and VAULT_DISTRUSTED_KEYS stay as they are'],
  ])('%s', (from, to) => {
    expect(flagWording(from)).toBe(to);
  });
});

describe('agledger api: text responses', () => {
  const html = '<!doctype html>\n<html><body>\n<script type="application/json" id="agledger-audit-export">{"a":1}</script>\n</body></html>\n';

  const withServer = async (fn: (apiUrl: string, seen: string[]) => Promise<void>) => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.url ?? '');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(html);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, seen);
    } finally {
      server.close();
    }
  };

  const runAsync = async (args: string[]) => {
    const { promisify } = await import('node:util');
    return promisify(execFile)('node', [BIN, ...args], {
      env: { ...process.env, AGLEDGER_OIDC_TOKEN_CMD: '', AGLEDGER_OIDC_TOKEN_FILE: '', HOME: tmpdir() },
    });
  };

  it('writes an html audit export to stdout exactly as sent, not JSON-wrapped', async () => {
    await withServer(async (apiUrl, seen) => {
      const { stdout } = await runAsync([
        'api', 'GET', '/v1/records/r1/audit-export', '-F', 'format=html', '--api-url', apiUrl, '--api-key', 'k',
      ]);
      expect(stdout).toBe(html);
      expect(seen[0]).toBe('/v1/records/r1/audit-export?format=html');
    });
  });

  it('--output writes the html to a file byte for byte', async () => {
    await withServer(async (apiUrl) => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-out-'));
      const file = join(dir, 'audit.html');
      const { stdout } = await runAsync([
        'api', 'GET', '/v1/records/r1/audit-export', '-F', 'format=html', '--output', file, '--api-url', apiUrl, '--api-key', 'k',
      ]);
      expect(stdout).toBe('');
      expect(readFileSync(file, 'utf-8')).toBe(html);
      rmSync(dir, { recursive: true, force: true });
    });
  });
});

describe('verify command: the HTML audit export (?format=html)', () => {
  // The pages embed Server 3.0.0 exports, so they are held against that frozen corpus.
  const CONFORMANCE = resolve(import.meta.dirname, 'fixtures/server-3.0.0');
  const HTML = resolve(import.meta.dirname, 'fixtures/html-export');
  const keys = join(CONFORMANCE, 'export/keys-oob.json');

  it('verifies the page the Server rendered exactly as the JSON it embeds', () => {
    const html = run(`verify ${join(HTML, 'valid.html')} --keys ${keys} --json`);
    const json = run(`verify ${join(CONFORMANCE, 'export/valid.json')} --keys ${keys} --json`);
    expect(html.exitCode).toBe(0);
    expect(html.stdout).toBe(json.stdout);
  });

  it('fails a tampered page as it fails the tampered JSON', () => {
    const result = run(`verify ${join(HTML, 'hash-mismatch.html')} --keys ${keys} --json`);
    expect(result.exitCode).toBe(1);
    expect((JSON.parse(result.stdout) as { brokenAt?: { code: string } }).brokenAt?.code).toBe('CHAIN_HASH_MISMATCH');
  });

  it('refuses an HTML file with no embedded export, or with two', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-html-'));
    try {
      const none = join(dir, 'none.html');
      writeFileSync(none, '<!DOCTYPE html><html><body></body></html>');
      const noneResult = run(`verify ${none} --json`);
      expect(noneResult.exitCode).toBe(2);
      expect(parseJson(noneResult).message).toContain('no <script id="agledger-audit-export"> element');

      const page = readFileSync(join(HTML, 'valid.html'), 'utf-8');
      const element = /<script type="application\/json" id="agledger-audit-export">[^\n]*<\/script>/.exec(page)?.[0] ?? '';
      expect(element).not.toBe('');
      const two = join(dir, 'two.html');
      writeFileSync(two, page.replace(element, element + element));
      const twoResult = run(`verify ${two} --json`);
      expect(twoResult.exitCode).toBe(2);
      expect(parseJson(twoResult).message).toContain('2 <script id="agledger-audit-export"> elements');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The OIDC cert is reused across commands
// ---------------------------------------------------------------------------
describe('OIDC cert cache across commands', () => {
  const runAsync = (args: string[], env: Record<string, string>) =>
    new Promise<{ stdout: string; stderr: string; exitCode: number }>((done) => {
      execFile('node', [BIN, ...args], { env: { ...process.env, AGLEDGER_API_KEY: '', ...env }, timeout: SPAWN_TIMEOUT }, (err, stdout, stderr) => {
        const code = (err as { code?: number } | null)?.code;
        done({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: err ? (typeof code === 'number' ? code : 1) : 0 });
      });
    });
  const b64url = (s: string) => Buffer.from(s).toString('base64url');
  const JWT = `${b64url('{"alg":"RS256"}')}.${b64url('{"sub":"agent-1"}')}.c2ln`;

  it('two commands make one exchange; AGLEDGER_OIDC_CERT_CACHE=0 makes one each; logout clears it', async () => {
    let exchanges = 0;
    const server: Server = createServer((req: IncomingMessage, res) => {
      res.writeHead(req.url === '/v1/auth/oidc/cert' ? 201 : 200, { 'content-type': 'application/json' });
      if (req.url === '/v1/auth/oidc/cert') {
        exchanges += 1;
        const now = Date.now();
        res.end(JSON.stringify({ certJws: `cert-${exchanges}`, cert: { id: `c${exchanges}`, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600_000).toISOString() } }));
        return;
      }
      res.end(JSON.stringify({ auth: req.headers.authorization }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const home = isolatedHome();
    const env = { HOME: home, AGLEDGER_API_URL: url, AGLEDGER_OIDC_TOKEN_CMD: `printf '%s' '${JWT}'` };
    try {
      const first = await runAsync(['api', 'GET', '/v1/auth/me', '--json'], env);
      const second = await runAsync(['api', 'GET', '/v1/auth/me', '--json'], env);
      expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
      expect(JSON.parse(second.stdout).auth).toBe('Bearer cert-1');
      expect(exchanges).toBe(1);

      await runAsync(['api', 'GET', '/v1/auth/me', '--json'], { ...env, AGLEDGER_OIDC_CERT_CACHE: '0' });
      await runAsync(['api', 'GET', '/v1/auth/me', '--json'], { ...env, AGLEDGER_OIDC_CERT_CACHE: '0' });
      expect(exchanges).toBe(3);

      expect(readdirSync(join(home, '.agledger', 'oidc-certs'))).toHaveLength(1);
      expect((await runAsync(['login', '--api-url', url, '--api-key', 'agl_agt_x', '--profile', 'p', '--json'], { HOME: home })).exitCode).toBe(0);
      expect((await runAsync(['logout', '--profile', 'p', '--json'], { HOME: home })).exitCode).toBe(0);
      expect(existsSync(join(home, '.agledger', 'oidc-certs'))).toBe(false);
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('writes on a cached cert carry a body signature under that cert\'s key, as the Server checks', async () => {
    let exchanges = 0;
    let bound = { kty: 'EC', crv: 'P-384', x: '', y: '' };
    const writes: number[] = [];
    const server: Server = createServer((req: IncomingMessage, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/auth/oidc/cert') {
          exchanges += 1;
          bound = (JSON.parse(raw) as { publicKeyJwk: { kty: 'EC'; crv: 'P-384'; x: string; y: string } }).publicKeyJwk;
          const now = Date.now();
          res.writeHead(201).end(JSON.stringify({ certJws: `cert-${exchanges}`, cert: { id: `c${exchanges}`, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600_000).toISOString() } }));
          return;
        }
        // The Server's check: the body signature verifies under the key the cert binds.
        const hex = createHash('sha256').update(raw, 'utf8').digest('hex');
        const ok = verifySignature(
          'sha384',
          Buffer.from(`agledger.agent.sig.v1\n${hex}`, 'utf8'),
          { key: createPublicKey({ key: bound, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
          Buffer.from(String(req.headers['x-agent-signature'] ?? ''), 'base64'),
        );
        writes.push(ok ? 201 : 401);
        res.writeHead(ok ? 201 : 401).end(JSON.stringify(ok ? { id: 'r' } : { error: 'UNAUTHORIZED', message: 'X-Agent-Signature does not verify against the ephemeral cert public key over the request body hash' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const home = isolatedHome();
    const env = { HOME: home, AGLEDGER_API_URL: url, AGLEDGER_OIDC_TOKEN_CMD: `printf '%s' '${JWT}'` };
    try {
      for (let i = 0; i < 3; i += 1) {
        const r = await runAsync(['api', 'POST', '/v1/records', '-F', 'type=t', '--json'], env);
        expect(r.exitCode, r.stderr).toBe(0);
      }
      expect(exchanges).toBe(1);
      expect(writes).toEqual([201, 201, 201]);
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// --paginate on a held-back stream
// ---------------------------------------------------------------------------
describe('agledger api --paginate: a held-back page is waited on, not read as the end', () => {
  const runAsync = (args: string[], env: Record<string, string>) =>
    new Promise<{ stdout: string; stderr: string; exitCode: number }>((done) => {
      execFile('node', [BIN, ...args], { env: { ...process.env, AGLEDGER_API_KEY: 'agl_agt_t', HOME: tmpdir(), ...env }, timeout: SPAWN_TIMEOUT }, (err, stdout, stderr) => {
        const code = (err as { code?: number } | null)?.code;
        done({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: err ? (typeof code === 'number' ? code : 1) : 0 });
      });
    });
  /** Serves page bodies by cursor; `answer` is called with the cursor and how often it has been asked for. */
  const serve = async (answer: (cursor: string, asked: number) => unknown) => {
    const seen: string[] = [];
    const server: Server = createServer((req: IncomingMessage, res) => {
      const cursor = new URL(req.url ?? '/', 'http://x').searchParams.get('cursor') ?? '';
      seen.push(cursor);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer(cursor, seen.filter((c) => c === cursor).length)));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  };

  it('resends the held-back cursor after retryAfterSeconds and streams every entry', async () => {
    const { server, seen, url } = await serve((cursor, asked) => {
      if (cursor === '') return { data: [{ n: 1 }], hasMore: true, nextCursor: 'c1', heldBack: true, retryAfterSeconds: 0 };
      // The first resume is still held back, empty, and hands back its cursor; the second is past the transaction.
      return asked === 1
        ? { data: [], hasMore: true, nextCursor: 'c1', heldBack: true, retryAfterSeconds: 0 }
        : { data: [{ n: 2 }, { n: 3 }], hasMore: false, heldBack: false };
    });
    try {
      const result = await runAsync(['api', 'GET', '/v1/audit-vault/export', '--paginate', '--api-url', url], {});
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split('\n').map((l) => JSON.parse(l).n)).toEqual([1, 2, 3]);
      expect(seen).toEqual(['', 'c1', 'c1']);
    } finally {
      server.close();
    }
  });

  it('names the database session holding a page back, on stderr while it waits and in the error when it gives up', async () => {
    const heldBy = { pid: 4242, applicationName: 'pg_dump', state: 'active', backendType: 'client backend' };
    const { server, url } = await serve((cursor) => (cursor === ''
      ? { data: [{ n: 1 }], hasMore: true, nextCursor: 'c1', heldBack: true, retryAfterSeconds: 0, heldBy }
      : { data: [{ n: 2 }], hasMore: false, heldBack: false, heldBy: null }));
    try {
      const result = await runAsync(['api', 'GET', '/v1/audit-vault/export', '--paginate', '--api-url', url], {});
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('resuming in 0 seconds. Held by the database session: pid 4242, application pg_dump, state active, backend client backend.');
    } finally {
      server.close();
    }
    const long = await serve(() => ({ data: [], hasMore: true, nextCursor: 'c1', heldBack: true, retryAfterSeconds: 301, heldBy }));
    try {
      const result = await runAsync(['api', 'GET', '/v1/audit-vault/export', '--paginate', '--api-url', long.url], {});
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim().split('\n').at(-1)!).message).toContain('retryAfterSeconds 301); the pages written so far are complete up to that point. Held by the database session: pid 4242');
    } finally {
      long.server.close();
    }
  });

  it('treats the read-log proof route\'s 409 (retryable false) as terminal: one request, the Server\'s body as the error', async () => {
    let asked = 0;
    const server: Server = createServer((_req, res) => {
      asked += 1;
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'READ_LOG_ROOT_MISMATCH', message: 'The log does not reproduce the signed root.', retryable: false }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const result = await runAsync(['api', 'GET', '/v1/audit/org-reads/checkpoints/abc/proof', '--api-url', url, '--paginate'], {});
      expect(result.exitCode).not.toBe(0);
      expect(asked).toBe(1);
      expect(JSON.parse(result.stderr.trim().split('\n').at(-1)!)).toMatchObject({ error: true, retryable: false });
    } finally {
      server.close();
    }
  });

  it('gives the cursor to resume from when the Server asks for a longer wait than it will make', async () => {
    const { server, url } = await serve(() => ({ data: [{ n: 1 }], hasMore: true, nextCursor: 'c1', heldBack: true, retryAfterSeconds: 3600 }));
    try {
      const result = await runAsync(['api', 'GET', '/v1/audit-vault/export', '--paginate', '--api-url', url], {});
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.split('\n')[0]!).n).toBe(1);
      const error = JSON.parse(result.stderr.split('\n').at(-1)!);
      expect(error).toMatchObject({ code: 'STREAM_HELD_BACK', cursor: 'c1' });
      expect(error.suggestion).toContain('-F cursor=c1');
    } finally {
      server.close();
    }
  });
});

describe('verify command: a page of a cross-record export on stdin', () => {
  // The page shapes of GET /v1/audit-vault/export and GET /v1/audit-vault/schema-chain/export.
  const entry = { position: 1, entryType: 'RECORD_CREATED', payload: {}, payloadHash: 'a'.repeat(64), previousHash: null };
  const exportMetadata = { orgId: 'org-1', exportedAt: '2026-12-01T00:00:00.000Z', totalEntries: 1, exportFormatVersion: '1.0' };
  const verificationGuide = { algorithm: 'SHA-256' };
  const pages = {
    bulk: { data: [entry], exportMetadata, chainMetadata: { firstPosition: 1, lastPosition: 1, hashChainValid: true }, verificationGuide, hasMore: false },
    'schema-chain': {
      data: [entry],
      exportMetadata,
      chainMetadata: { chain: 'schema-registry', orgId: 'org-1', checkpointKey: 'schema-registry:org-1', firstPosition: 1, lastPosition: 1, totalEntries: 1 },
      verificationGuide,
      hasMore: false,
    },
  } as const;

  it.each(['bulk', 'schema-chain'] as const)('refuses a %s page given as - by name, exit 2 and no verdict: a walk is read from files', (kind) => {
    const file = tmpJson(pages[kind]);
    for (const flags of ['', ' --json']) {
      const result = run(`verify -${flags} < ${file}`);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(JSON.parse(result.stderr)).toEqual({
        error: true,
        code: 'INVALID_EXPORT',
        message: NOT_A_RECORD_EXPORT[kind],
        suggestion:
          'Save each page of the walk to its own file and give the files, or the directory that holds them, as the targets. ' +
          "Use `agledger api GET /v1/records/{id}/audit-export` to obtain one record's export.",
      });
    }
  });

  it('refuses JSON that is neither an audit export nor a page, naming the file and both forms, exit 2', () => {
    const file = tmpJson({ a: 1 });
    const result = run(`verify ${file} --json`);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: 'INVALID_EXPORT',
      message: `${file} is not a record's audit export (exportMetadata + entries), nor a page of a walk of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export.`,
    });
  });

  it('reads a page file as a walk of one page: a row that names no chain is no entry of one, and is listed', () => {
    const result = run(`verify ${tmpJson(pages.bulk)} --json`);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ code: 'EMPTY_WALK', findings: [{ code: 'CHAIN_MALFORMED_ENTRY', page: 1 }] });
  });
});

/**
 * Walks of the bulk and schema-chain exports, as `agledger-verify` reads them:
 * the same inputs, refusals, headline words, sections and exit codes.
 * `fixtures/live-4.0.0/` holds unmodified pages a Server 4.0.0 served; tests
 * edit copies in a temporary directory, never the files.
 */
describe('verify command: a walk of the bulk or schema-chain export', () => {
  const LIVE = join(import.meta.dirname, 'fixtures', 'live-4.0.0');
  const PIN = (() => {
    const key = (JSON.parse(readFileSync(join(LIVE, 'verification-keys.json'), 'utf8')) as { data: Array<{ publicKey: string }> }).data[0]!;
    return `sha256:${createHash('sha256').update(Buffer.from(key.publicKey, 'base64')).digest('hex')}`;
  })();
  const human = (args: string, env: Record<string, string> = {}): { stdout: string; status: number } => {
    try {
      return { stdout: execSync(`script -qec ${JSON.stringify(`node ${BIN} ${args}`)} /dev/null`, { encoding: 'utf-8', env: { ...process.env, HOME: isolatedHome(), NO_COLOR: '1', ...env } }), status: 0 };
    } catch (err) {
      return { stdout: String((err as { stdout?: string }).stdout), status: (err as { status?: number }).status ?? -1 };
    }
  };
  const copyOf = (walk: string): string => {
    const to = join(mkdtempSync(join(tmpdir(), 'cli-walk-')), walk);
    cpSync(join(LIVE, walk), to, { recursive: true });
    return to;
  };
  const filesIn = (d: string): string[] => readdirSync(d).filter((f) => /\.(json|ndjson)$/.test(f)).sort().map((f) => join(d, f));
  /** Edit each NDJSON line of a page file. */
  const editLines = (file: string, edit: (line: Record<string, unknown>) => void): void => {
    const lines = readFileSync(file, 'utf8').split('\n').map((l) => {
      const v = JSON.parse(l) as Record<string, unknown>;
      edit(v);
      return JSON.stringify(v);
    });
    writeFileSync(file, lines.join('\n'));
  };
  const NEWEST = new Set(['01a24216-dc97-7147-8303-787463806990', '01a24216-dd6d-7b6d-92ab-f8407afe2e86', '01a24216-ddd1-761a-91c4-af9cd2723bde']);

  it('verifies a bulk walk trusted under the pin from its page files in any order, exit 0', () => {
    const files = filesIn(copyOf('bulk-ndjson')).reverse();
    const r = human(`verify ${files.join(' ')} --trust-anchor ${PIN}`);
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('PASS  Bulk export walk: 2 pages in 2 files, put in walk order by what they hold')).toBe(true);
    expect(r.stdout).toContain('Walk: ends at a null nextCursor, and nothing in the pages shows one missing.');
    expect(r.stdout).toContain('Entries: 69/69 verified');
    expect(r.stdout).toContain('Chains: 26 (26 whole, 0 held in part): 26 trusted');
    expect(r.stdout).toContain('Server statement: hashChainValid true on all 2 pages (unsigned; read beside the verdict, not as part of it)');
  });

  it('--json carries verify-core\'s walk result, verdict first, and the files in walk order', () => {
    const d = copyOf('bulk-ndjson');
    const r = run(`verify ${d} --trust-anchor ${PIN} --json`);
    expect(r.exitCode).toBe(0);
    const json = JSON.parse(r.stdout) as { verdict: string; kind: string; files: string[]; walk: { endsAtNullCursor: boolean }; chains: unknown[] };
    expect(Object.keys(json)[0]).toBe('verdict');
    expect(json).toMatchObject({ verdict: 'trusted', kind: 'bulk', walk: { endsAtNullCursor: true } });
    expect(json.files).toEqual(filesIn(d));
    expect(json.chains).toHaveLength(26);
  });

  it('reads VERIFIED, NOT ANCHORED with no pin, exit 0, and lists no chain', () => {
    const r = human(`verify ${copyOf('bulk-ndjson')}`);
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('VERIFIED, NOT ANCHORED  Bulk export walk')).toBe(true);
    expect(r.stdout).not.toContain('Chains listed');
  });

  it('exits 3 on a walk that stops early under the pin, naming why and each chain held in part', () => {
    const [first] = filesIn(copyOf('bulk-ndjson'));
    const r = human(`verify ${first} --trust-anchor ${PIN}`);
    expect(r.status).toBe(3);
    expect(r.stdout.startsWith('VERIFIED, NOT ANCHORED  Bulk export walk')).toBe(true);
    expect(r.stdout).toContain('Walk: does NOT end at a null nextCursor, or shows a page missing; it reads not anchored at best:');
    expect(r.stdout).toContain('The last page has a nextCursor: more entries follow it.');
    expect(r.stdout).toMatch(/Chains listed: 12 \(failed, could not verify, held in part/);
    expect(r.stdout).toContain('the walk does not end at a null nextCursor, or shows a page missing. Each is listed below with why.');
    expect(r.stdout).toMatch(/01a23f96-8044-7374-9ac5-7fa03a4ba4f1 positions 1-7, held in part, NOT ANCHORED: /);
    const json = JSON.parse(run(`verify ${first} --trust-anchor ${PIN} --json`).stdout) as { verdict: string; valid: boolean; chains: Array<{ extent: string }> };
    expect(json).toMatchObject({ verdict: 'unanchored', valid: true });
    expect(json.chains.every((c) => c.extent === 'slice')).toBe(true);
  });

  it('exits 1 on an edited entry, naming its chain and position', () => {
    const [first] = filesIn(copyOf('bulk-ndjson'));
    editLines(first!, (l) => {
      if (l['recordId'] === '01a23f96-8044-7374-9ac5-7fa03a4ba4f1' && l['chainPosition'] === 3) l['payloadHash'] = '00'.repeat(32);
    });
    const r = human(`verify ${dirname(first!)} --trust-anchor ${PIN}`);
    expect(r.status).toBe(1);
    expect(r.stdout.startsWith('FAIL  Bulk export walk')).toBe(true);
    expect(r.stdout).toContain('Broken at: CHAIN_HASH_MISMATCH, 01a23f96-8044-7374-9ac5-7fa03a4ba4f1 position 3');
  });

  it('exits 1 on a key that differs between pages: EXPORT_PAGE_CONFLICT', () => {
    const files = filesIn(copyOf('bulk-ndjson'));
    editLines(files[1]!, (l) => {
      if (l['kind'] === 'metadata') {
        const keys = l['signingPublicKeys'] as Record<string, string>;
        const kid = Object.keys(keys)[0]!;
        keys[kid] = keys[kid]!.replace(/.{8}$/, 'AAAAAAAA');
      }
    });
    const r = human(`verify ${files.join(' ')} --trust-anchor ${PIN}`);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Broken at: EXPORT_PAGE_CONFLICT, on the pages');
  });

  it('dates batched entries that carry no proof with --as-of, and without it fails them naming the flag', () => {
    const files = filesIn(copyOf('bulk-ndjson'));
    for (const f of files) editLines(f, (l) => { if (NEWEST.has(l['recordId'] as string)) delete l['batch']; });
    const undated = human(`verify ${files.join(' ')} --trust-anchor ${PIN}`);
    expect(undated.status).toBe(1);
    expect(undated.stdout).toContain('Give the time the last page was read with --as-of: an entry written within 300 seconds');
    const json = JSON.parse(run(`verify ${files.join(' ')} --trust-anchor ${PIN} --as-of 2026-12-04T17:26:00Z --json`).stdout) as { verdict: string; readTime: { exportDate: string; source: string } };
    expect(json).toMatchObject({ verdict: 'unanchored', readTime: { exportDate: '2026-12-04T17:26:00Z', source: 'option' } });
    const dated = human(`verify ${files.join(' ')} --trust-anchor ${PIN} --as-of 2026-12-04T17:26:00Z`);
    expect(dated.status).toBe(3);
    expect(dated.stdout).toContain('3 of the walk\'s 26 chains read as not anchored, 3 with no signature of their own verified (each entry waiting for its batch head, or written before the install began signing).');
    expect(dated.stdout).toContain('Read time: 2026-12-04T17:26:00Z (latest), given with --as-of, for pages that state no read time');
  });

  it('verifies a schema-chain walk under the pin, with the org its entries sign, and holds it to --expected-entry-count', () => {
    const d = copyOf('schema-json');
    const r = human(`verify ${d} --trust-anchor ${PIN}`);
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('PASS  Schema-chain export walk: 3 pages in 3 files')).toBe(true);
    expect(r.stdout).toContain('Schema chain: org 01a23f95-ffb9-7fd5-99db-01662f3642a7 (the org id the entries sign), checkpoint key aae1d7f9-6a48-87e2-9ef7-2a245584c602');
    expect(r.stdout).toContain('Server statement: chainIntegrity true, total 8 (unsigned; read beside the verdict, not as part of it)');
    expect(run(`verify ${d} --trust-anchor ${PIN} --expected-entry-count 8 --json`).exitCode).toBe(0);
    expect(run(`verify ${d} --trust-anchor ${PIN} --expected-entry-count 9 --json`).exitCode).toBe(1);
  });

  it('exits 2 EMPTY_WALK on a walk with no entries, saying nothing was verified', () => {
    const d = copyOf('schema-serverwide');
    for (const flags of ['', ' --json']) {
      const r = run(`verify ${d} --trust-anchor ${PIN}${flags}`);
      expect(r.exitCode).toBe(2);
      expect(r.stdout).toBe('');
      expect(JSON.parse(r.stderr)).toMatchObject({
        code: 'EMPTY_WALK',
        message: `NO VERDICT: the walk of the schema-chain export (GET /v1/audit-vault/schema-chain/export) in ${join(d, 'page-01.json')} holds no entries, so nothing was verified.`,
      });
    }
  });

  it('refuses, exit 2 before a verdict, the inputs a walk does not read, an --as-of that is no instant and a --checkpoints file that is no page', () => {
    const d = copyOf('bulk-ndjson');
    const anchor = join(import.meta.dirname, 'fixtures', 'anchors-4.0.0', 'anchors', 'cut.json');
    const notPage = join(mkdtempSync(join(tmpdir(), 'cli-cp-')), 'not-a-page.json');
    writeFileSync(notPage, '{"checkpointing":{}}');
    for (const [args, code, message] of [
      ['--expected-entry-count 69', 'INVALID_FIELD', /^--expected-entry-count holds one chain's length, and a walk of the bulk export holds many/],
      ['--as-of yesterday', 'INVALID_FIELD', /^--as-of must be an RFC 3339 instant/],
      [`--compliance-record ${anchor}`, 'INVALID_FIELD', /^--compliance-record applies to \/audit-export files only/],
      [`--checkpoints ${notPage}`, 'INVALID_FIELD', /^--checkpoints .* is not a page of GET \/v1\/audit-vault\/checkpoints/],
      ['--checkpoints /nonexistent/checkpoints.json', 'FILE_READ_ERROR', /^Cannot read --checkpoints/],
    ] as const) {
      const r = run(`verify ${d} ${args} --json`);
      expect(r.exitCode).toBe(2);
      expect(JSON.parse(r.stderr)).toMatchObject({ code });
      expect(JSON.parse(r.stderr).message).toMatch(message);
    }
  });

  it('holds chain ends to a page of signed checkpoints the Server served, and fails one the walk disagrees with', () => {
    const d = copyOf('bulk-ndjson');
    const listed = join(LIVE, 'checkpoints.json');
    const r = human(`verify ${d} --trust-anchor ${PIN} --checkpoints ${listed}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Chain ends: each verified through the last position the walk holds; 9 of 26 held there by a signed checkpoint, 17 by the page content (9 listed checkpoints compared)');
    expect(r.stdout).toMatch(/Query: .*established by the pages' queryHash/);
    const json = JSON.parse(run(`verify ${d} --trust-anchor ${PIN} --checkpoints ${listed} --json`).stdout) as {
      chains: Array<{ heldTo: { by: string; position: number } }>;
      query: { established: boolean };
    };
    expect(json.chains.filter((c) => c.heldTo.by === 'signed_checkpoint')).toHaveLength(9);
    expect(json.query.established).toBe(true);
    expect(human(`verify ${d} --trust-anchor ${PIN}`).stdout).toContain('0 of 26 held there by a signed checkpoint, 26 by the page content (--checkpoints holds a chain\'s end to a signed checkpoint)');

    const page = JSON.parse(readFileSync(listed, 'utf8')) as { data: Array<Record<string, unknown>> };
    page.data.find((row) => row['chain'] === 'record')!['payloadHash'] = 'ab'.repeat(32);
    const edited = join(mkdtempSync(join(tmpdir(), 'cli-cp-')), 'checkpoints-edited.json');
    writeFileSync(edited, JSON.stringify([page]));
    const failed = run(`verify ${d} --trust-anchor ${PIN} --checkpoints ${edited} --json`);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ verdict: 'failed' });
  });

  it('takes --anchor-doc on a walk, judged through --as-of, naming each document\'s chain', () => {
    const d = copyOf('bulk-ndjson');
    const anchor = join(import.meta.dirname, 'fixtures', 'anchors-4.0.0', 'anchors', 'cut.json');
    const r = human(`verify ${d} --trust-anchor ${PIN} --anchor-doc ${anchor} --as-of 2026-12-04T17:26:00Z`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Anchors: 1 document(s): agree 0, disagree 0, accounted 0, not comparable 1; none was compared with a chain, so this run holds nothing to the bucket.');
    expect(r.stdout).toContain('Judged through: iat 1796405159 (2026-12-04T17:25:59.000Z), from --as-of, less one second.');
    expect(r.stdout).toContain('[not comparable, key_unknown] 611beb82-9c8f-4d75-9288-444f15ff73a3 position 5: ');
    const json = JSON.parse(run(`verify ${d} --trust-anchor ${PIN} --anchor-doc ${anchor} --json`).stdout) as { anchors: { applicability: string; judgedThroughIat: number | null; verdicts: Array<{ chainKey: string; reason: string }> } };
    expect(json.anchors.judgedThroughIat).toBeNull();
    expect(json.anchors.verdicts[0]).toMatchObject({ chainKey: '611beb82-9c8f-4d75-9288-444f15ff73a3', reason: 'key_unknown' });
    expect(human(`verify ${d} --trust-anchor ${PIN}`).stdout).toContain('Anchors: none given (--anchor-doc reads documents from the anchor bucket).');
  });

  it('refuses what is not one walk: pages of both exports, a target that is no page, a directory among files, other JSON beside pages', () => {
    const bulk = filesIn(copyOf('bulk-ndjson'));
    const schema = filesIn(copyOf('schema-json'));
    const keys = join(LIVE, 'verification-keys.json');
    const REC = join(import.meta.dirname, 'fixtures', 'anchors-4.0.0', 'anchors', 'export.json');
    const cases: Array<[string, string, RegExp]> = [
      [`${bulk[0]} ${schema[0]}`, 'INVALID_EXPORT', /^The files hold pages of both/],
      [`${schema[0]} ${keys}`, 'INVALID_EXPORT', /verification-keys\.json: not a page of GET \/v1\/audit-vault\/export/],
      [`${schema[0]} ${dirname(bulk[0]!)}`, 'INVALID_EXPORT', /: a directory: a directory of one walk's pages is given on its own/],
      [`${schema[0]} -`, 'INVALID_EXPORT', /\n {2}-: stdin, which reads one audit export/],
      [`${REC} ${REC}`, 'INVALID_EXPORT', /^Each of these targets is verified on its own: run agledger verify once for each record export or walk\. .*\n {2}.*export\.json: a record export \(GET \/v1\/records\/\{id\}\/audit-export\), verified on its own\n {2}.*export\.json: a record export/],
    ];
    for (const [targets, code, message] of cases) {
      const r = run(`verify ${targets} --json`);
      expect(r.exitCode).toBe(2);
      const error = JSON.parse(r.stderr) as { code: string; message: string };
      expect(error.code).toBe(code);
      expect(error.message).toMatch(message);
    }
    const mixed = copyOf('schema-json');
    cpSync(keys, join(mixed, 'keys.json'));
    const r = run(`verify ${mixed} --json`);
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(r.stderr).message).toMatch(/holds export page files and 1 \.json or \.ndjson file\(s\) that are not pages/);
    const empty = mkdtempSync(join(tmpdir(), 'cli-walk-empty-'));
    expect(JSON.parse(run(`verify ${empty} --json`).stderr)).toMatchObject({ code: 'INVALID_EXPORT', message: `${empty} is a directory that holds no page of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export.` });
  });

  it('--quiet writes nothing and keeps the exit code', () => {
    const [first] = filesIn(copyOf('bulk-ndjson'));
    const r = run(`verify ${first} --trust-anchor ${PIN} --quiet`);
    expect(r).toEqual({ stdout: '', stderr: '', exitCode: 3 });
    expect(run(`verify ${copyOf('schema-serverwide')} --quiet`)).toEqual({ stdout: '', stderr: '', exitCode: 2 });
  });

  describe('on a host whose runtime cannot compute Ed25519', () => {
    const PAGE = join(import.meta.dirname, 'fixtures', 'ed25519-bulk', 'page-01.json');
    const ED_PIN = (JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'ed25519-bulk', 'pin.json'), 'utf8')) as { ed25519: string }).ed25519;
    const FIPS = { NODE_OPTIONS: `--import ${join(import.meta.dirname, 'fixtures', 'fips-sim.mjs')}` };

    it('reads COULD NOT VERIFY, exit 4, under the pin and with none, and never FAIL', () => {
      for (const flags of ['', ` --trust-anchor ${ED_PIN}`]) {
        const r = human(`verify ${PAGE}${flags}`, FIPS);
        expect(r.status).toBe(4);
        expect(r.stdout.startsWith('COULD NOT VERIFY  Bulk export walk')).toBe(true);
        expect(r.stdout).toContain('signature checks under Ed25519 could not be computed on this host.');
        expect(r.stdout).toContain('Broken at: CHAIN_UNSUPPORTED_ALGORITHM');
        expect(r.stdout).not.toMatch(/FAIL/);
        const json = JSON.parse(run(`verify ${PAGE}${flags} --json`, FIPS).stdout) as { verdict: string; uncomputable: { algorithms: unknown[] } };
        expect(json).toMatchObject({ verdict: 'unverifiable', uncomputable: { algorithms: [{ algorithm: 'Ed25519', cause: 'host' }] } });
      }
    });

    it('reads PASS, exit 0, on a host that computes Ed25519, and FAIL, exit 1, on a broken link either way', () => {
      expect(run(`verify ${PAGE} --trust-anchor ${ED_PIN} --json`).exitCode).toBe(0);
      const page = JSON.parse(readFileSync(PAGE, 'utf8')) as { data: Array<{ previousHash: string | null }> };
      page.data[2]!.previousHash = '00'.repeat(32);
      const broken = tmpJson(page);
      expect(run(`verify ${broken} --trust-anchor ${ED_PIN} --json`, FIPS).exitCode).toBe(1);
      expect(run(`verify ${broken} --trust-anchor ${ED_PIN} --json`).exitCode).toBe(1);
    });
  });

  it('reaches no verdict on a Node.js older than the floor', () => {
    const OLDER = { NODE_OPTIONS: `--import=${resolve(import.meta.dirname, 'helpers/node-24-5.mjs')}` };
    const r = run(`verify ${copyOf('bulk-ndjson')} --trust-anchor ${PIN} --json`, OLDER);
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(r.stderr).code).toBe('RUNTIME_BELOW_FLOOR');
  });
});

/**
 * The anchor bucket, acknowledgements of lost history and compliance record
 * bodies on a record's audit export. `fixtures/anchors-4.0.0/README.md` says
 * what each file is.
 */
describe('verify command: --anchor-doc and --compliance-record on an audit export', () => {
  const FX = join(import.meta.dirname, 'fixtures', 'anchors-4.0.0');
  const PIN = (JSON.parse(readFileSync(join(FX, 'pins.json'), 'utf8')) as { mlDsa87: string }).mlDsa87;
  const EXPORT = join(FX, 'anchors', 'export.json');
  const ATTESTED = join(FX, 'attestation', 'export.json');
  const human = (args: string): { stdout: string; status: number } => {
    try {
      return { stdout: execSync(`script -qec ${JSON.stringify(`node ${BIN} ${args}`)} /dev/null`, { encoding: 'utf-8', env: { ...process.env, HOME: isolatedHome(), NO_COLOR: '1' } }), status: 0 };
    } catch (err) {
      return { stdout: String((err as { stdout?: string }).stdout), status: (err as { status?: number }).status ?? -1 };
    }
  };

  it('agrees with the bucket, reading the bucket key from the path, exit 0, and says what it compared', () => {
    const r = human(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc ${join(FX, 'anchors', 'bucket')}`);
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('PASS  Record:')).toBe(true);
    expect(r.stdout).toContain('Coverage: lastEntryPosition, coveredThroughPosition, coverage, uncoveredFromPosition, uncoveredEntries held to the entries and the checkpoint.');
    expect(r.stdout).toMatch(/Anchors: 1 document\(s\): agree 1, disagree 0, accounted 0, not comparable 0; judged through iat /);
    const json = JSON.parse(run(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc=${join(FX, 'anchors', 'bucket')} --json`).stdout) as {
      optionalChecks: { anchors: string };
      anchors: { verdicts: Array<{ kind: string; objectKey: string }> };
    };
    expect(json.optionalChecks.anchors).toBe('applied');
    expect(json.anchors.verdicts[0]).toMatchObject({ kind: 'agree', objectKey: expect.stringMatching(/^vault-anchors\/default\/[0-9a-f-]+\/2\.json$/) });
    expect(human(`verify ${EXPORT} --trust-anchor ${PIN}`).stdout).toContain('Anchors: none given (--anchor-doc reads documents from the anchor bucket).');
  });

  it('fails ANCHOR_CHAIN_CUT, exit 1, on an anchor above the last entry, and lists one signed after the read, exit 0', () => {
    const cut = human(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc ${join(FX, 'anchors', 'cut.json')}`);
    expect(cut.status).toBe(1);
    expect(cut.stdout.startsWith('FAIL  Record:')).toBe(true);
    expect(cut.stdout).toContain('Broken at position 5: ANCHOR_CHAIN_CUT');
    const lateDoc = join(FX, 'anchors', 'late.json');
    // On the file's own unsigned read time an anchor above the last entry is set aside, and the verdict reads not anchored.
    const unstated = human(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc ${lateDoc}`);
    expect(unstated.status).toBe(3);
    expect(unstated.stdout).toContain('Not anchored because: 1 reason');
    expect(unstated.stdout).toContain('[read_time_not_given]');
    expect(unstated.stdout).toContain('Give the time the artifact was read with --as-of to judge it.');
    // On a read time the caller gives, it is set aside as signed after the read.
    const readAt = (JSON.parse(readFileSync(EXPORT, 'utf8')) as { exportMetadata: { exportDate: string } }).exportMetadata.exportDate;
    const late = human(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc ${lateDoc} --as-of ${readAt}`);
    expect(late.status).toBe(0);
    expect(late.stdout).toContain('[not comparable, signed_after_read] position 9');
    expect(late.stdout).not.toContain('Not anchored because');
    // A read time earlier than a signed time the export holds is refused, naming the entry.
    const early = run(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc ${lateDoc} --as-of 2000-01-01T00:00:00Z --json`);
    expect(early.exitCode).toBe(2);
    expect(JSON.parse(early.stderr).message).toMatch(/--as-of 2000-01-01T00:00:00Z is earlier than the entry at position 1/);
  });

  it('names a directory that holds no anchor document instead of reading it as none given', () => {
    const empty = mkdtempSync(join(tmpdir(), 'cli-anchor-empty-'));
    const r = run(`verify ${EXPORT} --trust-anchor ${PIN} --anchor-doc ${empty} --json`);
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(r.stderr).message).toMatch(/is a directory that holds no \.json file, so no anchor document was read/);
  });

  it('accounts for a cut a verified acknowledgement of lost history covers, exit 0', () => {
    const r = human(`verify ${join(FX, 'anchors', 'export-acknowledged.json')} --trust-anchor ${PIN} --anchor-doc ${join(FX, 'anchors', 'cut.json')}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Lost history: 1/1 acknowledgement(s) verified from their own envelopes');
    expect(r.stdout).toContain('[accounted, ANCHOR_CHAIN_CUT] position 5');
  });

  it('holds a compliance record\'s body to the contentHash its entry signs', () => {
    const record = (name: string) => join(FX, 'attestation', name);
    const matched = human(`verify ${ATTESTED} --trust-anchor ${PIN} --compliance-record ${record('compliance-record.json')}`);
    expect(matched.status).toBe(0);
    expect(matched.stdout).toContain('Attestations: 1 content-bound entry, 1 body held to its signed contentHash.');
    expect(matched.stdout).toContain("The Server's own answer, unsigned and outside this verdict: contentBinding verified.");
    expect(human(`verify ${ATTESTED} --trust-anchor ${PIN}`).stdout).toContain('0 body held to its signed contentHash (--compliance-record supplies a body)');
    const edited = run(`verify ${ATTESTED} --trust-anchor ${PIN} --compliance-record ${record('compliance-record-edited.json')} --json`);
    expect(edited.exitCode).toBe(1);
    expect(JSON.parse(edited.stdout)).toMatchObject({ verdict: 'failed', brokenAt: { code: 'CONTENT_HASH_MISMATCH', position: 3 } });
    const unsigned = run(`verify ${ATTESTED} --trust-anchor ${PIN} --compliance-record ${record('compliance-record.json')} --compliance-record ${record('compliance-record-unsigned.json')} --json`);
    expect(unsigned.exitCode).toBe(1);
    expect(JSON.parse(unsigned.stdout).brokenAt.code).toBe('CONTENT_ROW_UNSIGNED');
  });

  it('exits 2 on an anchor path that cannot be read, a file that is not JSON, a compliance record that is not one, and --as-of', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-anchor-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    const notRecord = join(dir, 'not-record.json');
    writeFileSync(notRecord, JSON.stringify({ id: 'x' }));
    for (const [args, code, message] of [
      [`--anchor-doc ${join(dir, 'nope')}`, 'FILE_READ_ERROR', /^Cannot read --anchor-doc /],
      [`--anchor-doc ${bad}`, 'INVALID_JSON_INPUT', /^Cannot read --anchor-doc /],
      [`--compliance-record ${bad}`, 'INVALID_JSON_INPUT', /^Cannot read --compliance-record /],
      [`--compliance-record ${join(dir, 'nope.json')}`, 'FILE_READ_ERROR', /^Cannot read --compliance-record /],
      [`--compliance-record ${notRecord}`, 'INVALID_FIELD', /^--compliance-record .*is not a compliance record/],
      ['--as-of yesterday', 'INVALID_FIELD', /^--as-of must be an RFC 3339 instant/],
      [`--acknowledgements ${join(dir, 'nope')}`, 'FILE_READ_ERROR', /^Cannot read --acknowledgements /],
      [`--acknowledgements ${bad}`, 'INVALID_JSON_INPUT', /^Cannot read --acknowledgements /],
      [`--checkpoints ${join(import.meta.dirname, 'fixtures', 'live-4.0.0', 'checkpoints.json')}`, 'INVALID_FIELD', /^--checkpoints applies to export walks/],
    ] as const) {
      const r = run(`verify ${EXPORT} ${args} --json`);
      expect(r.exitCode).toBe(2);
      expect(r.stdout).toBe('');
      const error = JSON.parse(r.stderr) as { code: string; message: string };
      expect(error.code).toBe(code);
      expect(error.message).toMatch(message);
    }
  });
});

describe('verify command: a pin held since before the Server moved to ML-DSA', () => {
  // See fixtures/stale-pin/README.md: entries under an Ed25519 key that handed
  // over to an ML-DSA key, which retired it with a history seal.
  const EXPORT = join(import.meta.dirname, 'fixtures', 'stale-pin', 'export.json');
  const OLD_PIN = 'sha256:394997957ddc73c9033bfce621529ae39497ee1759abc7a9ecf72557d9ed8226';
  const NEW_PIN = 'sha256:4b108c8c25b73d7dcb0c1ac03210f74c61add45be1398ee6323dec1f5b025727';
  const human = (args: string): { stdout: string; status: number } => {
    try {
      return { stdout: execSync(`script -qec ${JSON.stringify(`node ${BIN} ${args}`)} /dev/null`, { encoding: 'utf-8', env: { ...process.env, HOME: tmpdir(), NO_COLOR: '1' } }), status: 0 };
    } catch (err) {
      return { stdout: String((err as { stdout?: string }).stdout), status: (err as { status?: number }).status ?? -1 };
    }
  };

  it('reads NOT ANCHORED, exit 3, with the sentence and its findings listed as following from the old pin', () => {
    const r = human(`verify ${EXPORT} --trust-anchor ${OLD_PIN}`);
    expect(r.status).toBe(3);
    expect(r.stdout.startsWith('NOT ANCHORED  Record:')).toBe(true);
    expect(r.stdout).not.toContain('FAIL');
    expect(r.stdout).not.toContain('reaches none of the signing keys');
    expect(r.stdout).toContain(pinPredatesDetail([NEW_PIN]));
    expect(r.stdout).toContain(`Handed to: ${NEW_PIN}`);
    expect(r.stdout).toContain('Key finding: KEY_CLOSURE_INVALID (394997957ddc73c9): the closure is signed by a key that is not anchored (follows from the old pin, as above; not evidence of tampering)');
    expect(r.stdout).toContain('Broken at position 0: KEY_CLOSURE_INVALID (follows from the old pin');
    expect(r.stdout).toContain('confirm it is the Server\'s pin with its operator before pinning it');
  });

  it('--json carries verdict unanchored and keyTrust.successorPins, exit 3', () => {
    const r = run(`verify ${EXPORT} --trust-anchor ${OLD_PIN} --json`);
    expect(r.exitCode).toBe(3);
    const json = JSON.parse(r.stdout) as { verdict: string; valid: boolean; keyTrust: { successorPins: string[] } };
    expect(json).toMatchObject({ verdict: 'unanchored', valid: false, keyTrust: { successorPins: [NEW_PIN] } });
  });

  it('with the current pin beside it the export is trusted, exit 0', () => {
    const r = human(`verify ${EXPORT} --trust-anchor ${OLD_PIN} --trust-anchor ${NEW_PIN}`);
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('PASS  Record:')).toBe(true);
  });

  it('an altered entry under the old pin still fails, exit 1', () => {
    const exp = JSON.parse(readFileSync(EXPORT, 'utf8')) as { entries: Array<{ integrity: { payloadHash: string } }> };
    exp.entries[1]!.integrity.payloadHash = 'cc'.repeat(32);
    const file = tmpJson(exp);
    const r = human(`verify ${file} --trust-anchor ${OLD_PIN}`);
    expect(r.status).toBe(1);
    expect(r.stdout.startsWith('FAIL  Record:')).toBe(true);
    expect(r.stdout).not.toContain('follows from the old pin');
    expect(JSON.parse(run(`verify ${file} --trust-anchor ${OLD_PIN} --json`).stdout).verdict).toBe('failed');
  });

  it('keeps its exit code when the reader has closed stdout or stderr before anything is written', async () => {
    // The read end closes before the CLI has started, so its first write there meets EPIPE.
    const closed = async (stream: 'stdout' | 'stderr', args: string[]): Promise<{ status: number | null; other: string }> => {
      const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, HOME: tmpdir() }, stdio: ['ignore', 'pipe', 'pipe'] });
      child[stream].destroy();
      let other = '';
      child[stream === 'stdout' ? 'stderr' : 'stdout'].on('data', (chunk: Buffer) => { other += chunk.toString(); });
      const status = await new Promise<number | null>((done) => child.on('close', (code) => done(code)));
      return { status, other };
    };
    expect(await closed('stdout', ['verify', EXPORT, '--trust-anchor', OLD_PIN, '--json'])).toEqual({ status: 3, other: '' });
    // A refusal is written to stderr; with that closed it still exits 2, not 1 on an unhandled EPIPE.
    expect(await closed('stderr', ['verify', join(tmpdir(), 'no-such-export.json')])).toEqual({ status: 2, other: '' });
  });

});

describe('verify command: a host whose runtime cannot compute Ed25519', () => {
  // The corpus export of an Ed25519 history handed over to ES256 and ML-DSA keys,
  // run under a preload that refuses Ed25519 as an active FIPS provider does.
  const EXPORT = join(import.meta.dirname, '..', 'testdata', 'conformance', 'export', 'history-sealed-valid.json');
  const FIPS = { NODE_OPTIONS: `--import ${join(import.meta.dirname, 'fixtures', 'fips-sim.mjs')}` };
  const human = (args: string): { stdout: string; status: number } => {
    try {
      return { stdout: execSync(`script -qec ${JSON.stringify(`node ${BIN} ${args}`)} /dev/null`, { encoding: 'utf-8', env: { ...process.env, ...FIPS, HOME: tmpdir(), NO_COLOR: '1' } }), status: 0 };
    } catch (err) {
      return { stdout: String((err as { stdout?: string }).stdout), status: (err as { status?: number }).status ?? -1 };
    }
  };

  it('reads COULD NOT VERIFY, exit 4, unpinned, saying no signature was verified under an established key and naming the two ways out', () => {
    const r = human(`verify ${EXPORT}`);
    expect(r.status).toBe(4);
    expect(r.stdout.startsWith('COULD NOT VERIFY  Record:')).toBe(true);
    expect(r.stdout).not.toContain('FAIL');
    expect(r.stdout).toContain('signature checks under Ed25519 could not be computed on this host.');
    expect(r.stdout).toContain('No trust anchor this host can use was given');
    expect(r.stdout).toContain('No signature here was verified under an established key: the record is neither verified nor refuted, and this is not a pass.');
    expect(r.stdout).toContain("pin the Server's current key of an algorithm this host computes (confirm it with the Server's operator), or re-run the verification on a host whose runtime computes Ed25519");
    expect(r.stdout).not.toMatch(/Nothing was found wrong|with them verified, nothing fails|not evidence of tampering/);
    expect(r.stdout).toContain('Broken at position 1: CHAIN_UNSUPPORTED_ALGORITHM');
  });

  it('--json carries verdict unverifiable, valid false and uncomputable, exit 4', () => {
    const r = run(`verify ${EXPORT} --json`, FIPS);
    expect(r.exitCode).toBe(4);
    const json = JSON.parse(r.stdout) as { verdict: string; valid: boolean; uncomputable: { count: number; algorithms: unknown[] } };
    expect(json).toMatchObject({ verdict: 'unverifiable', valid: false, uncomputable: { algorithms: [{ algorithm: 'Ed25519', cause: 'host' }] } });
    expect(json.uncomputable.count).toBeGreaterThan(0);
  });

  it('with entries checked under a key of a type this verifier cannot compute, reads FAIL, exit 1', () => {
    const exp = JSON.parse(readFileSync(EXPORT, 'utf8')) as { exportMetadata: { signingPublicKeys: Record<string, string> }; entries: Array<{ integrity: { signingKeyId: string | null } }> };
    const first = exp.entries[0]!.integrity.signingKeyId;
    const other = exp.entries.find((e) => e.integrity.signingKeyId !== null && e.integrity.signingKeyId !== first)!.integrity.signingKeyId!;
    exp.exportMetadata.signingPublicKeys[other] = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const file = tmpJson(exp);
    const r = human(`verify ${file}`);
    expect(r.status).toBe(1);
    expect(r.stdout.startsWith('FAIL  Record:')).toBe(true);
    expect(r.stdout).not.toContain('Nothing was found wrong');
    const json = JSON.parse(run(`verify ${file} --json`, FIPS).stdout) as { verdict: string; uncomputable: { algorithms: unknown[] } };
    expect(json.verdict).toBe('failed');
    expect(json.uncomputable.algorithms).toEqual(expect.arrayContaining([{ algorithm: 'Ed25519', cause: 'host' }, { algorithm: null, cause: 'build' }]));
  });

  // A Server that moved from Ed25519 to ES384: its Ed25519 history, with the
  // closure the ES384 key signed for the Ed25519 key. pins.json names its keys.
  const SUCCESSOR = join(import.meta.dirname, 'fixtures', 'es384-successor', 'ed25519-history.json');
  const PINS = (JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'es384-successor', 'pins.json'), 'utf8')) as Record<string, { ed25519: string; es384: string }>)['ed25519-history.json']!;

  it('a Server that moved to ES384 reads COULD NOT VERIFY, exit 4, under each pin and with none', () => {
    for (const anchors of [[], [PINS.ed25519, PINS.es384], [PINS.ed25519], [PINS.es384]]) {
      expect(run(`verify ${SUCCESSOR} ${anchors.map((a) => `--trust-anchor ${a}`).join(' ')} --json`, FIPS).exitCode).toBe(4);
    }
    // Under the ES384 pin a key is trusted only through signatures this host
    // computed: the ES384 key's own half of the succession reaches the
    // Ed25519 key, and only data signatures are assumed.
    const es384 = human(`verify ${SUCCESSOR} --trust-anchor ${PINS.es384}`);
    expect(es384.status).toBe(4);
    expect(es384.stdout).toContain('only signatures over data were left unchecked');
    const both = JSON.parse(run(`verify ${SUCCESSOR} --trust-anchor ${PINS.ed25519} --trust-anchor ${PINS.es384} --json`, FIPS).stdout) as { uncomputable: { assumed: string } };
    expect(both.uncomputable.assumed).toBe('data');
    const r = human(`verify ${SUCCESSOR} --trust-anchor ${PINS.ed25519}`);
    expect(r.status).toBe(4);
    expect(r.stdout.startsWith('COULD NOT VERIFY  Record:')).toBe(true);
    expect(r.stdout).toContain('The trust anchor given is an Ed25519 key, which this host cannot use');
    expect(r.stdout).toContain('The other findings listed (KEY_CLOSURE_INVALID) rest on key statements this host could not check');
    expect(r.stdout).toContain("pin the Server's current key of an algorithm this host computes (confirm it with the Server's operator), or re-run the verification on a host whose runtime computes Ed25519");
    expect(r.stdout).toMatch(/Key finding: KEY_CLOSURE_INVALID \([0-9a-f]+\): .* \(rests on key statements this host could not check, as above\)/);
    expect(r.stdout).not.toMatch(/FAIL|Nothing was found wrong|with them verified, nothing fails|not evidence of tampering/);
    const json = JSON.parse(run(`verify ${SUCCESSOR} --trust-anchor ${PINS.ed25519} --json`, FIPS).stdout) as { uncomputable: unknown };
    expect(json.uncomputable).toMatchObject({ assumed: 'data-and-key-statements', anchorAlgorithms: ['Ed25519'] });
  });

  it('a history with two Ed25519 keys before ES384 reads FAIL, exit 1, under the ES384 pin, naming the first key', () => {
    const dir = join(import.meta.dirname, 'fixtures', 'es384-two-ed25519-keys');
    const two = JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')) as { es384: string; ed1: string };
    const r = human(`verify ${join(dir, 'export.json')} --trust-anchor ${two.es384}`);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Broken at position 0: KEY_STATEMENT_INVALID');
    expect(r.stdout).toContain(`its admission is a succession signed by ${two.ed1}`);
  });

  // A record a Server signed under ES384, and what database access alone
  // makes of it: entries re-signed under an attacker's ES384 key, most with a
  // forged succession whose Ed25519 endorsement is 64 random bytes.
  const FORGED = join(import.meta.dirname, 'fixtures', 'es384-forgeries');
  const FORGED_PINS = JSON.parse(readFileSync(join(FORGED, 'pins.json'), 'utf8')) as { es384: string; ed25519: string; rows: Record<string, string> };

  it('the genuine ES384 record reads PASS, exit 0, under the ES384 pin', () => {
    expect(run(`verify ${join(FORGED, 'genuine.json')} --trust-anchor ${FORGED_PINS.es384} --json`, FIPS).exitCode).toBe(0);
  });

  for (const [file, label] of Object.entries(FORGED_PINS.rows)) {
    it(`${label}: FAIL, exit 1, under the ES384 pin and both pins`, () => {
      for (const anchors of [[FORGED_PINS.es384], [FORGED_PINS.ed25519, FORGED_PINS.es384]]) {
        const flags = anchors.map((a) => `--trust-anchor ${a}`).join(' ');
        const r = run(`verify ${join(FORGED, file)} ${flags} --json`, FIPS);
        expect(r.exitCode).toBe(1);
        const json = JSON.parse(r.stdout) as { verdict: string; brokenAt: { code: string } };
        expect(json.verdict).toBe('failed');
        expect(json.brokenAt.code).not.toBe('CHAIN_UNSUPPORTED_ALGORITHM');
      }
      expect(run(`verify ${join(FORGED, file)} --trust-anchor ${FORGED_PINS.es384} --json`).exitCode).toBe(1);
    });
  }

  /** The Ed25519 history with its last entry's signature replaced and its hash recomputed. */
  const lastSignedWith = (signature: Uint8Array): string => {
    const exp = JSON.parse(readFileSync(SUCCESSOR, 'utf8')) as { entries: Array<{ integrity: { coseSign1: string; payloadHash: string } }> };
    const e = exp.entries.at(-1)!;
    // The envelope ends in the 64-byte signature, a CBOR byte string headed 0x58 0x40.
    const raw = Buffer.from(e.integrity.coseSign1, 'base64');
    expect([...raw.subarray(-66, -64)]).toEqual([0x58, 0x40]);
    const head = signature.length < 24 ? [0x40 + signature.length] : [0x58, signature.length];
    const envelope = Buffer.concat([raw.subarray(0, -66), Buffer.from(head), signature]);
    e.integrity.coseSign1 = envelope.toString('base64');
    e.integrity.payloadHash = createHash('sha256').update(envelope).digest('hex');
    return tmpJson(exp);
  };

  it('an all-zero signature reads FAIL, exit 1, with a named failure', () => {
    const r = human(`verify ${lastSignedWith(new Uint8Array(64))}`);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/Broken at position \d+: CHAIN_SIGNATURE_INVALID/);
  });

  it('a signature of the wrong length reads FAIL, exit 1, CHAIN_SIGNATURE_INVALID', () => {
    for (const length of [0, 63, 65]) {
      const r = run(`verify ${lastSignedWith(new Uint8Array(length).fill(7))} --json`, FIPS);
      expect(r.exitCode).toBe(1);
      expect((JSON.parse(r.stdout) as { brokenAt: { code: string } }).brokenAt.code).toBe('CHAIN_SIGNATURE_INVALID');
    }
  });

  it('an altered entry under the ES384 pin reads FAIL, exit 1, Broken at that entry, with the uncomputed checks summed up', () => {
    const exp = JSON.parse(readFileSync(SUCCESSOR, 'utf8')) as { entries: Array<{ chainPosition: number; integrity: { payloadHash: string } }> };
    exp.entries[2]!.integrity.payloadHash = 'cc'.repeat(32);
    const file = tmpJson(exp);
    const r = human(`verify ${file} --trust-anchor ${PINS.es384}`);
    expect(r.status).toBe(1);
    expect(r.stdout.startsWith('FAIL  Record:')).toBe(true);
    expect(r.stdout).toContain(`Broken at position ${exp.entries[2]!.chainPosition}: CHAIN_HASH_MISMATCH`);
    expect(r.stdout).toMatch(/Beside that, \d+ signature checks under Ed25519 could not be computed on this host/);
    expect(r.stdout).not.toContain('Nothing was found wrong');
    const json = JSON.parse(run(`verify ${file} --trust-anchor ${PINS.es384} --json`, FIPS).stdout) as { verdict: string; brokenAt: { code: string } };
    expect(json).toMatchObject({ verdict: 'failed', brokenAt: { code: 'CHAIN_HASH_MISMATCH' } });
  });

  it('with an entry altered beside them, reads FAIL, exit 1', () => {
    const exp = JSON.parse(readFileSync(EXPORT, 'utf8')) as { entries: Array<{ integrity: { payloadHash: string } }> };
    exp.entries[3]!.integrity.payloadHash = 'cc'.repeat(32);
    const file = tmpJson(exp);
    const r = human(`verify ${file}`);
    expect(r.status).toBe(1);
    expect(r.stdout.startsWith('FAIL  Record:')).toBe(true);
    expect(JSON.parse(run(`verify ${file} --json`, FIPS).stdout).verdict).toBe('failed');
  });
});

describe('verify command: an altered export whose key is swapped for one this verifier cannot compute', () => {
  // On a host that computes every algorithm the verifier supports, no export
  // reads COULD NOT VERIFY: a key type the verifier cannot compute is asserted
  // by the export alone.
  const VALID = join(import.meta.dirname, '..', 'testdata', 'conformance', 'export', 'valid.json');
  for (const type of ['x25519', 'rsa'] as const) {
    it(`reads FAIL, exit 1, with a ${type} key and no --trust-anchor`, () => {
      const exp = JSON.parse(readFileSync(VALID, 'utf8')) as {
        exportMetadata: Record<string, unknown>;
        entries: Array<{ integrity: { coseSign1: string; payloadHash: string } }>;
      };
      const last = exp.entries.at(-1)!;
      const raw = Buffer.from(last.integrity.coseSign1, 'base64');
      raw[raw.length - 1] = raw.at(-1)! ^ 0x01;
      last.integrity.coseSign1 = raw.toString('base64');
      last.integrity.payloadHash = createHash('sha256').update(raw).digest('hex');
      delete exp.exportMetadata.checkpointEvidence;
      expect(run(`verify ${tmpJson(exp)}`).exitCode).toBe(1);
      const spki = (type === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('x25519'))
        .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const keys = exp.exportMetadata.signingPublicKeys as Record<string, string>;
      for (const kid of Object.keys(keys)) keys[kid] = spki;
      if (typeof exp.exportMetadata.signingPublicKey === 'string') exp.exportMetadata.signingPublicKey = spki;
      const r = run(`verify ${tmpJson(exp)} --json`);
      expect(r.exitCode).toBe(1);
      const json = JSON.parse(r.stdout) as { verdict: string; entries: Array<{ valid: boolean; code?: string }>; uncomputable: { algorithms: unknown[] } };
      expect(json.entries.filter((e) => !e.valid).every((e) => e.code === 'CHAIN_UNSUPPORTED_ALGORITHM')).toBe(true);
      expect(json.uncomputable.algorithms).toEqual([{ algorithm: null, cause: 'build' }]);
      expect(json.verdict).toBe('failed');
    });
  }
});

describe('verify command: a Server that moved from Ed25519 to ES384, on a host that computes both', () => {
  const DIR = join(import.meta.dirname, 'fixtures', 'es384-successor');
  const PINS = JSON.parse(readFileSync(join(DIR, 'pins.json'), 'utf8')) as Record<string, { ed25519: string; es384: string }>;
  it('reads PASS, exit 0, under each pin', () => {
    for (const [name, pins] of Object.entries(PINS)) {
      for (const anchors of [[pins.ed25519], [pins.es384], [pins.ed25519, pins.es384]]) {
        const r = run(`verify ${join(DIR, name)} ${anchors.map((a) => `--trust-anchor ${a}`).join(' ')} --json`);
        expect(r.exitCode).toBe(0);
        expect((JSON.parse(r.stdout) as { verdict: string }).verdict).toBe('trusted');
      }
    }
  });
});

describe('verify command: a Node.js older than the floor', () => {
  const VECTORS = resolve(import.meta.dirname, 'fixtures/server-3.0.0/export');
  const OLDER = { NODE_OPTIONS: `--import=${resolve(import.meta.dirname, 'helpers/node-24-5.mjs')}` };

  it('declares the floor in package.json', () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf-8'));
    expect(pkg.engines.node).toBe('>=24.6.0');
  });

  it('reaches no verdict, on a genuine and an altered export alike, and says why first', () => {
    for (const file of ['valid.json', 'hash-mismatch.json']) {
      for (const flags of ['', ' --json']) {
        const result = run(`verify ${VECTORS}/${file}${flags}`, OLDER);
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe('');
        const error = JSON.parse(result.stderr);
        expect(error.code).toBe('RUNTIME_BELOW_FLOOR');
        expect(error.message).toMatch(/^NO VERDICT: This Node\.js runtime \(v24\.5\.0\) does not compute ML-DSA/);
        expect(error.message).toContain('Node.js 24.6.0 or later');
        expect(error.message).toContain('Nothing was checked.');
      }
    }
  });

  it('leaves every other command working there', () => {
    expect(run('--version', OLDER).exitCode).toBe(0);
    expect(run('verify --help', OLDER).exitCode).toBe(0);
  });
});
