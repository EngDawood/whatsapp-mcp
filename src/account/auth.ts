/**
 * Who someone is, and how their data key travels with them. Two modes, picked by config:
 *
 *   - Single user (set the WA_OWNER_PASSWORD secret): one account named "owner", for people running their own copy.
 *     The first sign-in with WA_OWNER_PASSWORD creates the account; after that the account's own password is what
 *     counts (it starts out the same). The password is what unlocks the data (see vault.ts).
 *   - Many users (leave WA_OWNER_PASSWORD unset and set OPEN_SIGNUP=true): people sign in with Google through a
 *     login service (finereli-login by default). The service says who they are and hands this server a data key
 *     for them, the same on every login, so there is no password to type or lose. The catch is that the service's
 *     operator can derive that key: the data is encrypted at rest, not hidden from whoever runs the service.
 *   - Neither: nobody can sign in. A fresh deployment that forgot to pick a mode must not turn into a free
 *     service for strangers.
 *
 * Either way a sign-in produces the data key, and the key is carried from there inside tokens: the OAuth grant
 * for agents, and a session for the browser. Both keep it encrypted under the token itself, so this server
 * stores nothing that can open a user's data on its own.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createAccount, KEY_STRETCH, newToken, openAccount, openForToken, sealForToken, tokenId, unwrapForToken, wrapForToken } from './vault.js';
import type { AccountRecord } from './vault.js';
import type { WhatsAppStore } from '../whatsapp/whatsapp-do.js';
import type { Registry } from './registry.js';
import { serverMode } from './limits.js';

export interface AuthEnv {
  OAUTH_KV: KVNamespace;
  WA: DurableObjectNamespace<WhatsAppStore>;
  REGISTRY: DurableObjectNamespace<Registry>;
  WA_OWNER_PASSWORD?: string;
  /** Optional secret for machine access to /connect: a fixed Bearer token, single-user only. 32+ random characters. */
  MCP_BEARER_TOKEN?: string;
  /** "true" to run for many people, signing in through the login service. Many-user mode has to be asked for. */
  OPEN_SIGNUP?: string;
  /** "true" turns on the sending tools (single-user only). Off otherwise. See sendLimitOf in limits.ts. */
  ALLOW_SENDING?: string;
  /** Most messages sent in 24 hours when sending is on. Default 30. */
  SEND_DAILY_LIMIT?: string;
  /** The login service that says who someone is and hands over their data key. Defaults to finereli's. */
  LOGIN_URL?: string;
  /** Most accounts the service will have (many-user mode). 0 or unset: no cap. */
  SIGNUP_LIMIT?: string;
  /** Email alerts to the operator (see notify.ts). */
  ALERT_EMAIL?: SendEmail;
  ALERT_TO?: string;
  ALERT_FROM?: string;
  /** The operator's X handle, shown where people are told to get in touch. */
  CONTACT_X?: string;
  /** Per-account caps for many-user mode (see limits.ts). 0 means no cap. */
  MAX_MESSAGES?: string;
  MAX_DB_MB?: string;
  /** IANA zone for the single user's timestamps. Defaults to the zone of the browser that first signed in. */
  TIMEZONE?: string;
}

/** `slot` picks one of the owner's WhatsApp numbers (see numbers.ts); left out, it is the main one. */
export interface Identity { userId: string; dek: Buffer; slot?: number }

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(16)).buffer);

/** Constant-time string comparison (hash both sides first so lengths don't leak). */
export async function sameSecret(a: string, b: string) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  // node:crypto's timingSafeEqual, like vault.ts already uses; crypto.subtle has no timingSafeEqual in Node.
  return timingSafeEqual(Buffer.from(x), Buffer.from(y));
}

export const isSingleUser = (env: AuthEnv) => Boolean(env.WA_OWNER_PASSWORD);
export { serverMode };
export type { Mode } from './limits.js';
export const NOT_SET_UP = 'This server has no sign-in configured. Its owner needs to set WA_OWNER_PASSWORD (for one person), or OPEN_SIGNUP=true (for many).';
export const MIN_PASSWORD = 12;

