// Several WhatsApp numbers on one sign-in: the real Durable Object class, web calls and MCP endpoint, on node:sqlite.
// What matters most is that nothing meant for one number ever reads from, writes to or sends from another.
import { DatabaseSync } from 'node:sqlite';
import { createAccount } from '../src/account/vault.ts';
import { mintFileLink, mintSession, readFileLink } from '../src/account/auth.ts';
import { addNumber, anyLinked, MAX_NUMBERS, numbersOf } from '../src/account/numbers.ts';
import { WhatsAppStore } from '../src/whatsapp/whatsapp-do.ts';
import { accountAlerts } from '../src/whatsapp/health.ts';
import { pairApi } from '../src/web/pair-api.ts';
import { chatsApi } from '../src/web/chats-api.ts';
import { handleMcp } from '../src/mcp/server.ts';

let failed = 0;
const ok = (name: string, cond: unknown, got?: unknown) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) { failed++; if (got !== undefined) console.log(got); } };
const log = console.log; // the tools log a line per call; keep the output to the checks
console.log = (...a: any[]) => { if (!String(a[0]).startsWith('{"tool"')) log(...a); };

const objects = new Map<string, { o: any; dump: () => string }>();
const kv = new Map<string, string>();
const env: any = {
  WA_OWNER_PASSWORD: 'test-owner-password-123', TIMEZONE: 'Asia/Riyadh', ALLOW_SENDING: 'true', DEFAULT_COUNTRY_CODE: '966',
  OAUTH_KV: { put: async (k: string, v: string) => void kv.set(k, v), get: async (k: string) => kv.get(k) ?? null, delete: async (k: string) => void kv.delete(k) },
  OAUTH_PROVIDER: { listUserGrants: async () => ({ items: [] }) },
  WA: { idFromName: (n: string) => n, get: (n: string) => { if (!objects.has(n)) objects.set(n, make()); return objects.get(n)!.o; } },
};
function make() {
  let db = new DatabaseSync(':memory:');
  const fromDb = (rows: any[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v])));
  const cur = (rows: any[]) => ({ toArray: () => rows, one: () => rows[0], rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() });
  const sql = { exec(q: string, ...args: any[]) {
    if (!args.length && q.trim().split(';').filter((x) => x.trim()).length > 1) { db.exec(q); return cur([]); }
    const st = db.prepare(q), a = args.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x));
    return /^\s*(select|with|pragma)/i.test(q) ? cur(fromDb(st.all(...a) as any[])) : (st.run(...a), cur([]));
  } };
  const ctx: any = { blockConcurrencyWhile: (f: any) => f(), storage: { sql, transactionSync: (f: any) => f(), deleteAlarm: async () => {}, setAlarm: async () => {}, deleteAll: async () => { db = new DatabaseSync(':memory:'); } } };
  const o: any = new (WhatsAppStore as any)(ctx, env);
  o.ctx = ctx; o.env = env; // the test stand-in for DurableObject keeps neither
  return { o, dump: () => JSON.stringify(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'meta'`).all().length ? db.prepare('SELECT * FROM meta').all() : []) };
}

const made = await createAccount('x', 1000);
const who = { userId: 'owner', dek: made.dek };
const key = made.dek.toString('base64');
const main = env.WA.get('owner');
main.createAccount(made.record, 'Asia/Riyadh');
const token = await mintSession(env, who, 600);
const pair = async (path: string, body?: unknown) => {
  const r = await pairApi(new Request(`https://x.test${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined }), env, path.split('?')[0]);
  return { status: r.status, body: (await r.json()) as any };
};
const chats = async (path: string) => {
  const url = new URL(`https://x.test${path}`);
  const r = await chatsApi(new Request(url, { headers: { cookie: `wa_session=${token}`, 'x-wa': '1' } }), env, url);
  return { status: r.status, body: (await r.json()) as any };
};
const rpc = async (method: string, params: any) => {
  const r = await handleMcp(new Request('https://x.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env, { userId: 'owner', dek: key });
  return ((await r.json()) as any).result;
};
const call = async (name: string, args: any = {}) => { const r = await rpc('tools/call', { name, arguments: args }); return { text: r.content.map((c: any) => c.text ?? '').join('\n') as string, error: Boolean(r.isError) }; };
const tools = async () => (await rpc('tools/list', {})).tools as any[];
const instructions = async () => (await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } })).instructions as string;

