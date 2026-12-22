// Linking and pulls: the phone-code path, what counts as linked, when a pull has caught up, expired media, scopes.
import { pbkdf2Sync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { proto } from '@whiskeysockets/baileys';
import { pbkdf2 } from '../src/platform/polyfills.ts';
import { Arrivals, UNDECRYPTED_WARN } from '../src/whatsapp/arrivals.ts';
import { sqliteAuthState } from '../src/whatsapp/auth-state.ts';
import { Account } from '../src/whatsapp/account.ts';
import { downloadMedia } from '../src/whatsapp/media.ts';
import { completeOauth } from '../src/web/pair-api.ts';
import { createAccount, Vault } from '../src/account/vault.ts';

let failed = 0;
const check = (name: string, ok: unknown, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(detail)}`); if (!ok) failed++; };

// WhatsApp's pairing key needs 131,072 PBKDF2 rounds; Workers refuse more than 100,000
{
  const pass = Buffer.from('ABCD1234'), salt = Buffer.alloc(32, 7), rounds = 2 << 16;
  const want = pbkdf2Sync(pass, salt, rounds, 32, 'sha256').toString('hex');
  const key = await crypto.subtle.importKey('raw', pass, { name: 'PBKDF2' }, false, ['deriveBits']);
  const got = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: rounds, hash: 'SHA-256' }, key, 256);
  check('the pairing key is standard PBKDF2, through crypto.subtle', Buffer.from(got).toString('hex') === want);
  check('more than one block, cut to length', Buffer.from(pbkdf2(pass, salt, 3, 'SHA-256', 400)).equals(pbkdf2Sync(pass, salt, 3, 50, 'sha256')));
}

// what counts as linked
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE auth (k TEXT PRIMARY KEY, data BLOB NOT NULL)');
const sql: any = { exec(q: string, ...a: any[]) {
  const st = db.prepare(q);
  if (/^select/i.test(q)) return { toArray: () => st.all(...a) };
  st.run(...a);
  return { toArray: () => [] };
} };
const auth = sqliteAuthState(sql, new Vault((await createAccount('x', 1000)).dek));
const creds: any = auth.state.creds;
const me = { id: '966500000001@s.whatsapp.net', name: '~' };
check('no phone at first', !auth.isPaired());
Object.assign(creds, { me, pairingCode: 'ABCD1234' });
check('asking for a code is not being linked', !auth.isPaired());
creds.account = {};
check('a finished link is', auth.isPaired());
delete creds.account; delete creds.pairingCode;
check('and so is an older link, with no code pending', auth.isPaired());

// asking for a code: leftovers cleared, one retry, only once a QR would show
{
  const account: any = new Account({ ctx: {}, env: {}, meta: () => null, setMeta() {}, note() {}, forget() {} } as any, auth, {} as any);
  account.startPairing = async () => {};
  let asked = 0, ended = 0, fail = 1;
  const offer = () => {
    account.sock = {
      end: () => { ended++; setTimeout(offer, 10); },
      requestPairingCode: async (n: string) => {
        asked++;
        Object.assign(creds, { me: { id: `${n}@s.whatsapp.net` }, pairingCode: 'x' }); // as Baileys does, before it can fail
        if (fail-- > 0) throw new Error('Connection Closed');
        return 'WXYZ5678';
      },
    };
    account.qr = 'qr';
  };
  Object.assign(creds, { me, pairingCode: 'OLD' });
  offer();
  const code = await account.requestPairingCode('+966 50 000 0001');
  check('a dropped request is retried with a clean start', code === 'WXYZ5678' && asked === 2 && ended === 2, { code, asked, ended });
  fail = 9;
  const err = await account.requestPairingCode('966500000001').then(() => '', (e: any) => e.message);
  check('after two tries it gives the reason and leaves nothing behind', err === 'Connection Closed' && !creds.me && !auth.isPaired(), err);
  check('a number too short is refused before asking', /country code/.test(await account.requestPairingCode('12345').then(() => '', (e: any) => e.message)));
}

// when a pull has caught up, and what it couldn't read
{
  const T = 1_800_000_000_000, S = T / 1000;
  const m = (id: string, ts: number) => ({ key: { id, remoteJid: 'a' }, messageTimestamp: ts }) as any;
  const sealed = (id: string, why = 'Bad MAC', chat = 'a') => ({ key: { id, remoteJid: chat }, messageTimestamp: S, messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT, messageStubParameters: [why] }) as any;
  const a = new Arrivals();
  a.see([m('1', S)], T);
  check('live messages alone are not caught up', !a.caughtUp(T + 60_000));
  a.backlogDelivered(T + 1000);
  check('nor right after the backlog', !a.caughtUp(T + 2000));
  check('but a few seconds later they are', a.caughtUp(T + 5000));
  const old = new Arrivals();
  old.backlogDelivered(T); old.see([m('1', S - 3600)], T);
  check('old messages are still backlog', !old.caughtUp(T + 60_000));

  const b = new Arrivals();
  const ids = Array.from({ length: UNDECRYPTED_WARN }, (_, i) => `x${i}`);
  b.see([...ids.map((i) => sealed(i)), sealed('ad', 'Message absent from node'), sealed('st', 'Bad MAC', 'status@broadcast')], T);
  check('enough unreadable messages mean a broken link; ads and statuses do not count', b.undecrypted === UNDECRYPTED_WARN && b.verdict() === 'broken', b.undecrypted);
  b.see(ids.map((i) => m(i, S)), T);
  check('ones that open on a second delivery are forgiven', b.undecrypted === 0 && b.verdict() === 'fine');
  check('a quiet pull changes nothing', new Arrivals().verdict() === null);
}

// a 403 means the link ran out, so the phone is asked for the file again
{
  const real = globalThis.fetch;
  const status = async (n: number) => {
    globalThis.fetch = (async () => new Response(null, { status: n })) as any;
    const r = await downloadMedia({ k: 'image', key: 'AA==', path: '/v/x', rk: { remoteJid: 'a', fromMe: false } }, 1000);
    return !r.ok && r.expired;
  };
  try { check('403, 404 and 410 are expired; 500 is not', (await status(403)) && (await status(404)) && (await status(410)) && !(await status(500))); }
  finally { globalThis.fetch = real; }
}

// ChatGPT asks for offline_access and wants to see it granted
{
  let scope: string[] = [];
  const env: any = { OAUTH_PROVIDER: { completeAuthorization: async (o: any) => { scope = o.scope; return { redirectTo: 'x' }; } } };
  const who: any = { userId: 'owner', dek: Buffer.alloc(32) };
  await completeOauth(env, { scope: ['offline_access', 'admin'] }, who);
  check('offline_access is granted when asked for, and nothing else is', scope.join() === 'whatsapp,offline_access', scope);
  await completeOauth(env, {}, who);
  check('and not otherwise', scope.join() === 'whatsapp', scope);
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