/** One Durable Object per person. In many-user mode it is found by a hash of their Google id, so no email is kept. */
export const userIdFor = (env: AuthEnv, sub?: string) =>
  isSingleUser(env) ? 'owner' : createHash('sha256').update(`whatsapp-mcp:google:${sub ?? ''}`).digest('hex').slice(0, 32);

/** How many accounts the service takes (SIGNUP_LIMIT), 0 for no cap. Every page that mentions the limit reads it from here. */
export const signupLimitOf = (env: AuthEnv) => (Number(env.SIGNUP_LIMIT) > 0 ? Math.floor(Number(env.SIGNUP_LIMIT)) : 0);

export const seatRegistry = (env: AuthEnv) => env.REGISTRY.get(env.REGISTRY.idFromName('seats'));

/** The object for one of a person's numbers. The main number keeps the plain name it had before there could be more. */
export const accountStub = (env: AuthEnv, userId: string, slot = 1) => env.WA.get(env.WA.idFromName(slot === 1 ? userId : `${userId}#${slot}`));

/**
 * The person's open account (an RPC stub to whatsapp/account.ts), opened with their data key. The only way to reach
 * anything keyed. Throws 'wrong key' or 'no account'.
 */
export function unlockAccount(env: AuthEnv, who: Identity | { userId: string; dek: string; slot?: number }) {
  return accountStub(env, who.userId, who.slot).open(typeof who.dek === 'string' ? who.dek : who.dek.toString('base64'));
}

// ---------- sign-in steps that wait on a page ----------

/** Park what we need after sign-in, and return the URL that starts it. */
export async function startSignIn(env: AuthEnv, origin: string, pending: { oauth?: unknown }): Promise<string> {
  const id = randomId();
  await env.OAUTH_KV.put(`pending:${id}`, JSON.stringify(pending), { expirationTtl: 3600 });
  return `${origin}/login?p=${id}`;
}

export async function peekPending(env: AuthEnv, id: string): Promise<{ oauth?: any } | null> {
  const raw = await env.OAUTH_KV.get(`pending:${id}`);
  return raw ? JSON.parse(raw) : null;
}
export async function takePending(env: AuthEnv, id: string) {
  const p = await peekPending(env, id);
  if (p) await env.OAUTH_KV.delete(`pending:${id}`);
  return p;
}

// ---------- the single user's password ----------

export type Attempt = { ok: true; who: Identity; seats?: { taken: number; limit: number } } | { ok: false; error: string; status: number; full?: boolean };
const fail = (error: string, status = 401): Attempt => ({ ok: false, error, status });

let decoy: AccountRecord | null = null;

/** Check the single user's password, creating the account on its first sign-in. */
export async function signIn(env: AuthEnv, form: { password: string }, timezone: string): Promise<Attempt> {
  const { password } = form;
  if (!isSingleUser(env)) return fail(serverMode(env) === 'unset' ? NOT_SET_UP : 'This server signs in with Google.', serverMode(env) === 'unset' ? 503 : 403);
  const userId = userIdFor(env);
  const stub = accountStub(env, userId);

  const { record, retryAfter } = await stub.account();
  if (retryAfter > 0) return fail(`Too many wrong passwords. Try again in ${Math.ceil(retryAfter / 1000)} seconds.`, 429);

  if (!record) {
    if (env.WA_OWNER_PASSWORD!.length >= MIN_PASSWORD && (await sameSecret(password, env.WA_OWNER_PASSWORD!))) {
      const made = await createAccount(password);
      if (await stub.createAccount(made.record, env.TIMEZONE ?? timezone)) return { ok: true, who: { userId, dek: made.dek } };
      return signIn(env, form, timezone); // lost a race with another first sign-in; it exists now
    }
    // Spend the same time as a real check, so a missing account isn't distinguishable from a wrong password.
    decoy ??= (await createAccount('decoy')).record;
    await openAccount(password, decoy);
    await stub.noteLogin(false);
    return fail('Wrong password.');
  }

  const dek = await openAccount(password, record);
  await stub.noteLogin(Boolean(dek));
  return dek ? { ok: true, who: { userId, dek } } : fail('Wrong password.');
}