// ---------- one number: nothing changes ----------
{
  const t = await tools();
  ok('one number: no tool mentions `number`', !t.some((x) => x.inputSchema.properties?.number) && !t.some((x) => x.name === 'whatsapp_numbers'));
  ok('one number: the instructions do not mention several', !(await instructions()).includes('WhatsApp numbers:'));
  ok('one number: results carry no number line', !(await call('link_status')).text.includes('[WhatsApp number'));
  const n = (await pair('/pair/numbers')).body;
  ok('one number: the dashboard gets one', n.numbers.length === 1 && n.numbers[0].slot === 1 && n.max === MAX_NUMBERS, n);
}

// ---------- adding ----------
const added = await pair('/pair/numbers/add', { label: '  Work "shop"\n ' });
ok('a number is added under a cleaned label', added.body.slot === 2 && (await numbersOf(env, who))[1].label === 'Work shop', added);
ok('it has its own object', objects.has('owner#2'));
ok('the same key opens it, another does not', Boolean(env.WA.get('owner#2').open(key)) && (() => { try { env.WA.get('owner#2').open(Buffer.alloc(32, 1).toString('base64')); return false; } catch { return true; } })());
ok('the label is not stored in the clear', !objects.get('owner')!.dump().includes('Work'), objects.get('owner')!.dump());
ok('labels never repeat, so a label means one number', await (async () => { const r = await pair('/pair/numbers/add', { label: 'work SHOP' }); const l = (await numbersOf(env, who)).find((x) => x.slot === r.body.slot)!.label; await pair('/pair/numbers/remove', { slot: r.body.slot }); return l === 'work SHOP 2'; })());
ok('rename', (await pair('/pair/numbers/rename', { slot: 2, label: 'Work' })).status === 200 && (await pair('/pair/numbers/rename', { slot: 1, label: 'Personal' })).status === 200 && (await numbersOf(env, who)).map((n) => n.label).join() === 'Personal,Work');
ok('an empty name and an unknown number are refused', (await pair('/pair/numbers/rename', { slot: 2, label: ' ' })).status === 400 && (await pair('/pair/numbers/rename', { slot: 9, label: 'x' })).status === 400);

// ---------- two linked numbers with the same customer, the same message id and the same note id ----------
const ALI = '966500000001@s.whatsapp.net', now = Math.floor(Date.now() / 1000);
const sent: Record<number, any[]> = { 1: [], 2: [] };
for (const slot of [1, 2]) {
  const o = env.WA.get(slot === 1 ? 'owner' : `owner#${slot}`), a = o.open(key), s = a.history();
  a.auth = { isPaired: () => true, clear: () => o.setMeta('paired', '0'), state: { creds: { me: { id: `96659999999${slot}:7@s.whatsapp.net`, lid: `55${slot}:7@lid` } } } };
  a.unlinkOnServer = async () => {};
  a.withSocket = async (fn: any) => fn({
    waitForMessage: async () => ({ attrs: {} }), refreshMediaConn: async () => ({}), groupMetadata: async () => ({ participants: [] }),
    relayMessage: async (jid: string, _m: any, x: any) => { sent[slot].push(jid); return x.messageId; },
  });
  o.setMeta('paired', '1'); o.setMeta('last_pull', String(Date.now()));
  s.setCustomNames([{ jid: ALI, name: slot === 1 ? 'Ali cousin' : 'Ali customer' }]);
  s.ingestMessages([{ key: { id: 'same', remoteJid: ALI, fromMe: false }, messageTimestamp: now - 60, message: { conversation: slot === 1 ? 'dinner tonight?' : 'where is my order?' } }]);
  s.addNote(ALI, slot === 1 ? 'buy a gift' : 'wants a refund', null);
}
ok('any linked number counts as linked', await anyLinked(env, 'owner'));

const t = await tools();
ok('every tool takes `number`', t.filter((x) => x.name !== 'whatsapp_numbers').every((x) => x.inputSchema.properties?.number), t.filter((x) => !x.inputSchema.properties?.number).map((x) => x.name));
ok('the instructions name both', /"Personal", "Work"/.test(await instructions()));
const list = (await call('whatsapp_numbers')).text;
ok('whatsapp_numbers lists each with its phone', list.includes('Personal (default for reads) | +966599999991') && list.includes('Work | +966599999992'), list);

