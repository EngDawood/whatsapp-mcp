// Sending: the real Account, Store and MCP tools, with a fake WhatsApp socket and a fake network.
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { proto } from '@whiskeysockets/baileys';
import { initSchema, Store } from '../src/store/store.ts';
import { DRAFT_MS } from '../src/store/outbox.ts';
import { createAccount, Vault } from '../src/account/vault.ts';
import { sendLimitOf } from '../src/account/limits.ts';
import { Account } from '../src/whatsapp/account.ts';
import { decryptMedia } from '../src/whatsapp/media.ts';
import { isEmoji, publicUrl } from '../src/whatsapp/send.ts';
import { buildServer } from '../src/mcp/server.ts';
import { History } from '../src/history/history.ts';

let failed = 0;
const ok = (name: string, cond: unknown, got?: unknown) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) { failed++; if (got !== undefined) console.log(got); } };

const ALI = '966500000001@s.whatsapp.net', SARA = '966500000002@s.whatsapp.net', GROUP = '1203630000@g.us';
const now = Math.floor(Date.now() / 1000);
const dek = (await createAccount('x', 1000)).dek;

async function setup(over: Record<string, string> = {}) {
  const db = new DatabaseSync(':memory:');
  const fromDb = (rows: any[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v])));
  const toDb = (a: any[]) => a.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x));
  const cur = (rows: any[]) => ({ toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() });
  const sql: any = { exec(q: string, ...args: any[]) {
    if (!args.length && q.trim().split(';').filter((x) => x.trim()).length > 1) { db.exec(q); return cur([]); }
    const st = db.prepare(q);
    return /^\s*(select|with|pragma)/i.test(q) ? cur(fromDb(st.all(...toDb(args)) as any[])) : (st.run(...toDb(args)), cur([]));
  } };
  initSchema(sql);
  const store = new Store(sql, (fn) => fn(), new Vault(dek));
  store.upsertChatNames([{ id: GROUP, subject: 'Family' }]);
  store.setCustomNames([{ jid: ALI, name: 'Ali' }]);
  const M = (id: string, chat: string, body: string, fromMe = false, participant?: string) =>
    ({ key: { id, remoteJid: chat, fromMe, ...(participant ? { participant } : {}) }, messageTimestamp: now - 100, message: { conversation: body } }) as any;
  store.ingestMessages([M('a1', ALI, 'is it ready?'), M('a2', ALI, 'soon', true), M('g1', GROUP, 'dinner?', false, SARA)]);
  const env: any = { WA_OWNER_PASSWORD: 'x', ALLOW_SENDING: 'true', DEFAULT_COUNTRY_CODE: '966', ...over };
  const notes: string[] = [];
  const auth: any = { isPaired: () => true, state: { creds: { me: { id: '966599999999:7@s.whatsapp.net', lid: '555:7@lid' } } } };
  const account = new Account({ ctx: {}, env, meta: () => '1', setMeta() {}, note: (m: string) => notes.push(m), forget() {} } as any, auth, store);
  const wa = { relayed: [] as { jid: string; message: any; id: string }[], ack: { attrs: {} } as any, connect: true, relayError: null as Error | null };
  (account as any).withSocket = async (fn: any) => {
    if (!wa.connect) throw new Error('could not connect to WhatsApp');
    return fn({
      // a connection that breaks while sending never brings an answer
      waitForMessage: () => (wa.relayError ? new Promise(() => {}) : Promise.resolve(wa.ack)),
      relayMessage: async (jid: string, message: any, o: any) => { if (wa.relayError) throw wa.relayError; wa.relayed.push({ jid, message, id: o.messageId }); return o.messageId; },
      refreshMediaConn: async () => ({ hosts: [{ hostname: 'up.whatsapp.net' }], auth: 'a b' }),
      groupMetadata: async () => ({ addressingMode: 'lid', participants: [{ id: '777@lid', phoneNumber: SARA }] }),
    });
  };
  const live: any = { isPaired: () => true, pullIfStale: () => null, lastPull: () => Date.now() };
  const server = buildServer(new History(store as any, live, 'UTC', { countryCode: '966' }), store as any, account as any, env, 'https://x');
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: any) => { const r: any = await client.callTool({ name, arguments: args }); return { text: r.content[0].text as string, error: Boolean(r.isError) }; };
  const draft = async (args: any, tool = 'prepare_message') => { const r = await call(tool, args); return { ...r, id: /DRAFT (\w+)/.exec(r.text)?.[1] ?? '' }; };
  return { sql, store, account, wa, client, call, draft, notes };
}

