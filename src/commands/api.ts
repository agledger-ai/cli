import { accessSync, constants, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Args, Flags } from '../cli/index.js';
import { BaseCommand, ErrorCode, ExitCode } from '../base.js';
import { queryParams } from '../api-client.js';
import { parseFields, FieldParseError, type FieldInput } from '../util/field-parser.js';

/** How long `--paginate` waits on a held-back stream before giving the caller the cursor to resume from. */
const HELD_BACK = { maxWaitSeconds: 300, maxWaits: 20 };

/** The database session holding a page back, as the Server names it (`heldBy`), in one phrase; empty when it names none. */
function heldByPhrase(heldBy: unknown): string {
  if (heldBy === null || typeof heldBy !== 'object') return '';
  const h = heldBy as Record<string, unknown>;
  const parts = [
    typeof h.pid === 'number' ? `pid ${h.pid}` : null,
    typeof h.applicationName === 'string' && h.applicationName !== '' ? `application ${h.applicationName}` : null,
    typeof h.state === 'string' ? `state ${h.state}` : null,
    typeof h.backendType === 'string' ? `backend ${h.backendType}` : null,
  ].filter((x) => x !== null);
  return parts.length === 0 ? '' : ` Held by the database session: ${parts.join(', ')}.`;
}

/** Whether a string holds an ASCII control character (U+0000 to U+001F, or U+007F). */
function hasControlCharacter(text: string): boolean {
  return [...text].some((c) => {
    const code = c.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}

/** The longest Idempotency-Key the Server takes. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Universal pass-through to the AGLedger API.
 *
 * Design principle: the CLI is a thin pass-through to the API. It has no
 * per-route code, so it reaches every route the API exposes, and it does no
 * flag-to-body mapping beyond parsing the -F and -f fields.
 *
 * Params go to query string for GET/DELETE, to JSON body for POST/PUT/PATCH.
 * Body sources compose in order: --data (raw JSON) → --input @file / stdin → -F/-f fields.
 * If multiple body sources are given, later sources take precedence for overlapping keys.
 */
export default class Api extends BaseCommand {
  static override description =
    'Call any AGLedger API endpoint. Pass-through: the request is sent as given, with no per-endpoint flag translation. Use the exact path and body shape documented in the API (see `agledger discover` or GET /openapi.json).';

  static override examples = [
    'agledger api GET /health',
    'agledger api GET /v1/records -F status=ACTIVE -F limit=50',
    'agledger api POST /v1/records --data \'{"type":"notarize-generic-v1","criteria":{"summary":"..."}}\'',
    'agledger api POST /v1/records -F type=notarize-generic-v1 -F criteria.summary="summarize Q3 filings"',
    'agledger api POST /v1/records -F type=notarize-generic-v1 -F criteria.summary="file Q3 report" -f externalTaskId=4821  # -f keeps a digit-only id a string',
    'agledger api POST /v1/records --input payload.json',
    'cat payload.json | agledger api POST /v1/records --input -',
    'agledger api GET /v1/records --paginate  # streams all pages as NDJSON',
    'agledger api GET /v1/records/search -F criteriaGte.amount=500 -F producedBy.modelId=gpt-x  # bracket query: criteriaGte[amount]=500',
    'agledger api GET /v1/records/counts -F groupBy=status,type  # up to two dimensions',
    'agledger api GET /v1/records/<record-id>/audit-export -F format=html --output audit.html  # text formats are written as the Server sent them',
  ];

  static override args = {
    method: Args.string({
      description: 'HTTP method (GET, POST, PUT, PATCH, DELETE)',
      required: true,
    }),
    path: Args.string({
      description: 'Full API path including version prefix (e.g. /v1/records, /health, /federation/v1/peer)',
      required: true,
    }),
  };

  static override flags = {
    ...BaseCommand.baseFlags,
    data: Flags.string({
      description: 'Request body as a JSON string. For GET/DELETE, used as query parameters.',
    }),
    input: Flags.string({
      description: 'Read body JSON from file (or "-" for stdin). Shape matches --data.',
    }),
    field: Flags.string({
      char: 'F',
      multiple: true,
      description:
        'Set a typed field as key=value: true/false/null, numbers that print back as typed (0123 stays a string), or JSON for {...}/[...]. Anything else is a string. Use -f for a value that must stay a string, such as an all-digit identifier. Supports nested (a.b.c=v) and array append (arr[]=v). Repeatable.',
    }),
    'raw-field': Flags.string({
      char: 'f',
      multiple: true,
      description:
        'Set a field as key=value, taking the value verbatim as a string. Use this for identifiers that look numeric (externalTaskId, correlationId, platformRef): the Server does not coerce a JSON body, so -F id=4821 sends a number and is refused. Same path syntax as -F. Repeatable.',
    }),
    query: Flags.string({
      description: 'Extra query parameters as JSON. Merges over -F fields and --data for GET/DELETE routing.',
    }),
    paginate: Flags.boolean({
      description: 'Follow cursor pagination, stream all results as NDJSON. Requires GET on a paginated route.',
      default: false,
    }),
    'idempotency-key': Flags.string({
      description:
        'Dedup key for POST, max 256 chars. One is generated per call and shown by --verbose, and a TIMEOUT or dropped-connection error carries it as `idempotencyKey`. Pass this only when retrying a call that may already have reached the Server: reuse the first attempt\'s key and it replays the original result instead of creating a second record, where a rerun without it can create a duplicate. Bound to method, route and body, so a retry with a changed body is rejected. A 409 `IDEMPOTENCY_KEY_IN_FLIGHT` says the first attempt is still running: wait for its Retry-After and rerun with the same key. A 409 `IDEMPOTENT_WRITE_COMMITTED` says it already landed: follow its `refreshUrl` rather than retrying. A 503 `SERVER_SHUTTING_DOWN` is retryable with the same key.',
    }),
    output: Flags.string({
      description:
        'Write the response body to this file instead of stdout. A text response (the `html`, `csv` or `ndjson` audit export) is written byte for byte as the Server sent it; a JSON response is written pretty-printed.',
    }),
    'dry-run': Flags.boolean({
      description: 'Show the request that would be sent without calling the API.',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(Api);
    try {
      const method = args.method.toUpperCase();
      if (!ALLOWED_METHODS.has(method)) {
        this.failWith(
          ErrorCode.INVALID_METHOD,
          `Unsupported HTTP method: ${args.method}`,
          ExitCode.USAGE_ERROR,
          `Use one of: ${[...ALLOWED_METHODS].join(', ')}.`,
        );
      }

      if (!args.path.startsWith('/')) {
        this.failWith(
          ErrorCode.INVALID_PATH,
          `Path must start with '/': got '${args.path}'`,
          ExitCode.USAGE_ERROR,
          'Use the full path including version prefix, e.g. /v1/records or /health. Run `agledger discover` for the workflow.',
        );
      }

      // Reject control characters before building the request URL. Agent-supplied
      // paths are untrusted input; control chars enable request-line / header
      // injection and never appear in a legitimate API path.
      if (hasControlCharacter(args.path)) {
        this.failWith(
          ErrorCode.INVALID_PATH,
          'Path contains control characters',
          ExitCode.USAGE_ERROR,
          'Remove control characters (newlines, tabs, null bytes) from the path.',
        );
      }

      const key = flags['idempotency-key'];
      if (key !== undefined && !(key.length >= 1 && key.length <= MAX_IDEMPOTENCY_KEY_LENGTH && /^[\x20-\x7e]+$/.test(key))) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          `--idempotency-key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters, with no newline or control character.`,
          ExitCode.USAGE_ERROR,
          'Use a UUID, or any short opaque string unique to this logical operation.',
        );
      }

      if (flags.output !== undefined) this.requireWritableOutput(flags.output);
      if (flags.paginate && flags.output !== undefined) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          '--paginate streams NDJSON to stdout and cannot be combined with --output',
          ExitCode.USAGE_ERROR,
          'Redirect the stream instead: agledger api GET <path> --paginate > pages.ndjson',
        );
      }

      const params = this.composeParams(flags);

      if (flags.paginate) {
        if (method !== 'GET') {
          this.failWith(
            ErrorCode.INVALID_METHOD,
            '--paginate only works with GET requests',
            ExitCode.USAGE_ERROR,
          );
        }
        await this.runPaginated(flags, args.path, params, flags['dry-run']);
        return;
      }

      const options: {
        query?: Record<string, unknown>;
        body?: unknown;
        idempotencyKey?: string;
      } = {};
      if (flags['idempotency-key'] !== undefined) {
        options.idempotencyKey = flags['idempotency-key'];
      }
      if (params !== undefined) {
        if (method === 'GET' || method === 'DELETE') {
          // What a dry run shows is what is sent: a query with no wire form is refused here too.
          queryParams(params);
          options.query = params as Record<string, unknown>;
        } else {
          options.body = params;
        }
      }

      if (flags['dry-run']) {
        this.dryRunOutput(
          {
            method,
            path: args.path,
            ...options,
            // A generated key is minted inside the client at send time, so
            // printing a concrete UUID here would name one that never ships. The real
            // one is shown by --verbose and carried by a TIMEOUT error.
            ...(method === 'POST' && options.idempotencyKey === undefined
              ? { idempotencyKey: '<generated at send time>' }
              : {}),
            auth: this.resolvedAuth(flags),
          },
          `would call ${method} ${args.path}`,
        );
        return;
      }

      const response = await this.callApi(flags, method, args.path, options);
      if (!response.ok) {
        this.handleApiError(response);
      }
      this.emit(response.body, flags.output);
    } catch (err) {
      if (err instanceof FieldParseError) {
        this.failWith(
          ErrorCode.INVALID_FIELD,
          `Invalid field value '${err.field}': ${err.message}`,
          ExitCode.USAGE_ERROR,
          'Use key=value. -F types the value (number, true/false/null, JSON objects/arrays); -f takes it verbatim as a string. Nested via a.b=v, arrays via arr[]=v.',
        );
      }
      this.handleError(err);
    }
  }

  /**
   * A text response (`format=html|csv|ndjson` on an audit export, `/llms.txt`)
   * reaches the client as `{ _raw, _contentType }`. Printing that wrapper as JSON
   * would hand back an escaped string, so the text goes out as the Server sent
   * it, to stdout or to `--output`. JSON responses print as before.
   */
  private emit(body: unknown, outputPath: string | undefined): void {
    const raw =
      body !== null && typeof body === 'object' && typeof (body as { _raw?: unknown })._raw === 'string'
        ? (body as { _raw: string })._raw
        : undefined;
    if (outputPath !== undefined) {
      try {
        writeFileSync(outputPath, raw ?? JSON.stringify(body, null, 2) + '\n');
      } catch (err) {
        // The request has been sent, and a write may have been applied. The body
        // and the key it went out under are all the caller has of it.
        if (raw === undefined) this.output(body);
        else if (!this.isQuiet) process.stdout.write(raw);
        const key = this.sentIdempotencyKey;
        this.failWith(
          ErrorCode.FILE_WRITE_ERROR,
          `The response was received but cannot be written to ${outputPath}: ${err instanceof Error ? err.message : String(err)}. It was printed to stdout instead.`,
          ExitCode.GENERAL_ERROR,
          key
            ? `The request was applied. Do not resend it without --idempotency-key ${key}, which replays the first result instead of recording the work twice.`
            : 'The request was sent. Fix the path and rerun.',
          key ? { idempotencyKey: key } : undefined,
        );
      }
      return;
    }
    if (raw === undefined) {
      this.output(body);
    } else if (!this.isQuiet) {
      process.stdout.write(raw);
    }
  }

  /** Refuse an --output path that could not be written, before anything is sent. */
  private requireWritableOutput(path: string): void {
    let problem: string | undefined;
    if (path === '') {
      problem = 'is empty';
    } else {
      try {
        if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
          problem = 'is a directory';
        } else {
          // An existing file must be writable; a new one needs a writable directory.
          accessSync(statSync(path, { throwIfNoEntry: false }) ? path : dirname(path), constants.W_OK);
        }
      } catch (err) {
        problem = `cannot be written (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`;
      }
    }
    if (problem) {
      this.failWith(
        ErrorCode.FILE_WRITE_ERROR,
        `--output ${JSON.stringify(path)} ${problem}, so the request was not sent.`,
        ExitCode.USAGE_ERROR,
        'Give a path in a writable directory.',
      );
    }
  }

  /**
   * Merge --data, --input, -F/-f, and --query into a single params object.
   * Precedence (low → high): --data → --input → -F/-f fields → --query.
   * Returns undefined if no source provided.
   */
  private composeParams(flags: {
    data?: string;
    input?: string;
    field?: string[];
    'raw-field'?: string[];
    query?: string;
  }): unknown {
    let body: unknown;

    if (flags.data !== undefined) {
      body = this.parseJsonInput(flags.data, '--data');
    }

    if (flags.input !== undefined) {
      const fromFile = this.readJsonSource(flags.input, '--input');
      body = this.mergeIfObject(body, fromFile);
    }

    // -F and -f parse together so their paths build one tree rather than two
    // objects whose shallow merge would drop a shared branch. On a collision of
    // the same exact path, -f wins: asking for the value verbatim is the more
    // specific request.
    const fieldInputs: FieldInput[] = [
      ...(flags.field ?? []).map((value) => ({ value, coerce: true })),
      ...(flags['raw-field'] ?? []).map((value) => ({ value, coerce: false })),
    ];
    if (fieldInputs.length > 0) {
      body = this.mergeIfObject(body, parseFields(fieldInputs));
    }

    if (flags.query !== undefined) {
      const fromQuery = this.parseJsonInput(flags.query, '--query');
      body = this.mergeIfObject(body, fromQuery);
    }

    return body;
  }

  /** Shallow-merge two objects. Non-objects override entirely. */
  private mergeIfObject(existing: unknown, incoming: unknown): unknown {
    if (
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      incoming !== null &&
      typeof incoming === 'object' &&
      !Array.isArray(incoming)
    ) {
      return { ...(existing as Record<string, unknown>), ...(incoming as Record<string, unknown>) };
    }
    return incoming;
  }

  private async runPaginated(
    flags: { 'api-key'?: string; 'api-url'?: string; profile?: string },
    path: string,
    params: unknown,
    dryRun: boolean,
  ): Promise<void> {
    queryParams(params);
    const baseQuery = params ? { ...(params as Record<string, unknown>) } : {};

    if (dryRun) {
      this.dryRunOutput(
        { method: 'GET', path, query: baseQuery, paginate: true, auth: this.resolvedAuth(flags) },
        `would stream all pages of GET ${path}`,
      );
      return;
    }

    const query: Record<string, unknown> = { ...baseQuery };
    let cursor: string | undefined;
    let prevCursor: string | undefined;
    let heldWaits = 0;
    do {
      if (cursor) query.cursor = cursor;
      const response = await this.callApi(flags, 'GET', path, { query });
      if (!response.ok) {
        this.handleApiError(response);
      }
      const page = (response.body ?? {}) as Record<string, unknown>;
      if (!Array.isArray(page.data)) {
        this.failWith(
          ErrorCode.NOT_PAGINATED,
          `The response from GET ${path} is not a paginated list (it has no "data" array), so there is nothing to stream.`,
          ExitCode.USAGE_ERROR,
          'Drop --paginate for a route that returns a single object, or check the path with `agledger api GET /openapi.json`.',
        );
      }
      const items = page.data as unknown[];
      for (const item of items) {
        this.outputNdjson(item);
      }
      // A held-back page (the bulk audit export) stopped short of entries a
      // long transaction is still holding: the walk is not done, and its
      // cursor resumes it after retryAfterSeconds with nothing skipped. Read
      // as the end, an empty held-back page would cut the stream short.
      if (page.heldBack === true) {
        const resume = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : cursor;
        const wait = typeof page.retryAfterSeconds === 'number' && page.retryAfterSeconds >= 0 ? page.retryAfterSeconds : 5;
        heldWaits += 1;
        const heldBy = heldByPhrase(page.heldBy);
        if (resume === undefined || wait > HELD_BACK.maxWaitSeconds || heldWaits > HELD_BACK.maxWaits) {
          this.failWith(
            ErrorCode.STREAM_HELD_BACK,
            `GET ${path} is held back by a long-running transaction on the Server (retryAfterSeconds ${wait}); the pages written so far are complete up to that point.${heldBy}`,
            ExitCode.GENERAL_ERROR,
            resume === undefined
              ? 'Run the same command again later.'
              : `Resume later from where it stopped: add -F cursor=${resume} to the same command.`,
            resume === undefined ? undefined : { cursor: resume },
          );
        }
        process.stderr.write(`GET ${path} is held back by a long-running transaction on the Server; resuming in ${wait} second${wait === 1 ? '' : 's'}.${heldBy}\n`);
        await new Promise((r) => setTimeout(r, wait * 1000));
        cursor = resume;
        continue;
      }
      heldWaits = 0;
      if (page.hasMore === false || items.length === 0) break;
      const nextCursor = (page.nextCursor ?? page.cursor) as string | undefined;
      if (!nextCursor || nextCursor === prevCursor || nextCursor === cursor) break;
      prevCursor = cursor;
      cursor = nextCursor;
    } while (cursor);
  }
}
