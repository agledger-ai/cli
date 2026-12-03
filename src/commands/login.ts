import { resolve } from 'node:path';
import { Flags } from '../cli/index.js';
import { ApiClient } from '../api-client.js';
import { BaseCommand, ErrorCode, ExitCode, argvHasFlag } from '../base.js';
import { OIDC_ENV, fetchOidcToken } from '../oidc.js';
import { getProfile, readConfig, writeConfig, type Profile } from '../util/config.js';

/**
 * Verify a credential against the API, then persist it to
 * ~/.agledger/config.json (0600, dir 0700). Supports named profiles so one
 * machine can hold credentials for several Servers.
 *
 * `--oidc` stores an OIDC token SOURCE (a command or a file path), never a
 * token, cert or key. A later command reuses the cert cached in
 * ~/.agledger/oidc-certs until its refresh point, and otherwise runs the source
 * again and exchanges the token for a fresh cert.
 */
export default class Login extends BaseCommand {
  static override description =
    'Verify an API key, or an OIDC token source with --oidc, and store it in ~/.agledger/config.json (0600)';

  static override examples = [
    'agledger login --api-url https://agledger.internal --api-key agl_agt_... --profile prod',
    "agledger login --oidc --api-url https://agledger.internal --oidc-token-cmd 'gcloud auth print-identity-token --audiences=agledger'",
    'agledger login --oidc --api-url https://agledger.internal --oidc-token-file /var/run/secrets/tokens/agledger',
    "agledger login --oidc --api-url https://agledger.internal --oidc-token-cmd '...' --agent-keys-file ~/.agledger/agent-keys.json",
  ];

  // --profile names the profile this login writes, so it need not exist yet.
  protected override readonly createsProfile = true;

  static override flags = {
    ...BaseCommand.baseFlags,
    profile: Flags.string({ description: 'Profile name', default: 'default' }),
    oidc: Flags.boolean({
      description:
        'Store an OIDC token source instead of an API key. A token command is verified by one cert exchange and a GET /v1/auth/me before it is saved. A token file is only checked to hold a JWT: the Server exchanges each token once, so exchanging it here would leave the next command a spent token until the file rotates.',
      default: false,
    }),
    'oidc-token-cmd': Flags.string({
      description: 'With --oidc: a shell command whose stdout is an OIDC JWT, run on every cert exchange.',
      env: OIDC_ENV.TOKEN_CMD,
    }),
    'oidc-token-file': Flags.string({
      description: 'With --oidc: a file holding an OIDC JWT, read on every cert exchange (a projected token in a pod).',
      env: OIDC_ENV.TOKEN_FILE,
    }),
    'oidc-agent-id': Flags.string({
      description:
        'With --oidc: an optional assertion of the agent id the token binds to. The token decides the agent, never this ' +
        'value: when it names a different agent, or the token binds none, the exchange fails 403 ' +
        'CERT_AGENT_BINDING_MISMATCH instead of issuing a cert. To bind an agent, an administrator sets oidcIss/oidcSub ' +
        'on it (PATCH /v1/agents/{id}) or maps an agent_id claim on the trusted issuer (claimMapping.agent_id).',
      env: OIDC_ENV.AGENT_ID,
    }),
    'agent-keys-file': Flags.string({
      description:
        'With --oidc: a JWK Set file every cert exchange adds its public key to, before the cert is used. Each ' +
        'command exchanges for a cert with a key pair of its own, and an agent signature can be re-verified ' +
        'offline only under that key: pass this file to `agledger verify --agent-keys` (or agledger-verify ' +
        '--agent-keys). Commands running at once can share one file. Holds public keys only. Stored in the profile.',
      env: OIDC_ENV.AGENT_KEYS_FILE,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Login);
    if (flags.oidc) {
      await this.loginOidc(flags);
      return;
    }
    const apiKey = flags['api-key'];
    if (!apiKey) {
      this.failWith(
        ErrorCode.AUTH_REQUIRED,
        'Provide --api-key or set AGLEDGER_API_KEY.',
        ExitCode.AUTH_ERROR,
        'To store an OIDC token source instead of a key, run `agledger login --oidc`.',
      );
    }
    try {
      const response = await this.callApi(flags, 'GET', '/v1/auth/me');
      if (!response.ok) {
        this.handleApiError(response);
      }

      // A new key for a stored profile keeps that profile's URL: the call above
      // already went there, so dropping it would store a key with nowhere to use it.
      const apiUrl = flags['api-url'] || getProfile(readConfig(), flags.profile)?.apiUrl;
      this.save(flags.profile, { apiKey, apiUrl });
      this.output({ authenticated: true, profile: flags.profile, account: response.body });
    } catch (err) {
      this.handleError(err);
    }
  }

  private async loginOidc(flags: {
    profile: string;
    verbose: boolean;
    'api-key'?: string;
    'api-url'?: string;
    'oidc-token-cmd'?: string;
    'oidc-token-file'?: string;
    'oidc-agent-id'?: string;
    'agent-keys-file'?: string;
  }): Promise<void> {
    if (flags['api-key']) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        '--oidc stores an OIDC token source, but an API key was also supplied.',
        ExitCode.USAGE_ERROR,
        'Drop --api-key and unset AGLEDGER_API_KEY, or run `agledger login` without --oidc to store the key.',
      );
    }
    const command = flags['oidc-token-cmd'] || undefined;
    // Stored absolute: later commands run from other directories.
    const file = flags['oidc-token-file'] ? resolve(flags['oidc-token-file']) : undefined;
    if (!command && !file) {
      this.failWith(
        ErrorCode.AUTH_REQUIRED,
        '--oidc needs a token source.',
        ExitCode.AUTH_ERROR,
        'Pass --oidc-token-cmd <command> (or set AGLEDGER_OIDC_TOKEN_CMD), or --oidc-token-file <path> (or set AGLEDGER_OIDC_TOKEN_FILE).',
      );
    }
    const apiUrl = flags['api-url'] || undefined;
    if (!apiUrl) {
      this.failWith(
        ErrorCode.CONFIG_ERROR,
        'No API URL configured. AGLedger is self-hosted, so there is no default server to call.',
        ExitCode.USAGE_ERROR,
        'Pass --api-url <url> or set AGLEDGER_API_URL.',
      );
    }
    this.requireUsableApiUrl(apiUrl, argvHasFlag('--api-url') ? '--api-url' : 'AGLEDGER_API_URL');

