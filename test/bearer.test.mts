// Static Bearer auth on /connect (single-user only): a fixed token in Authorization:
// Bearer, bearer-only — /mcp stays OAuth-only and is never checked here. The owner's
// data key is cached wrapped under that token so the PBKDF2 unlock runs once, not on
// every request.
import { createAccount } from '../src/account/vault.ts';
import { bearerIdentity, invalidateBearerCache } from '../src/account/auth.ts';
import { serveStaticBearer, staticBearerToken } from '../src/mcp/bearer.ts';

const PASSWORD = 'test-owner-password-123';
const TOKEN = 'test-bearer-token-0123456789abcdef';
const URL = 'https://whatsapp.example.test/connect';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(detail)}`); if (!ok) failed++; };

const kv = new Map<string, string>();
const makeEnv = (record: any, calls: { n: number }) => ({
  OAUTH_KV: {
    put: async (k: string, v: string) => void kv.set(k, v),
    get: async (k: string) => kv.get(k) ?? null,
    delete: async (k: string) => void kv.delete(k),
  },
  WA: {
    idFromName: () => 'owner',
    get: () => ({ account: async () => { calls.n++; return { record, retryAfter: 0 }; } }),
  },
  REGISTRY: {},
  WA_OWNER_PASSWORD: PASSWORD,
  MCP_BEARER_TOKEN: TOKEN,
}) as any;

const req = (token?: string, path = '/connect') =>
  new Request(`https://whatsapp.example.test${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

// --- bearerIdentity: unlock once, then the KV cache ---
const made = await createAccount(PASSWORD, 1000);
const calls = { n: 0 };
const env = makeEnv(made.record, calls);

const first = await bearerIdentity(env, TOKEN);
check('a cache miss unlocks the account and returns its data key', first.ok && first.who.userId === 'owner' && first.who.dek.equals(made.dek), first);
check('the unlock ran once', calls.n === 1, calls.n);
const second = await bearerIdentity(env, TOKEN);
check('a second request uses the cache and does not re-run the unlock', second.ok && second.who.dek.equals(made.dek) && calls.n === 1, calls.n);
const stored = [...kv.values()].join('');
check('the cached entry holds no data key in the clear', !stored.includes(made.dek.toString('base64')));
await invalidateBearerCache(env, TOKEN);
const third = await bearerIdentity(env, TOKEN);
check('after invalidating the cache the next request unlocks again', third.ok && third.who.dek.equals(made.dek) && calls.n === 2, calls.n);

// A forced refresh picks up a recreated account (new data key).
const remade = await createAccount(PASSWORD, 1000);
const env2 = makeEnv(remade.record, calls);
const fresh = await bearerIdentity(env2, TOKEN, { force: true });
check('a forced refresh returns the recreated account key', fresh.ok && fresh.who.dek.equals(remade.dek), fresh);

// A corrupt cache entry is a miss, not a crash: the next request unlocks fresh.
for (const [k] of kv) if (k.startsWith('bearer:')) kv.set(k, 'not-json{{{');
const callsBeforeCorrupt = calls.n;
const afterCorrupt = await bearerIdentity(env, TOKEN);
check('a corrupt cache entry falls back to a fresh unlock', afterCorrupt.ok && afterCorrupt.who.dek.equals(made.dek) && calls.n === callsBeforeCorrupt + 1, calls.n);

// No account yet: the owner has to sign in in the browser first.
kv.clear();
const noAcct = await bearerIdentity(makeEnv(null, { n: 0 }), TOKEN);
check('no account yet is a distinct no-account outcome, not a crash', !noAcct.ok && (noAcct as any).reason === 'no-account', noAcct);

