/**
 * The calls behind the pairing page (/pair/*), signed in with the page token the dashboard carries. Linking a phone,
 * the code-instead-of-QR path, unlinking, deleting everything, the connected agents, and finishing an MCP client's sign-in
 * once linked. The linking calls act on one WhatsApp number, picked with ?n=<slot> (the main one without it).
 */
import { unlockAccount, seatRegistry, isSingleUser, type Identity } from '../account/auth.js';
import { addNumber, destroyAll, maxNumbers, numbersOf, removeNumber, slotOf } from '../account/numbers.js';
import { json, unb64 } from './http.js';
import { pageIdentity } from './guard.js';
import { noteSeats } from './seats.js';
import type { Env, McpProps } from '../index.js';

export async function completeOauth(env: Env, oauth: unknown, who: Identity) {
  const props: McpProps = { userId: who.userId, dek: who.dek.toString('base64') };
  // Refresh tokens are issued either way, but ChatGPT asks for offline_access and may drop the link if it isn't granted
  const asked = (oauth as { scope?: string[] }).scope ?? [];
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: oauth as any, userId: who.userId, scope: asked.includes('offline_access') ? ['whatsapp', 'offline_access'] : ['whatsapp'], metadata: {}, props,
  });
  return redirectTo;
}

/** Every grant this account has given, all pages. */
async function grantsOf(env: Env, userId: string) {
  const out = [];
  for (let cursor: string | undefined; ; ) {
    const page = await env.OAUTH_PROVIDER.listUserGrants(userId, { cursor });
    out.push(...page.items);
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

/** The apps that signed in to this account, one row per app however many times it did. */
async function agentsOf(env: Env, userId: string) {
  const since = new Map<string, number>();
  for (const g of await grantsOf(env, userId)) since.set(g.clientId, Math.min(since.get(g.clientId) ?? Infinity, g.createdAt));
  const agents = await Promise.all([...since].map(async ([id, at]) => {
    const client = await env.OAUTH_PROVIDER.lookupClient(id).catch(() => null);
    return { id, name: client?.clientName || 'An agent', since: at };
  }));
  return agents.sort((a, b) => a.since - b.since);
}

/** The account's WhatsApp numbers: list them with their state, add, rename, remove. */
async function numbersApi(request: Request, env: Env, path: string, who: Identity): Promise<Response> {
  if (path === '/pair/numbers' && request.method === 'GET') {
    const numbers = await Promise.all((await numbersOf(env, who)).map(async (n) => {
      // one number that can't be read must not hide the others
      try { return { ...n, ...(await (await unlockAccount(env, { ...who, slot: n.slot })).pairStatus(false)), qrSvg: null, pairingCode: null }; }
      catch { return { ...n, broken: true }; }
    }));
    return json({ numbers, max: maxNumbers(env) });
  }
  if (request.method !== 'POST') return json({ error: 'not found' }, 404);
  const { slot, label } = (await request.json()) as { slot?: number; label?: string };
  if (path === '/pair/numbers/add') {
    const r = await addNumber(env, who, String(label ?? ''));
    return json(r, 'error' in r ? 400 : 200);
  }
  if (path === '/pair/numbers/rename') {
    const done = await (await unlockAccount(env, who)).labelNumber(Number(slot), String(label ?? ''));
    return done ? json({ ok: true }) : json({ error: 'Give it a name.' }, 400);
  }
  if (path === '/pair/numbers/remove') {
    const r = await removeNumber(env, who, Number(slot));
    return json(r, 'error' in r ? 400 : 200);
  }
  return json({ error: 'not found' }, 404);
}

export async function pairApi(request: Request, env: Env, path: string): Promise<Response> {
  const who = await pageIdentity(request, env);
  if (!who) return json({ error: 'unauthorized' }, 401);
  if (path === '/pair/agents' && request.method === 'GET') {
    return json({ agents: await agentsOf(env, who.userId), bearer: isSingleUser(env) && Boolean(env.MCP_BEARER_TOKEN) });
  }
  if (path === '/pair/agents/disconnect' && request.method === 'POST') {
    const { id } = (await request.json()) as { id: string };
    const grants = (await grantsOf(env, who.userId)).filter((g) => g.clientId === id);
    for (const g of grants) await env.OAUTH_PROVIDER.revokeGrant(g.id, who.userId);
    return json({ ok: grants.length > 0 });
  }
  if (path.startsWith('/pair/numbers')) return numbersApi(request, env, path, who);
  const slot = slotOf(new URL(request.url));
  if (!slot) return json({ error: 'no such number' }, 400);
  let wa;
  try { wa = await unlockAccount(env, { ...who, slot }); } catch (e: any) { return json({ error: e?.message ?? 'cannot open account' }, 403); }
  const single = isSingleUser(env);
  if (path === '/pair/status') return json(await wa.pairStatus());
  if (path === '/pair/start' && request.method === 'POST') {
    if (!(await wa.isPaired())) await wa.startPairing();
    return json({ ok: true });
  }
  if (path === '/pair/relink' && request.method === 'POST') {
    await wa.logout();
    return json({ ok: true });
  }
  if (path === '/pair/delete' && request.method === 'POST') {
    await destroyAll(env, who);
    if (!single) {
      noteSeats(await seatRegistry(env).release()); // the seat goes back to the pool
    }
    // agents that were connected can't reach a store that no longer exists
    for (const g of await grantsOf(env, who.userId)) await env.OAUTH_PROVIDER.revokeGrant(g.id, who.userId);
    return json({ ok: true }, 200);
  }
  if (path === '/pair/code' && request.method === 'POST') {
    const { phone } = (await request.json()) as { phone: string };
    try { return json({ code: await wa.requestPairingCode(phone) }); }
    catch (e: any) { return json({ error: e?.message ?? 'failed' }, 500); }
  }
  if (path === '/pair/finish' && request.method === 'POST') {
    const { req } = (await request.json()) as { req: string };
    return json({ redirectTo: await completeOauth(env, unb64(req), who) });
  }
  return json({ error: 'not found' }, 404);
}
