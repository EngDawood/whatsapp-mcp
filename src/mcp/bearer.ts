/**
 * Static Bearer auth on /connect, single-user only. /mcp stays OAuth-only.
 *
 * Some MCP clients can only send one fixed `Authorization` header and can't do the OAuth flow. When the
 * optional MCP_BEARER_TOKEN secret is set, a request to /connect carrying it as a Bearer token goes
 * straight to the MCP server with the owner's identity (see bearerIdentity in account/auth.ts).
 * /connect is bearer-only: a missing or non-matching Bearer answers 401 here, with no OAuth
 * fall-through — OAuth does not serve /connect. When the secret is unset, /connect is not intercepted
 * at all and falls through to the owner handler (404). /mcp is never checked here: it goes straight
 * to the OAuth provider.
 */
import { bearerIdentity, invalidateBearerCache, sameSecret, type AuthEnv } from '../account/auth.js';
import { handleMcp } from './server.js';
import { bearer } from '../web/http.js';
import type { Env, McpProps } from '../index.js';

type McpHandler = (request: Request, env: Env, who: McpProps) => Promise<Response>;

/** The static Bearer token, when this request to /connect carries it and it matches the secret. Null otherwise. */
export async function staticBearerToken(request: Request, env: AuthEnv): Promise<string | null> {
  if (new URL(request.url).pathname !== '/connect') return null;
  const token = bearer(request);
  if (!token || !env.MCP_BEARER_TOKEN) return null;
  return (await sameSecret(token, env.MCP_BEARER_TOKEN)) ? token : null;
}

const unauth = (error: string) =>
  new Response(JSON.stringify({ error }), { status: 401, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const isStaleKey = (e: unknown) => e instanceof Error && (e.message.includes('wrong key') || e.message.includes('no account'));

/**
 * Serve a /connect request that carries the static Bearer token, or null to leave it alone (any other
 * path, or the secret unset — the caller then falls through to the OAuth provider / owner handler).
 * On /connect with the secret set, a missing or non-matching Bearer is a 401: /connect is bearer-only.
 * A stale cached data key (the account was recreated since it was cached) is dropped and the request is
 * retried once with a freshly unlocked key; any other failure from the MCP server propagates.
 */
export async function serveStaticBearer(request: Request, env: AuthEnv, mcp: McpHandler = handleMcp): Promise<Response | null> {
  if (new URL(request.url).pathname !== '/connect') return null;
  if (!env.MCP_BEARER_TOKEN) return null;
  const token = await staticBearerToken(request, env);
  if (!token) return unauth('This endpoint needs the static Bearer token: send Authorization: Bearer <token>.');
  // Single-user gating lives in bearerIdentity (reason 'not-single'); no second copy of its message here.
  const first = await bearerIdentity(env, token);
  if (!first.ok) return unauth(first.error);
  const props = (who: { userId: string; dek: Buffer }): McpProps => ({ userId: who.userId, dek: who.dek.toString('base64') });
  try {
    return await mcp(request, env as Env, props(first.who));
  } catch (e) {
    // Only a cached key can be stale. A freshly unlocked key that the server refuses is a real
    // failure, not a reason to pay for a second unlock.
    if (!first.cached || !isStaleKey(e)) throw e;
    await invalidateBearerCache(env, token);
    const fresh = await bearerIdentity(env, token, { force: true });
    if (!fresh.ok) return unauth(fresh.error);
    return mcp(request, env as Env, props(fresh.who));
  }
}