// --- staticBearerToken: matching only on /connect, everything else is not a match ---
check('the matching static token is recognised on /connect', (await staticBearerToken(req(TOKEN), env)) === TOKEN);
check('a non-matching Bearer is not a match (null)', (await staticBearerToken(req('some-oauth-token'), env)) === null);
check('no Bearer header is not a match', (await staticBearerToken(req(undefined), env)) === null);
check('an unset secret leaves no static token to match', (await staticBearerToken(req(TOKEN), { ...env, MCP_BEARER_TOKEN: undefined })) === null);
check('the static token is only honoured on /connect, not /mcp', (await staticBearerToken(req(TOKEN, '/mcp'), env)) === null);
check('the static token is only honoured on /connect, not /login', (await staticBearerToken(req(TOKEN, '/login'), env)) === null);

// --- serveStaticBearer: /connect is bearer-only; /mcp is never claimed ---
const seen: any[] = [];
const fakeMcp = async (_r: Request, _e: any, props: any) => { seen.push(props); return new Response('mcp-ok'); };
kv.clear(); calls.n = 0;
const served = await serveStaticBearer(req(TOKEN), env, fakeMcp as any);
check('a matching Bearer on /connect reaches the MCP handler with the owner identity', served !== null && served!.status === 200 && (await served!.text()) === 'mcp-ok' && seen[0]?.userId === 'owner' && seen[0]?.dek === made.dek.toString('base64'), seen);
check('/connect with a non-matching Bearer answers 401', (await serveStaticBearer(req('some-oauth-token'), env, fakeMcp as any))?.status === 401);
check('/connect with no Bearer answers 401', (await serveStaticBearer(req(undefined), env, fakeMcp as any))?.status === 401);
check('/connect with an unset secret is not intercepted (null, falls through to the owner handler)',
  (await serveStaticBearer(req(TOKEN), { ...env, MCP_BEARER_TOKEN: undefined }, fakeMcp as any)) === null);
check('/mcp is never bearer-authenticated, even with the static token (null, goes to OAuth)',
  (await serveStaticBearer(req(TOKEN, '/mcp'), env, fakeMcp as any)) === null);
kv.clear();
const noAcctRes = await serveStaticBearer(req(TOKEN), makeEnv(null, { n: 0 }), fakeMcp as any);
check('no account yet answers 401 with a sign-in hint', noAcctRes !== null && noAcctRes!.status === 401 && (await noAcctRes!.text()).toLowerCase().includes('sign in'), noAcctRes?.status);
check('a static token in multi-user mode answers 401, not the owner account',
  (await serveStaticBearer(req(TOKEN), { ...env, WA_OWNER_PASSWORD: undefined }, fakeMcp as any))?.status === 401);

// Stale cache: the handler refuses the cached key, so the cache is dropped and the
// request is retried once with a freshly unlocked key.
kv.clear();
const staleEnv = makeEnv(made.record, { n: 0 });
await bearerIdentity(staleEnv, TOKEN); // populates the cache with the old key
const staleCalls: any[] = [];
let threw = false;
const flakyMcp = async (_r: Request, _e: any, props: any) => {
  staleCalls.push(props);
  if (!threw) { threw = true; throw new Error('wrong key'); }
  return new Response('mcp-ok-after-retry');
};
const staleEnv2 = makeEnv(remade.record, { n: 0 });
const retried = await serveStaticBearer(req(TOKEN), staleEnv2, flakyMcp as any);
check('a stale cached key is retried once with a fresh unlock', retried !== null && retried!.status === 200 && (await retried!.text()) === 'mcp-ok-after-retry' && staleCalls.length === 2 && staleCalls[1]?.dek === remade.dek.toString('base64'), staleCalls);

// A freshly unlocked key the server refuses is a real failure: no second unlock is paid for.
kv.clear();
let freshThrows = 0;
const alwaysWrongMcp = async () => { freshThrows++; throw new Error('wrong key'); };
let threwOut = false;
try { await serveStaticBearer(req(TOKEN), env, alwaysWrongMcp as any); } catch { threwOut = true; }
check('a fresh unlock that the server refuses throws once, without a retry', threwOut && freshThrows === 1, freshThrows);

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