// ---------- signing in with the login service ----------

export const loginService = (env: AuthEnv) => (env.LOGIN_URL ?? 'https://login.finereli.com').replace(/\/+$/, '');

/** Where to send the browser: the login service, which returns to /auth/callback?p=<id> with a one-time code. */
export const loginServiceUrl = (env: AuthEnv, origin: string, p: string) =>
  `${loginService(env)}/start?return=${encodeURIComponent(`${origin}/auth/callback?p=${p}`)}`;

/** Trade the one-time code for who the person is and their data key. Null if the code is no good. */
export async function redeemLoginCode(env: AuthEnv, code: string): Promise<{ sub: string; key: string; email?: string } | null> {
  const res = await fetch(`${loginService(env)}/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, key: true }) });
  if (!res.ok) return null;
  const body = (await res.json()) as { key?: string; user?: { sub?: string; email?: string } };
  // the email is never stored with the account; it only fills in the waitlist form if the service is full
  return body.key && body.user?.sub ? { sub: body.user.sub, key: body.key, email: body.user.email } : null;
}

/** A person the login service vouched for: open their account, or make one if they are new and there is room. */
export async function signInWithLogin(env: AuthEnv, who: { sub: string; key: string }, timezone: string): Promise<Attempt> {
  if (serverMode(env) !== 'multi') return fail(isSingleUser(env) ? 'This server is for one person.' : NOT_SET_UP, 403);
  const userId = userIdFor(env, who.sub);
  const stub = accountStub(env, userId);
  const { record } = await stub.account();
  if (record) {
    const dek = await openAccount(who.key, record);
    return dek ? { ok: true, who: { userId, dek } } : fail('The login service gave a different key than this account was made with, so it can\'t be opened.', 403);
  }
  const limit = signupLimitOf(env);
  const registry = seatRegistry(env);
  const seat = await registry.claim(limit);
  if (!seat.ok) return { ok: false, error: `This service is full: it takes ${limit} people for now.`, status: 503, full: true };
  const made = await createAccount(who.key, KEY_STRETCH);
  if (!(await stub.createAccount(made.record, timezone))) {
    await registry.release(true); // lost a race with another first sign-in; it exists now
    return signInWithLogin(env, who, timezone);
  }
  return { ok: true, who: { userId, dek: made.dek }, seats: { taken: seat.count, limit } };
}

// ---------- sessions: a token that carries the key ----------

const SESSION_KEY = 'sess:';

/** File the identity under a fresh token. The token is the only thing that can open the stored copy of the key. */
export async function mintSession(env: AuthEnv, who: Identity, ttlSeconds: number): Promise<string> {
  const { token, id } = newToken();
  await env.OAUTH_KV.put(SESSION_KEY + id, JSON.stringify({ u: who.userId, k: wrapForToken(token, who.dek) }), { expirationTtl: Math.max(60, ttlSeconds) });
  return token;
}

export async function readSession(env: AuthEnv, token: string | undefined): Promise<Identity | null> {
  if (!token) return null;
  const raw = await env.OAUTH_KV.get(SESSION_KEY + tokenId(token));
  if (!raw) return null;
  const { u, k } = JSON.parse(raw) as { u: string; k: string };
  const dek = unwrapForToken(token, k);
  return dek ? { userId: u, dek } : null;
}

// ---------- static Bearer access to /connect (single-user only) ----------

const BEARER_KEY = 'bearer:';
/** How long a wrapped data key stays cached under a static Bearer token. Re-unlocking (PBKDF2) runs only then. */
export const BEARER_CACHE_SECONDS = 30 * 86_400;

export type BearerResult =
  | { ok: true; who: Identity; cached: boolean }
  | { ok: false; reason: 'not-single' | 'no-account' | 'wrong-password'; error: string };

/**
 * The owner, from a static Bearer token that already matched MCP_BEARER_TOKEN (see mcp/bearer.ts).
 * The data key is cached in KV wrapped under the token, like a session (see mintSession): the stored copy
 * opens nothing on its own, and the PBKDF2 unlock runs only on a cache miss or a forced refresh.
 * `force` skips the cache, for when the cached key turns out stale (the account was recreated).
 */
export async function bearerIdentity(env: AuthEnv, token: string, opts?: { force?: boolean }): Promise<BearerResult> {
  if (!isSingleUser(env)) return { ok: false, reason: 'not-single', error: 'Static Bearer auth is for one person. This server is not in single-user mode.' };
  const userId = userIdFor(env);
  const key = BEARER_KEY + tokenId(token);
  if (!opts?.force) {
    // A corrupt cache entry is a miss, not a crash: fall through and unlock fresh below.
    try {
      const raw = await env.OAUTH_KV.get(key);
      if (raw) {
        const { u, k } = JSON.parse(raw) as { u: string; k: string };
        const dek = unwrapForToken(token, k);
        if (dek && u === userId) return { ok: true, who: { userId: u, dek }, cached: true };
      }
    } catch { /* treat as a cache miss */ }
  }
  const { record } = await accountStub(env, userId).account();
  if (!record) return { ok: false, reason: 'no-account', error: 'No account yet. Sign in in the browser first to create it, then use the Bearer token.' };
  const dek = await openAccount(env.WA_OWNER_PASSWORD!, record);
  if (!dek) return { ok: false, reason: 'wrong-password', error: 'The owner password no longer opens this account. Sign in in the browser to fix it.' };
  await env.OAUTH_KV.put(key, JSON.stringify({ u: userId, k: wrapForToken(token, dek) }), { expirationTtl: BEARER_CACHE_SECONDS });
  return { ok: true, who: { userId, dek }, cached: false };
}

/** Drop the cached data key for a static Bearer token, so the next request unlocks fresh. */
export async function invalidateBearerCache(env: AuthEnv, token: string): Promise<void> {
  await env.OAUTH_KV.delete(BEARER_KEY + tokenId(token));
}

// ---------- file links: one message's file, for a short while ----------

const FILE_KEY = 'file:';
/** How long a get_media link works. Long enough for an assistant to fetch it, short enough that a leaked link soon dies. */
export const FILE_LINK_SECONDS = 15 * 60;

/**
 * A link to one message's file, for clients that can't take the file inside a tool result (a PDF in Claude, for one).
 * Like a session, the token is the only thing that opens the stored copy of the key; the chat and message id are
 * sealed under it too. Whoever holds the URL can download that one file until it expires.
 */
export async function mintFileLink(env: AuthEnv, who: Identity, file: { chat: string; id: string }, ttlSeconds = FILE_LINK_SECONDS): Promise<string> {
  const { token, id } = newToken();
  const f = sealForToken(token, Buffer.from(JSON.stringify(file)), 'file-link');
  await env.OAUTH_KV.put(FILE_KEY + id, JSON.stringify({ u: who.userId, n: who.slot ?? 1, k: wrapForToken(token, who.dek), f, exp: Date.now() + ttlSeconds * 1000 }), { expirationTtl: Math.max(60, ttlSeconds) });
  return token;
}

export async function readFileLink(env: AuthEnv, token: string): Promise<{ who: Identity; chat: string; id: string } | null> {
  if (!token) return null;
  const raw = await env.OAUTH_KV.get(FILE_KEY + tokenId(token));
  if (!raw) return null;
  const { u, n, k, f, exp } = JSON.parse(raw) as { u: string; n?: number; k: string; f: string; exp: number };
  if (Date.now() > exp) return null; // KV drops it a little after the TTL; the link stops at the TTL
  const dek = unwrapForToken(token, k);
  const file = openForToken(token, f, 'file-link');
  if (!dek || !file) return null;
  const { chat, id } = JSON.parse(file.toString('utf8')) as { chat: string; id: string };
  return { who: { userId: u, dek, slot: n ?? 1 }, chat, id };
}

// ---------- the browser ----------

export const SESSION_COOKIE = 'wa_session';
export const COOKIE_SECONDS = 14 * 86_400;
export const PAGE_SECONDS = 30 * 60;

export const sessionCookie = (value: string, maxAge: number) =>
  `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