// ---------- off by default ----------
{
  ok('sending is off unless asked for', sendLimitOf({ WA_OWNER_PASSWORD: 'x' } as any) === 0 && sendLimitOf({ WA_OWNER_PASSWORD: 'x', ALLOW_SENDING: 'false' } as any) === 0);
  ok('sending is single-user only', sendLimitOf({ OPEN_SIGNUP: 'true', ALLOW_SENDING: 'true' } as any) === 0);
  const s = await setup({ ALLOW_SENDING: 'false' });
  const tools = (await s.client.listTools()).tools.map((t) => t.name);
  ok('off: no sending tools', !tools.some((t) => /prepare|send/.test(t)), tools);
  ok('off: the instructions still say it cannot send', s.client.getInstructions()!.includes('it cannot send anything'));
  ok('off: messages read as before, without ids', !(await s.call('get_messages', { chat: ALI })).text.includes('(id:'));
  ok('off: the account refuses too', !(await s.account.prepareSend({ chat: ALI, text: 'x' })).ok && !(await s.account.sendDraft('x')).ok);
}

// ---------- text ----------
{
  const s = await setup();
  ok('on: messages show ids to answer', (await s.call('get_messages', { chat: ALI })).text.includes('is it ready? (id: a1)'));
  const d = await s.draft({ chat: 'Ali', text: 'Yes, today' });
  ok('a draft shows who and what', /To: Ali \(.*500000001/.test(d.text.replace(/[ -]/g, (c) => (c === '-' ? '' : c)).replace(/(\d) (?=\d)/g, '$1')) && d.text.includes('Yes, today'), d.text);
  ok('a draft sends nothing', s.wa.relayed.length === 0);
  const r = await s.call('send_prepared', { draft_id: d.id });
  ok('sending relays the text to that chat', !r.error && s.wa.relayed[0]?.jid === ALI && s.wa.relayed[0].message.extendedTextMessage.text === 'Yes, today', r);
  const last = s.store.getMessages({ chat: ALI, limit: 1 })[0];
  ok('the sent message is stored as mine', last.body === 'Yes, today' && last.from_me === 1);
  ok('a sent draft cannot be sent again', (await s.call('send_prepared', { draft_id: d.id })).error && s.wa.relayed.length === 1);
  const again = s.store.sentMessage({ id: s.wa.relayed[0].id, remoteJid: ALI });
  ok('a phone that missed it can get it again', again && proto.Message.decode(again).extendedTextMessage?.text === 'Yes, today');
  ok('but not from another chat', s.store.sentMessage({ id: s.wa.relayed[0].id, remoteJid: SARA }) === null);
  const raw = s.sql.exec(`SELECT * FROM outbox`).toArray()[0];
  ok('the outbox is sealed', !Buffer.from(raw.data).includes('Yes, today') && !JSON.stringify({ ...raw, data: 0 }).includes('96650'));
  ok('the log has no content', !s.notes.join().match(/Yes|9665/), s.notes);
}

// ---------- who can be written to ----------
{
  const s = await setup();
  ok('a number with no chat is refused', (await s.draft({ chat: '+966 50 000 0009', text: 'hi' })).error);
  ok('a jid with no chat is refused', (await s.draft({ chat: '966500000009@s.whatsapp.net', text: 'hi' })).error);
  ok('status and channels are refused', (await s.draft({ chat: 'status@broadcast', text: 'hi' })).error && (await s.draft({ chat: '1@newsletter', text: 'hi' })).error);
  ok('an empty message is refused', (await s.draft({ chat: ALI, text: '  ' })).error);
  ok('a group is flagged as one', (await s.draft({ chat: 'Family', text: 'hi' })).text.includes('[GROUP'));
}

// ---------- replies and reactions ----------
{
  const s = await setup();
  let d = await s.draft({ chat: ALI, text: 'Yes', reply_to: 'a1' });
  await s.call('send_prepared', { draft_id: d.id });
  const ci = s.wa.relayed[0].message.extendedTextMessage.contextInfo;
  ok('a reply quotes the message', d.text.includes('Replying to: "is it ready?"') && ci.stanzaId === 'a1' && ci.participant === ALI && ci.quotedMessage.conversation === 'is it ready?', ci);
  d = await s.draft({ chat: GROUP, text: 'Yes', reply_to: 'g1' });
  await s.call('send_prepared', { draft_id: d.id });
  ok('in a group the author is named by the id the group uses', s.wa.relayed[1].message.extendedTextMessage.contextInfo.participant === '777@lid');
  ok('a reply to an unknown message is refused', (await s.draft({ chat: ALI, text: 'Yes', reply_to: 'nope' })).error);
  s.store.setTranscript(ALI, 'a1', 'private words');
  ok("a transcript never leaves in a quote", s.store.target(ALI, 'a1')!.said === 'is it ready?');

  d = await s.draft({ chat: GROUP, message_id: 'g1', emoji: '👍🏽' }, 'prepare_reaction');
  await s.call('send_prepared', { draft_id: d.id });
  const rm = s.wa.relayed[2].message.reactionMessage;
  ok('a reaction names its message', rm.text === '👍🏽' && rm.key.id === 'g1' && rm.key.participant === '777@lid', rm);
  d = await s.draft({ chat: ALI, message_id: 'a1', emoji: '🙏' }, 'prepare_reaction');
  await s.call('send_prepared', { draft_id: d.id });
  ok('a sent reaction shows in the chat', s.store.getMessages({ chat: ALI, limit: 5 }).some((m) => m.body.startsWith('[reacted 🙏')));
  ok('words are not a reaction', (await s.draft({ chat: ALI, message_id: 'a1', emoji: 'ok' }, 'prepare_reaction')).error);
  ok('emoji of every shape', ['👍', '❤️', '🇸🇦', '👨‍👩‍👧', '1️⃣', ''].every(isEmoji) && !['a', '👍 hi', '5'].some(isEmoji));
}

// ---------- when it goes wrong ----------
{
  const s = await setup({ SEND_DAILY_LIMIT: '3' });
  const d = await s.draft({ chat: ALI, text: 'one' });
  s.wa.connect = false;
  const r = await s.call('send_prepared', { draft_id: d.id });
  ok('no connection: nothing went out, and the draft is still good', r.error && r.text.includes('still good') && s.store.outbox.tried() === 0, r);
  s.wa.connect = true;
  ok('the same draft then sends', !(await s.call('send_prepared', { draft_id: d.id })).error);
  s.wa.ack = undefined;
  const d2 = await s.draft({ chat: ALI, text: 'two' });
  const r2 = await s.call('send_prepared', { draft_id: d2.id });
  ok('no answer: says it may have been sent', r2.error && r2.text.includes('may or may not'), r2);
  ok('and it is not sent twice', (await s.call('send_prepared', { draft_id: d2.id })).text.includes('may or may not') && s.wa.relayed.length === 2);
  s.wa.ack = { attrs: { error: '463' } };
  const d3 = await s.draft({ chat: ALI, text: 'three' }), d4 = await s.draft({ chat: ALI, text: 'four' });
  const r3 = await s.call('send_prepared', { draft_id: d3.id });
  ok('a refusal is reported and not stored', r3.error && r3.text.includes('463') && !s.store.getMessages({ chat: ALI, limit: 9 }).some((m) => m.body === 'three'), r3);
  s.wa.ack = { attrs: {} };
  ok('the limit holds for a draft made before it was reached', (await s.call('send_prepared', { draft_id: d4.id })).text.includes('limit') && s.wa.relayed.length === 3);
  ok('and for new drafts', (await s.draft({ chat: ALI, text: 'five' })).text.includes('limit'));
}
{
  const s = await setup();
  const d = await s.draft({ chat: ALI, text: 'old' });
  s.sql.exec(`UPDATE outbox SET created = ?`, Date.now() - DRAFT_MS - 1000);
  ok('an old draft is refused', (await s.call('send_prepared', { draft_id: d.id })).text.includes('too old') && !s.wa.relayed.length);
  const d2 = await s.draft({ chat: ALI, text: 'twice' });
  const both = await Promise.all([s.account.sendDraft(d2.id), s.account.sendDraft(d2.id)]);
  ok('two calls at once send once', both.filter((r) => r.ok).length === 1 && s.wa.relayed.length === 1, both);
  s.wa.relayError = new Error('socket closed');
  const d3 = await s.draft({ chat: ALI, text: 'cut' });
  ok('cut off while sending: not offered again', (await s.call('send_prepared', { draft_id: d3.id })).text.includes('may or may not'));
}

// ---------- files ----------
{
  const s = await setup();
  const real = globalThis.fetch;
  const png = new Uint8Array(5000).fill(7); png.set([0x89, 0x50, 0x4e, 0x47]);
  const pdf = new TextEncoder().encode('%PDF-1.4 invoice');
  const files: Record<string, () => Response> = {
    'https://f.example/a.png': () => new Response(png, { headers: { 'content-type': 'application/octet-stream' } }),
    'https://f.example/%D9%81%D8%A7%D8%AA%D9%88%D8%B1%D8%A9.pdf': () => new Response(pdf),
    'https://f.example/page': () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    'https://f.example/big': () => new Response('x', { headers: { 'content-length': String(17 * 1024 * 1024) } }),
    'https://f.example/away': () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/x' } }),
  };
  const uploads: { url: string; body: Uint8Array }[] = [];
  globalThis.fetch = (async (u: any, o: any) => {
    const url = String(u);
    if (url.startsWith('https://up.whatsapp.net/')) { uploads.push({ url, body: o.body }); return Response.json({ url: 'https://mmg.whatsapp.net/v/x', direct_path: '/v/x' }); }
    return files[url]?.() ?? new Response(null, { status: 404 });
  }) as any;
  try {
    let d = await s.draft({ chat: ALI, file_url: 'https://f.example/a.png', text: 'the photo' });
    ok('a picture is drafted as a photo', d.text.includes('image/png, 5 KB, sent as a photo') && d.text.includes('Caption:\nthe photo') && !uploads.length, d.text);
    let r = await s.call('send_prepared', { draft_id: d.id });
    const im = s.wa.relayed[0]?.message.imageMessage;
    ok('and sent as one with its caption', !r.error && im?.caption === 'the photo' && im.directPath === '/v/x' && uploads[0].url.includes('/mms/image/') && uploads[0].url.includes('auth=a%20b'), r);
    const back = await decryptMedia(uploads[0].body, im.mediaKey, 'image');
    ok('the upload opens with the key in the message', back && Buffer.compare(back, png) === 0);
    ok('the stored copy can be fetched later', s.store.getMessages({ chat: ALI, limit: 1 })[0].media === true);
    d = await s.draft({ chat: ALI, file_url: 'https://f.example/%D9%81%D8%A7%D8%AA%D9%88%D8%B1%D8%A9.pdf' });
    r = await s.call('send_prepared', { draft_id: d.id });
    const doc = s.wa.relayed[1]?.message.documentMessage;
    ok('a PDF goes as a document, Arabic name kept', doc?.fileName === 'فاتورة.pdf' && doc.mimetype === 'application/pdf', r);
    d = await s.draft({ chat: ALI, file_url: 'https://f.example/a.png' });
    files['https://f.example/a.png'] = () => new Response(pdf);
    r = await s.call('send_prepared', { draft_id: d.id });
    ok('a file swapped after the draft is not sent', r.error && r.text.includes('changed') && s.wa.relayed.length === 2, r);
    for (const [what, link] of [['a web page', 'page'], ['a file over the limit', 'big'], ['a redirect to a private address', 'away'], ['a missing file', 'none']])
      ok(`${what} is refused`, (await s.draft({ chat: ALI, file_url: `https://f.example/${link}` })).error);
  } finally { globalThis.fetch = real; }
  ok('only public https links', publicUrl('https://a.example/x') && !['http://a.example', 'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://localhost/', 'https://u:p@a.example/', 'file:///etc/passwd'].some((u) => publicUrl(u)));
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