const r1 = (await call('get_messages', { chat: 'Ali' })).text, r2 = (await call('get_messages', { chat: 'Ali', number: 'work' })).text;
ok('a read without `number` uses the first, and says so', r1.startsWith('[WhatsApp number: Personal]') && r1.includes('dinner tonight') && !r1.includes('order') && r1.includes('buy a gift'), r1);
ok('a read with `number` uses that one alone', r2.startsWith('[WhatsApp number: Work]') && r2.includes('where is my order') && !r2.includes('dinner') && r2.includes('refund'), r2);
const bad = await call('get_messages', { chat: 'Ali', number: 'Shop' });
ok('an unknown number is an error, not the default', bad.error && !bad.text.includes('dinner'), bad);

// each number's whats_new cursor is its own
const w1 = await call('whats_new'), w2 = await call('whats_new', { number: 'Work' });
const cur1 = /cursor "([^"]+)"/.exec(w1.text)?.[1], cur2 = /cursor "([^"]+)"/.exec(w2.text)?.[1];
ok('whats_new stays on its own number', w1.text.includes('dinner') && !w1.text.includes('order') && w2.text.includes('order') && !w2.text.includes('dinner'), [w1, w2]);
ok('a cursor works on its own number', (await call('whats_new', { cursor: cur1 })).text.includes('Nothing new') && (await call('whats_new', { cursor: cur2, number: 'Work' })).text.includes('Nothing new'), [cur1, cur2]);
ok('and is refused on another, not used to hide messages', (await call('whats_new', { cursor: cur2 })).error && (await call('whats_new', { cursor: cur1, number: 'Work' })).error);

// messages one number could not decrypt are that number's alone
env.WA.get('owner#2').setMeta('undecrypted', JSON.stringify({ n: 14, at: Date.now() }));
ok('the undecrypted warning shows on its own number only', (await call('list_chats', { number: 'Work' })).text.includes('14 messages') && !(await call('list_chats')).text.includes('decrypt'));
ok('on its own card and chat list only', (await pair('/pair/numbers')).body.numbers.map((n: any) => n.undecrypted?.n ?? 0).join() === '0,14' && (await chats('/api/chats?n=2')).body.undecrypted?.n === 14 && !(await chats('/api/chats')).body.undecrypted);
const und = accountAlerts([main.health(), env.WA.get('owner#2').health()], Date.now());
ok('and in the daily email, by place', und.length === 1 && und[0].title.includes('decrypted') && und[0].title.endsWith('number 2 of 2'), und);
env.WA.get('owner#2').setMeta('undecrypted', '');

// two calls at once must not swap numbers
const both = await Promise.all(Array.from({ length: 20 }, (_, i) => call('get_messages', { chat: 'Ali', number: i % 2 ? 'Work' : 'Personal' })));
ok('calls at the same time stay on their own number', both.every((r, i) => r.text.includes(i % 2 ? 'order' : 'dinner') && !r.text.includes(i % 2 ? 'dinner' : 'order')));
const batch = await handleMcp(new Request('https://x.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(['Personal', 'Work'].map((number, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_messages', arguments: { chat: 'Ali', number } } }))) }), env, { userId: 'owner', dek: key });
const rows = (await batch.json()) as any;
ok('nor in one batch request', Array.isArray(rows) && rows.every((x: any) => { const s = JSON.stringify(x.result); return s.includes(x.id ? 'order' : 'dinner') && !s.includes(x.id ? 'dinner' : 'order'); }), rows);

// ---------- acting ----------
const acts: [string, any][] = [['prepare_message', { chat: 'Ali', text: 'x' }], ['prepare_reaction', { chat: 'Ali', message_id: 'same', emoji: '👍' }], ['send_prepared', { draft_id: 'x' }], ['update_note', { id: 1, done: true }], ['relink', {}]];
for (const [name, args] of acts) { const r = await call(name, args); ok(`${name} without \`number\` does nothing`, r.error && r.text.startsWith('Nothing was done'), r); }
ok('so both are still linked and no note changed', main.isPaired() && env.WA.get('owner#2').isPaired() && !(await call('list_notes')).text.includes('[done]'));

