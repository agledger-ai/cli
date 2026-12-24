/**
 * The routes on which the Server validates `AGLedger-On-Behalf-Of` and seals
 * the delegation into the chain entry. On any other authenticated write it
 * refuses the header with 400, so the CLI sends a configured delegation only
 * here. This mirrors the Server's own list (its `/llms.txt` and that 400's
 * recoveryHint name it); a Server that predates a route here ignores the
 * header on it.
 */
const DELEGATED_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ['POST', '/v1/records'],
  ['POST', '/v1/records/bulk'],
  ['PATCH', '/v1/records/{id}'],
  ['POST', '/v1/records/{id}/transition'],
  ['POST', '/v1/records/{id}/cancel'],
  ['POST', '/v1/records/{id}/revision'],
  ['POST', '/v1/records/{id}/accept'],
  ['POST', '/v1/records/{id}/reject'],
  ['POST', '/v1/records/{id}/decline'],
  ['POST', '/v1/records/{id}/performer-response'],
  ['POST', '/v1/records/{id}/approve'],
  ['POST', '/v1/records/{id}/deny'],
  ['POST', '/v1/records/{id}/revoke'],
  ['POST', '/v1/records/{id}/redeem'],
  ['POST', '/v1/records/{id}/references'],
  ['POST', '/v1/records/{id}/completions'],
  ['POST', '/v1/records/{id}/verdict'],
  ['POST', '/v1/records/{id}/dispute'],
  ['POST', '/v1/records/{id}/dispute/evidence'],
  ['POST', '/v1/records/{id}/dispute/withdraw'],
  ['POST', '/v1/disputes/{id}/resolve'],
  ['POST', '/v1/records/{id}/compliance-records'],
  ['POST', '/v1/records/{id}/ai-impact-assessment'],
  ['POST', '/a2a'],
];

const MATCHERS = DELEGATED_ROUTES.map(
  ([method, path]) => [method, new RegExp(`^${path.replaceAll(/\{[^}]+\}/g, '[^/]+')}/?$`)] as const,
);

/** Whether `method path` (an API path, query string allowed) seals a delegation. */
export function sealsDelegation(method: string, path: string): boolean {
  const m = method.toUpperCase();
  const bare = path.split('?')[0] ?? path;
  return MATCHERS.some(([rm, re]) => rm === m && re.test(bare));
}
