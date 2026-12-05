import { ApiClient } from '../api-client.js';
import { BaseCommand, ExitCode } from '../base.js';

/**
 * Cold-start discovery for agents and humans. Mirrors the MCP server's
 * `agledger_discover` tool: same shape, same quickstart.
 *
 * Returns health, identity, scopes, a 4-step quickstart workflow, and a pointer
 * to live API discovery (OpenAPI). Failures on either call don't
 * abort; partial results are returned so agents can reason about what's reachable.
 */
export default class Discover extends BaseCommand {
  static override description =
    'Check API health and current identity, and return the quickstart workflow. Call this first.';

  static override flags = { ...BaseCommand.baseFlags };

  async run(): Promise<void> {
    const { flags } = await this.parse(Discover);
    // "Call this first" has to be true without a key: /health answers
    // unauthenticated, and /v1/auth/me simply reports no identity.
    const client = this.createApiClient(flags, { allowAnonymous: true });

    // /health goes without a credential, so a token source or IdP that is down
    // does not also hide whether the Server is up.
    const anonymous = new ApiClient(client.baseUrl, null, this.config.version);
    const [health, identity] = await Promise.allSettled([
      anonymous.request('GET', '/health'),
      client.request('GET', '/v1/auth/me'),
    ]);

    const result: Record<string, unknown> = {};

    result.health = health.status === 'fulfilled'
      ? health.value.body
      : { error: health.reason instanceof Error ? health.reason.message : String(health.reason) };

    result.identity = identity.status === 'fulfilled'
      ? identity.value.body
      : { error: identity.reason instanceof Error ? identity.reason.message : String(identity.reason) };

    result.quickstart = {
      description: 'To notarize your work, follow these steps in order:',
      steps: [
        { step: 1, action: 'List available Record types', command: 'agledger api GET /v1/schemas' },
        { step: 2, action: 'Get schema for your Record type', command: 'agledger api GET /v1/schemas/{type}' },
        { step: 3, action: 'Create a record', command: 'agledger api POST /v1/records --data \'{...}\'' },
        { step: 4, action: 'Submit a completion when done (only for a type with a completion phase; a notarize-only type terminalizes at RECORDED on create)', command: 'agledger api POST /v1/records/{id}/completions --data \'{...}\'' },
      ],
    };

    result.docs = {
      description: 'Most API responses carry `nextSteps` for self-guided workflow discovery; follow them when present (listing pages, `GET /v1/schemas` and `GET /v1/admin/orgs` carry none).',
      openapi: '`agledger api GET /openapi.json` returns the full route catalog.',
      narrative: '`agledger docs` (or `agledger docs --full`) returns the llms.txt prose narrative.',
    };

    this.output(result);

    // The report is printed either way. A Server that does not answer /health
    // is a failed check, so the exit code says so (9 when no connection is made, including a connect that never completes; 10 when a connection
    // is accepted and no answer comes).
    if (health.status === 'rejected') {
      const timedOut = health.reason instanceof DOMException && health.reason.name === 'AbortError';
      this.exit(timedOut ? ExitCode.TIMEOUT : ExitCode.NETWORK_ERROR);
    } else if (!health.value.ok) {
      this.exit(this.statusToExitCode(health.value.status));
    }
  }
}