    // The command outranks the file, as it does at call time.
    const source = command
      ? { kind: 'command' as const, command, origin: argvHasFlag('--oidc-token-cmd') ? '--oidc-token-cmd' : OIDC_ENV.TOKEN_CMD }
      : { kind: 'file' as const, path: file ?? '', origin: argvHasFlag('--oidc-token-file') ? '--oidc-token-file' : OIDC_ENV.TOKEN_FILE };
    const agentId = flags['oidc-agent-id'] || undefined;
    // Stored absolute, as the token file is: later commands run from other directories.
    const agentKeysFile = flags['agent-keys-file'] ? resolve(flags['agent-keys-file']) : undefined;
    const stored = {
      apiUrl,
      oidc: {
        ...(source.kind === 'command' ? { tokenCommand: source.command } : { tokenFile: source.path }),
        ...(agentId ? { agentId } : {}),
        ...(agentKeysFile ? { agentKeysFile } : {}),
      },
    };

    if (source.kind === 'file') {
      // No exchange: the file returns the same token until it rotates, and the
      // Server exchanges a token id once, so a check here would spend the token
      // the next command needs. Confirm it holds a JWT and save.
      try {
        const { sub } = await fetchOidcToken(source);
        this.save(flags.profile, stored);
        this.output({
          saved: true,
          verified: false,
          profile: flags.profile,
          credential: 'oidc-cert',
          tokenSource: 'file',
          oidcSub: sub,
          ...(agentKeysFile ? { agentKeysFile } : {}),
          message:
            'The file holds a JWT; it was not exchanged, so the token stays unspent. Run `agledger auth` to exchange it and see the cert.',
        });
      } catch (err) {
        this.handleError(err);
      }
      return;
    }

    // A login verifies the token command, so it exchanges even when a cached cert would do.
    const credential = this.oidcCredential(
      flags,
      {
        source,
        ...(agentId ? { agentId } : {}),
        ...(agentKeysFile ? { agentKeysFile } : {}),
      },
      { reuseCachedCert: false },
    );
    this.verboseLog(flags, { event: 'auth', credential: 'oidc-cert', source: source.origin, apiUrl });

    try {
      const client = new ApiClient(apiUrl, credential, this.config.version);
      const response = await client.request('GET', '/v1/auth/me');
      if (!response.ok) {
        this.handleApiError(response);
      }

      this.save(flags.profile, stored);
      this.output({
        authenticated: true,
        profile: flags.profile,
        credential: 'oidc-cert',
        tokenSource: 'command',
        cert: credential.cert,
        publicKeyJwk: credential.publicKeyJwk,
        ...(agentKeysFile ? { agentKeysFile } : {}),
        account: response.body,
      });
    } catch (err) {
      this.handleError(err);
    }
  }

  private save(name: string, profile: Profile): void {
    const config = readConfig();
    config.profiles[name] = profile;
    config.activeProfile = name;
    writeConfig(config);
  }
}