const d = await call('prepare_message', { chat: 'Ali', text: 'on its way', number: 'Work' });
const id = /DRAFT (\w+)/.exec(d.text)?.[1] ?? '';
ok('a draft says which number it goes from', d.text.startsWith('[WhatsApp number: Work]') && Boolean(id), d);
ok('the other number cannot send it', (await call('send_prepared', { draft_id: id, number: 'Personal' })).error && !sent[1].length && !sent[2].length);
ok('its own number sends it', !(await call('send_prepared', { draft_id: id, number: 'Work' })).error && sent[2].length === 1 && !sent[1].length, sent);
await call('update_note', { id: 1, done: true, number: 'Work' });
ok('a note changes on its own number only', (await call('list_notes')).text.includes('buy a gift') && !(await call('list_notes', { number: 'Work' })).text.includes('refund'));

// ---------- files, the chat viewer, the dashboard ----------
const link = await readFileLink(env, await mintFileLink(env, { ...who, slot: 2 }, { chat: ALI, id: 'same' }));
ok('a file link remembers its number', link?.who.slot === 2);
const c2 = await chats('/api/chats?n=2');
ok('the chat viewer shows the number asked for, and lists them all', c2.body.chats.length === 1 && c2.body.chats[0].name === 'Ali customer' && c2.body.numbers.length === 2, c2);
ok('and the main one without asking', (await chats('/api/chats')).body.chats[0].name === 'Ali cousin');
for (const n of ['0', '-1', '2x', '1.5', 'owner']) ok(`?n=${n} is refused`, (await chats(`/api/chats?n=${n}`)).status === 400 && (await pair(`/pair/status?n=${n}`)).status === 400);
ok('a number that does not exist opens nothing', (await pair('/pair/status?n=7')).status === 403 && (await chats('/api/chats?n=7')).status === 500);
const cards = (await pair('/pair/numbers')).body.numbers;
ok('the dashboard has a card per number (the sent message is stored on Work alone)', cards.map((c: any) => `${c.label} ${c.phone} ${c.messages}`).join() === 'Personal +966599999991 1,Work +966599999992 2', cards);
await pair('/pair/relink?n=2', {});
ok('unlinking one leaves the other linked', main.isPaired() && !env.WA.get('owner#2').isPaired());

// ---------- the daily check ----------
const T = Date.now(), good = { paired: true, lastPull: T, lastFail: null }, never = { paired: false, lastPull: 0, lastFail: null };
ok('one number: the alert reads as before', accountAlerts([never], T)[0].title === 'WhatsApp is not linked');
ok('an extra number never linked is quiet', accountAlerts([good, never], T).length === 0);
const drop = accountAlerts([good, { paired: false, lastPull: T - 1000, lastFail: null }], T);
ok('an extra number WhatsApp dropped is reported, by place', drop.length === 1 && drop[0].title.endsWith('number 2 of 2'), drop);

// ---------- removing ----------
ok('the main number cannot be removed on its own', (await pair('/pair/numbers/remove', { slot: 1 })).status === 400 && (await numbersOf(env, who)).length === 2);
await env.WA.get('owner#2').open(key).destroy();
ok('a removal that was cut short can be finished', (await pair('/pair/numbers/remove', { slot: 2 })).status === 200 && (await numbersOf(env, who)).length === 1);
ok('the main number is untouched', (await call('get_messages', { chat: 'Ali' })).text.includes('dinner'));
const orig = env.WA.get('owner#2').createAccount;
env.WA.get('owner#2').createAccount = () => { throw new Error('storage'); };
ok('a failed add leaves nothing on the list', (await addNumber(env, who, 'X').then(() => false, () => true)) && (await numbersOf(env, who)).length === 1);
env.WA.get('owner#2').createAccount = orig;
for (let i = 1; i < MAX_NUMBERS; i++) await addNumber(env, who, `N${i}`);
ok('there is a cap', 'error' in (await addNumber(env, who, 'one more')) && (await numbersOf(env, who)).length === MAX_NUMBERS);
await pair('/pair/delete', {});
ok('deleting the account erases every number', [...objects.values()].every(({ o }) => o.account().record === null));

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
