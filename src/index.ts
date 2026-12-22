/**
 * whatsapp-mcp - an MCP server over your own WhatsApp history. Read-only unless the owner turns on ALLOW_SENDING.
 *
 * OAuth (workers-oauth-provider) fronts /mcp. Approving a client means signing in (see auth.ts); if WhatsApp
 * isn't linked yet, the same flow continues into the pairing screen, so a first connection links the phone and
 * a later one just signs in. Each person's messages live in their own Durable Object, sealed with a key that
 * only their password can produce. Separately, a fixed Bearer token (MCP_BEARER_TOKEN, single-user only)
 * opens /connect for clients that can't do OAuth; see mcp/bearer.ts. /mcp itself stays OAuth-only.
 */
import './platform/polyfills.js';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { WhatsAppStore } from './whatsapp/whatsapp-do.js';
import { handleMcp } from './mcp/server.js';
import { serveStaticBearer } from './mcp/bearer.js';
import { ownerHandler } from './web/routes.js';
import { accountStub, seatRegistry, serverMode, signupLimitOf, userIdFor, type AuthEnv } from './account/auth.js';
import { slotsOf } from './account/numbers.js';
import { notify } from './account/notify.js';
import { accountAlerts } from './whatsapp/health.js';

export { WhatsAppStore };
export { Registry } from './account/registry.js';

export interface Env extends AuthEnv {
  OAUTH_PROVIDER: OAuthHelpers;
  /** Optional secret for machine access to /debug. 32+ random characters. */
  WA_PIN?: string;
  /** Shown on the privacy page as who runs this server. Optional. */
  OPERATOR_NAME?: string;
  /** Country code (digits, no +) for phone numbers given without one, e.g. "972". */
  DEFAULT_COUNTRY_CODE?: string;
  /** Workers AI. Turns on transcribe_audio, which runs voice notes through a speech model on Cloudflare. Optional. */
  AI?: Ai;
  /** Model for transcription: a Workers AI one (`@cf/...`) or `groq/<model>` through AI Gateway. Optional; see transcribe.ts. */
  TRANSCRIBE_MODEL?: string;
  /** AI Gateway that carries `groq/...` transcription. Optional; `default` when unset. */
  AI_GATEWAY_ID?: string;
  /** Secret: Cloudflare token with AI Gateway Run, for `groq/...` transcription. The Groq key itself is stored on the gateway. */
  AI_GATEWAY_TOKEN?: string;
}

/** What an agent's token carries: who, and the key that opens their data. Encrypted by the OAuth library under the token. */
export interface McpProps { userId: string; dek: string }

const oauth = new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler: { fetch: (request: Request, env: Env, ctx: ExecutionContext & { props: McpProps }) => handleMcp(request, env, ctx.props) } as any,
  defaultHandler: ownerHandler as any,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/token',
  clientRegistrationEndpoint: '/register',
  scopesSupported: ['whatsapp', 'offline_access'],
  refreshTokenTTL: 10 * 365 * 24 * 60 * 60,
});

export default {
  fetch: async (request: Request, env: Env, ctx: ExecutionContext) => {
    // /connect is bearer-only (MCP_BEARER_TOKEN, single-user only). /mcp goes straight to OAuth,
    // with no Bearer check at all. See mcp/bearer.ts.
    if (new URL(request.url).pathname === '/connect') {
      const served = await serveStaticBearer(request, env);
      if (served) return served;
    }
    return oauth.fetch(request, env, ctx);
  },
  /**
   * Once a day. Single user: check that WhatsApp is still reaching the server, and email the owner if not (see
   * whatsapp/health.ts). Many users: write the seat and waitlist counts, and yesterday's signups and deletions, to
   * the log, where the operator (or their agent, through Cloudflare's API) can read them without WA_PIN. Counts only.
   */
  async scheduled(_event: ScheduledController, env: Env) {
    if (serverMode(env) === 'single') {
      const slots = await slotsOf(env, userIdFor(env));
      const alerts = accountAlerts(await Promise.all(slots.map((s) => accountStub(env, userIdFor(env), s).health())), Date.now());
      console.log(JSON.stringify({ health: alerts.length ? alerts.map((a) => a.title) : 'ok' }));
      for (const a of alerts) await notify(env, a.title, a.body);
      return;
    }
    if (serverMode(env) !== 'multi') return;
    const registry = seatRegistry(env);
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const yesterday = (await registry.days(3)).find((d) => d.day === day) ?? { day, joined: 0, left: 0 };
    console.log(JSON.stringify({ stats: { taken: await registry.count(), limit: signupLimitOf(env), waiting: await registry.waiting(), yesterday } }));
  },
};
