/**
 * Message store: schema, ingest from Baileys events, and the queries the MCP tools use.
 *
 * Everything sensitive is sealed with the user's Vault before it reaches SQLite. What stays readable is
 * only what the database needs to do its job: timestamps, who-sent-it as an opaque id, and message types.
 * Phone numbers and chat ids are replaced by pseudonyms (Vault.pid), so SQL can still group and join on them,
 * and the real values live inside sealed blobs. Names are therefore resolved here, in memory, from a decrypted
 * snapshot of the small tables, and search decrypts and scans (see search()).
 */
import { RpcTarget } from 'cloudflare:workers';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { translate, type MediaKind, type MediaRef, type Quote, type ReactEvent, type MessageEvent } from '../whatsapp/translate.js';
import type { proto } from '@whiskeysockets/baileys';
import type { Vault } from '../account/vault.js';
import { Names, isPlaceholder, type ChatRec, type ContactRec, type Name, type NameSources } from './names.js';
import { Outbox, createOutbox, type Target } from './outbox.js';
import { SearchIndex, core, fold, needsOf, words } from './search-index.js';

// What each kind of blob is bound to, so one can't be swapped for another. Also taken: 'a' (auth-state.ts), 's' (outbox.ts), 'w' (number labels, account.ts).
const MSG = 'm', CHAT = 'c', CONTACT = 'k', NAME = 'n', ALIAS = 'l', NOTE = 'o';

interface MsgBlob { b: string; p?: string; s?: string; m?: MediaRef; t?: string; q?: Quote } // body, push name, sender jid, media, transcript, quoted
interface NoteBlob { j: string | null; t: string } // the chat it is about (if any), the text

/** A note the agent saved: something to remember about a customer, maybe with a day to be reminded on. */
export interface Note { id: number; jid: string | null; name: string | null; text: string; created: number; due: number | null; done: boolean }

export type { MediaKind, MediaRef } from '../whatsapp/translate.js';

const TABLES = ['messages', 'chats', 'contacts', 'custom_names', 'alias', 'auth'] as const;

function createTables(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT NOT NULL, chat TEXT NOT NULL, ts INTEGER NOT NULL, from_me INTEGER NOT NULL,
      sender TEXT, type TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (chat, id)
    );
    CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages (chat, ts);
    CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
    CREATE TABLE IF NOT EXISTS chats (cid TEXT PRIMARY KEY, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS contacts (cid TEXT PRIMARY KEY, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS custom_names (cid TEXT PRIMARY KEY, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS alias (cid TEXT PRIMARY KEY, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS auth (k TEXT PRIMARY KEY, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT, created INTEGER NOT NULL, due INTEGER,
      done INTEGER NOT NULL DEFAULT 0, data BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notes_chat ON notes (chat);
  `);
  createOutbox(sql);
  createDerived(sql);
}

/**
 * Small tables kept in step with messages, so common questions don't scan every message. Reads are cheap on
 * Durable Objects but not free, and a scan of a big history on every status check adds up.
 *
 * chat_stats: how many messages each chat has and when the latest is. Triggers keep it right whatever path
 * writes a message (insert, delete, a chat merged into another), at one extra row written per message.
 *
 * lid_senders: senders stored under a WhatsApp "lid" (an id with no phone number). When WhatsApp later says
 * which number a lid is, only these need rewriting; for everyone else there is nothing to look for.
 * It may hold ids that aren't lids (the first fill can't tell them apart); that only costs a lookup.
 */
function createDerived(sql: SqlStorage) {
  const fresh = !tableExists(sql, 'chat_stats');
  sql.exec(`
    CREATE TABLE IF NOT EXISTS chat_stats (chat TEXT PRIMARY KEY, n INTEGER NOT NULL, last INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS lid_senders (sender TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS search_blocks (blk INTEGER PRIMARY KEY, chat TEXT NOT NULL, start INTEGER NOT NULL, last INTEGER NOT NULL, n INTEGER NOT NULL, bloom BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS search_blocks_chat ON search_blocks (chat, start);
    CREATE TRIGGER IF NOT EXISTS chat_stats_ai AFTER INSERT ON messages BEGIN
      INSERT INTO chat_stats (chat, n, last) VALUES (new.chat, 1, new.ts)
        ON CONFLICT (chat) DO UPDATE SET n = n + 1, last = MAX(last, excluded.last);
    END;
    CREATE TRIGGER IF NOT EXISTS chat_stats_ad AFTER DELETE ON messages BEGIN
      UPDATE chat_stats SET n = n - 1, last = COALESCE((SELECT MAX(ts) FROM messages WHERE chat = old.chat), 0) WHERE chat = old.chat;
      DELETE FROM chat_stats WHERE chat = old.chat AND n <= 0;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_stats_au AFTER UPDATE OF chat, ts ON messages
      WHEN old.chat IS NOT new.chat OR old.ts IS NOT new.ts BEGIN
      UPDATE chat_stats SET n = n - 1, last = COALESCE((SELECT MAX(ts) FROM messages WHERE chat = old.chat), 0) WHERE chat = old.chat;
      DELETE FROM chat_stats WHERE chat = old.chat AND n <= 0;
      INSERT INTO chat_stats (chat, n, last) VALUES (new.chat, 1, new.ts)
        ON CONFLICT (chat) DO UPDATE SET n = n + 1, last = MAX(last, excluded.last);
    END;
  `);
  if (fresh) fillDerived(sql); // a store from before these tables: one scan, once
}

/** Build the derived tables from the messages already stored. */
function fillDerived(sql: SqlStorage) {
  sql.exec(`DELETE FROM chat_stats`);
  sql.exec(`INSERT INTO chat_stats (chat, n, last) SELECT chat, COUNT(*), MAX(ts) FROM messages GROUP BY chat`);
  sql.exec(`INSERT OR IGNORE INTO lid_senders (sender) SELECT DISTINCT sender FROM messages WHERE sender IS NOT NULL AND sender != 'me'`);
}

/** Rows a write statement changed. The cursor is drained first, since a Durable Object counts as it goes. */
const written = (c: SqlStorageCursor<any>) => { c.toArray(); return c.rowsWritten; };

const tableExists = (sql: SqlStorage, name: string) => sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, name).toArray().length > 0;

/** Has anything ever been stored here? Asking writes nothing, so an object that only gets asked stays free. */
export const hasSchema = (sql: SqlStorage) => tableExists(sql, 'account');

/**
 * Tables but no account, no messages and no linked phone: what an earlier version left behind for every person
 * who tried to sign up while the service was full. Safe to erase. A plaintext store from the first release has
 * no account record yet but does have messages, so it never counts.
 */
export function isLeftover(sql: SqlStorage): boolean {
  if (!hasSchema(sql) || sql.exec(`SELECT 1 FROM account WHERE k = 'record'`).toArray().length) return false;
  if (sql.exec(`SELECT 1 FROM meta WHERE k = 'paired' AND v = '1'`).toArray().length) return false;
  for (const t of ['messages', 'legacy_messages']) if (tableExists(sql, t) && sql.exec(`SELECT 1 FROM ${t} LIMIT 1`).toArray().length) return false;
  return true;
}

/** The first release stored everything in plaintext, with a `body` column. */
export function isLegacy(sql: SqlStorage): boolean {
  const row = sql.exec<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'`).toArray()[0];
  return Boolean(row && /\bbody\b/.test(row.sql));
}

/** Tables that need no key. A plaintext database from the first release is left alone until there is a key to encrypt it with. */
export function initSchema(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS account (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  if (!isLegacy(sql)) createTables(sql);
  sql.exec(`DELETE FROM meta WHERE k LIKE 'google_%'`);
}

/** Encrypt a plaintext database in place, all or nothing. Needs the key, so it runs at the first sign-in after an upgrade. */
export function migrateLegacy(sql: SqlStorage, vault: Vault, tx: <T>(fn: () => T) => T) {
  tx(() => {
    sql.exec(`DROP TRIGGER IF EXISTS messages_ai; DROP TRIGGER IF EXISTS messages_ad; DROP TRIGGER IF EXISTS messages_au;`);
    sql.exec(`DROP TABLE IF EXISTS messages_fts`);
    sql.exec(`DROP INDEX IF EXISTS messages_chat_ts; DROP INDEX IF EXISTS messages_ts;`); // index names outlive a table rename
    for (const t of TABLES) if (tableExists(sql, t)) sql.exec(`ALTER TABLE ${t} RENAME TO legacy_${t}`);
    // an earlier version synced names from Google; those names are ordinary custom names now
    if (tableExists(sql, 'google_contacts') && !tableExists(sql, 'legacy_custom_names')) sql.exec(`ALTER TABLE google_contacts RENAME TO legacy_custom_names`);
    createTables(sql);

    const pid = (j: string) => vault.pid('jid', j);
    const lastPush = new Map<string, { p: string; ts: number }>();
    const chatJids = new Set<string>();
    for (let after = -1; ; ) {
      const rows = sql.exec<any>(
        `SELECT rowid AS rid, id, chat, ts, from_me, sender, push_name, type, body FROM legacy_messages WHERE rowid > ? ORDER BY rowid LIMIT 2000`, after,
      ).toArray();
      if (!rows.length) break;
      for (const r of rows) {
        const blob: MsgBlob = { b: r.body };
        if (r.push_name) blob.p = r.push_name;
        if (r.sender && r.sender !== 'me') blob.s = r.sender;
        sql.exec(
          `INSERT OR IGNORE INTO messages (id, chat, ts, from_me, sender, type, data) VALUES (?,?,?,?,?,?,?)`,
          r.id, pid(r.chat), r.ts, r.from_me, r.sender === 'me' ? 'me' : r.sender ? pid(r.sender) : null, r.type, vault.seal(blob, MSG),
        );
        chatJids.add(r.chat);
        if (!r.from_me && r.push_name && (lastPush.get(r.chat)?.ts ?? -1) <= r.ts) lastPush.set(r.chat, { p: r.push_name, ts: r.ts });
      }
      after = rows[rows.length - 1].rid;
    }
    fillDerived(sql);

    const seen = new Set<string>();
    if (tableExists(sql, 'legacy_chats')) {
      for (const c of sql.exec<any>(`SELECT jid, name, is_group FROM legacy_chats`).toArray()) {
        seen.add(c.jid);
        const rec: ChatRec = { jid: c.jid, name: c.name, group: c.is_group ? 1 : 0 };
        const lp = lastPush.get(c.jid);
        if (lp) { rec.push = lp.p; rec.pushTs = lp.ts; }
        sql.exec(`INSERT OR REPLACE INTO chats (cid, data) VALUES (?, ?)`, pid(c.jid), vault.seal(rec, CHAT));
      }
    }
    for (const jid of chatJids) {
      if (seen.has(jid)) continue;
      const rec: ChatRec = { jid, group: jid.endsWith('@g.us') ? 1 : 0 };
      const lp = lastPush.get(jid);
      if (lp) { rec.push = lp.p; rec.pushTs = lp.ts; }
      sql.exec(`INSERT OR IGNORE INTO chats (cid, data) VALUES (?, ?)`, pid(jid), vault.seal(rec, CHAT));
    }
    if (tableExists(sql, 'legacy_contacts')) {
      for (const c of sql.exec<any>(`SELECT jid, name, notify FROM legacy_contacts`).toArray()) {
        sql.exec(`INSERT OR REPLACE INTO contacts (cid, data) VALUES (?, ?)`, pid(c.jid), vault.seal({ jid: c.jid, name: c.name, notify: c.notify } satisfies ContactRec, CONTACT));
      }
    }
    if (tableExists(sql, 'legacy_custom_names')) {
      for (const c of sql.exec<any>(`SELECT jid, name FROM legacy_custom_names`).toArray()) {
        sql.exec(`INSERT OR REPLACE INTO custom_names (cid, data) VALUES (?, ?)`, pid(c.jid), vault.seal({ jid: c.jid, name: c.name }, NAME));
      }
    }
    if (tableExists(sql, 'legacy_alias')) {
      for (const a of sql.exec<any>(`SELECT lid, pn FROM legacy_alias`).toArray()) {
        sql.exec(`INSERT OR REPLACE INTO alias (cid, data) VALUES (?, ?)`, pid(a.lid), vault.seal({ lid: a.lid, pn: a.pn }, ALIAS));
      }
    }
    if (tableExists(sql, 'legacy_auth')) {
      for (const a of sql.exec<any>(`SELECT k, v FROM legacy_auth`).toArray()) {
        sql.exec(`INSERT OR REPLACE INTO auth (k, data) VALUES (?, ?)`, vault.pid('auth', a.k), vault.seal(a.v, 'a'));
      }
    }
    for (const t of TABLES) sql.exec(`DROP TABLE IF EXISTS legacy_${t}`);
    sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('schema', '2')`);
  });
}

// ---------- search ----------


/** One search term: a word, or a quoted phrase. A trailing * on a word matches any word that starts with it. */
interface Term { tokens: string[]; prefix: boolean }

/** Plain words are AND-ed; "quoted phrases" must appear in order; word* is a prefix. Every word is matched whole, case, accents and Arabic prefixes aside (see core). */
export function parseQuery(q: string): Term[] {
  const out: Term[] = [];
  for (const raw of q.match(/"[^"]*"|\S+/g) ?? []) {
    const quoted = raw.startsWith('"');
    const prefix = !quoted && raw.endsWith('*');
    const tokens = words(quoted ? raw.replace(/"/g, '') : raw);
    if (tokens.length) out.push({ tokens, prefix });
  }
  return out;
}

function hasTerm(have: string[], t: Term): boolean {
  const n = t.tokens.length;
  outer: for (let i = 0; i + n <= have.length; i++) {
    for (let j = 0; j < n; j++) {
      const w = have[i + j], q = t.tokens[j];
      const ok = j === n - 1 && t.prefix ? w.startsWith(q) || core(w).startsWith(core(q)) : core(w) === core(q);
      if (!ok) continue outer;
    }
    return true;
  }
  return false;
}

/** Does this text satisfy every term? The cheap substring check runs first so most messages never get tokenized. */
export function matches(text: string, terms: Term[]): boolean {
  const flat = fold(text);
  // every match contains the query word's core (prefixes only ever come off the front), so this never rules out a hit
  if (!terms.every((t) => t.tokens.every((tok) => flat.includes(core(tok))))) return false;
  const have = flat.match(/[\p{L}\p{N}]+/gu) ?? [];
  return terms.every((t) => hasTerm(have, t));
}

const transcriptSuffix = (t: string) => ` transcript: ${t}`;

const MSG_COLS = 'id, ts, from_me, sender, type, data';
type MsgRow = { id: string; ts: number; from_me: number; sender: string | null; type: string; data: ArrayBuffer };
/** A message as the tools and the web page see it. */
export interface Msg {
  id: string; ts: number; from_me: number; sender: string; type: string; body: string; media: boolean;
  media_kind?: MediaKind; file_name?: string; reply_to?: Quote;
  /** A voice note whose transcript is already in `body`. */
  transcribed?: boolean;
}

export interface Activity {
  totals: { messages: number; mine: number; chats: number };
  chats: { jid: string; name: string; is_group: number; messages: number; mine: number; first_ts: number; last_ts: number }[];
  people: { name: string; me: boolean; messages: number; last_ts: number }[];
}

export interface SearchHit { id: string; chat: string; chat_name: string; ts: number; sender: string; body: string; media: boolean }

// ---------- the store ----------

type Snapshot = NameSources & { names: Names };

/**
 * The message store for one account. An RpcTarget so the Worker can query it through Account.history(); its public
 * methods are its interface, instance fields stay private to the Durable Object.
 */
export class Store extends RpcTarget {
  private snap: Snapshot | null = null;
  private stats: Map<string, { n: number; last: number }> | null = null;
  private aliasMap: Map<string, string> | null = null;

  private index: SearchIndex;
  /** Messages prepared for sending. An instance field, so it is out of reach over RPC. */
  readonly outbox: Outbox;

  constructor(private sql: SqlStorage, private tx: <T>(fn: () => T) => T, private vault: Vault) {
    super();
    this.index = new SearchIndex(sql, vault, (data) => vault.open<MsgBlob>(data, MSG).b);
    this.outbox = new Outbox(sql, vault);
  }

  private pj = (jid: string) => this.vault.pid('jid', jid);
  private dirty() { this.snap = null; this.stats = null; }
  /** Forget what was cached, after something outside the store changed the tables. */
  reset() { this.dirty(); this.aliasMap = null; this.index.reset(); }

  // ----- reading the small tables -----

  private snapshot(): Snapshot {
    if (this.snap) return this.snap;
    const all = <T>(table: string, aad: string) => new Map(this.sql.exec<{ cid: string; data: ArrayBuffer }>(`SELECT cid, data FROM ${table}`).toArray().map((r) => [r.cid, this.vault.open<T>(r.data, aad)] as const));
    const customs = new Map<string, string>();
    for (const [cid, r] of all<{ jid: string; name: string }>('custom_names', NAME)) customs.set(cid, r.name);
    const src = { chats: all<ChatRec>('chats', CHAT), contacts: all<ContactRec>('contacts', CONTACT), customs };
    return (this.snap = { ...src, names: new Names(src, this.pj) });
  }

  private chatStats() {
    if (this.stats) return this.stats;
    const m = new Map<string, { n: number; last: number }>();
    for (const r of this.sql.exec<{ chat: string; n: number; last: number }>(`SELECT chat, n, last FROM chat_stats`).toArray()) m.set(r.chat, { n: r.n, last: r.last });
    return (this.stats = m);
  }

  private aliases(): Map<string, string> {
    if (this.aliasMap) return this.aliasMap;
    const m = new Map<string, string>();
    for (const r of this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM alias`).toArray()) {
      const a = this.vault.open<{ lid: string; pn: string }>(r.data, ALIAS);
      m.set(a.lid, a.pn);
    }
    return (this.aliasMap = m);
  }

  private nameOf(jid: string, s: Snapshot): Name { return s.names.chat(jid); }

  private senderOf(row: { from_me: number; sender: string | null }, blob: MsgBlob, s: Snapshot) {
    return s.names.sender({ fromMe: Boolean(row.from_me), sender: row.sender, jid: blob.s, push: blob.p });
  }
  private senderLabel(row: { from_me: number; sender: string | null }, blob: MsgBlob, s: Snapshot): string { return this.senderOf(row, blob, s).name; }

  // ----- writing -----

  private norm(jid?: string | null, alt?: string | null): string | null {
    if (!jid) return null;
    if (jid.endsWith('@lid')) {
      if (alt && !alt.endsWith('@lid')) {
        this.addAlias(jid, alt);
        return jidNormalizedUser(alt);
      }
      const pn = this.aliases().get(jidNormalizedUser(jid));
      if (pn) return pn;
    }
    return jidNormalizedUser(jid);
  }

  private getChat(jid: string): ChatRec | null {
    const r = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM chats WHERE cid = ?`, this.pj(jid)).toArray()[0];
    return r ? this.vault.open<ChatRec>(r.data, CHAT) : null;
  }
  private putChat(rec: ChatRec) {
    this.sql.exec(`INSERT OR REPLACE INTO chats (cid, data) VALUES (?, ?)`, this.pj(rec.jid), this.vault.seal(rec, CHAT));
  }

  addAlias(lid: string, pn: string) {
    lid = jidNormalizedUser(lid);
    pn = jidNormalizedUser(pn);
    const L = this.pj(lid), P = this.pj(pn);
    // WhatsApp repeats mappings, contacts and group names on every pull; storing them again would only cost writes
    if (this.aliases().get(lid) !== pn) this.sql.exec(`INSERT OR REPLACE INTO alias (cid, data) VALUES (?, ?)`, L, this.vault.seal({ lid, pn }, ALIAS));
    this.aliases().set(lid, pn);
    // fold anything already stored under the lid into the phone-number jid
    const sentAsLid = written(this.sql.exec(`DELETE FROM lid_senders WHERE sender = ?`, L)) > 0;
    if (sentAsLid) for (const r of this.sql.exec<{ chat: string; id: string; data: ArrayBuffer }>(`SELECT chat, id, data FROM messages WHERE sender = ?`, L).toArray()) {
      const blob = this.vault.open<MsgBlob>(r.data, MSG);
      blob.s = pn;
      this.sql.exec(`UPDATE messages SET sender = ?, data = ? WHERE chat = ? AND id = ?`, P, this.vault.seal(blob, MSG), r.chat, r.id);
    }
    const moved = written(this.sql.exec(`UPDATE OR IGNORE messages SET chat = ? WHERE chat = ?`, P, L)) > 0;
    this.sql.exec(`DELETE FROM messages WHERE chat = ?`, L);
    if (moved) { this.index.dropChat(L); this.index.rebuildChat(P); }
    const old = this.getChat(lid);
    if (old) {
      if (!this.getChat(pn)) this.putChat({ ...old, jid: pn, group: 0 });
      this.sql.exec(`DELETE FROM chats WHERE cid = ?`, L);
    }
    this.dirty();
  }

  private editBody(chat: string, id: string, body: string, type?: string) {
    const cid = this.pj(chat);
    const r = this.sql.exec<{ ts: number; data: ArrayBuffer }>(`SELECT ts, data FROM messages WHERE chat = ? AND id = ?`, cid, id).toArray()[0];
    if (!r) return;
    const blob = this.vault.open<MsgBlob>(r.data, MSG);
    blob.b = body;
    this.index.add(cid, r.ts, body);
    this.sql.exec(`UPDATE messages SET data = ?${type ? ', type = ?' : ''} WHERE chat = ? AND id = ?`, ...[this.vault.seal(blob, MSG), ...(type ? [type] : []), cid, id]);
  }

  /**
   * A reaction is stored as its own line in the chat, at the time it was made, so an agent reading the latest
   * messages sees it as the reply it often is. One per person per message: a new emoji replaces the old one,
   * and an empty one (taking it back) removes it.
   */
  private react(chat: string, r: { target: string; fromMe: boolean; senderJid: string | null; emoji: string; ts: number; push?: string | null }): number {
    const cid = this.pj(chat);
    const sender = r.fromMe ? 'me' : r.senderJid ? this.pj(r.senderJid) : null;
    const id = `react:${r.target}:${sender ?? '?'}`;
    const old = this.sql.exec<{ ts: number }>(`SELECT ts FROM messages WHERE chat = ? AND id = ?`, cid, id).toArray()[0];
    if (old && old.ts > r.ts) return 0; // an older update arriving late
    if (!r.emoji) {
      if (old) this.sql.exec(`DELETE FROM messages WHERE chat = ? AND id = ?`, cid, id);
      return 0;
    }
    const t = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM messages WHERE chat = ? AND id = ?`, cid, r.target).toArray()[0];
    const said = t ? this.vault.open<MsgBlob>(t.data, MSG).b : null;
    const quote = said ? ` to "${said.length > 80 ? said.slice(0, 80).trimEnd() + '…' : said}"` : ' to a message';
    const blob: MsgBlob = { b: `[reacted ${r.emoji}${quote}]` };
    if (r.push) blob.p = r.push;
    if (!r.fromMe && r.senderJid) blob.s = r.senderJid;
    // delete then insert, not INSERT OR REPLACE: a replace removes the old row without running delete triggers
    if (old) this.sql.exec(`DELETE FROM messages WHERE chat = ? AND id = ?`, cid, id);
    this.sql.exec(
      `INSERT INTO messages (id, chat, ts, from_me, sender, type, data) VALUES (?,?,?,?,?,?,?)`,
      id, cid, r.ts, r.fromMe ? 1 : 0, sender, 'reaction', this.vault.seal(blob, MSG),
    );
    if (!r.fromMe) this.noteLid(r.senderJid, sender);
    this.index.add(cid, r.ts, blob.b);
    return old ? 0 : 1;
  }

  /** Inserts new messages and applies edits/deletes and reactions. Returns how many were new. */
  ingestMessages(msgs: proto.IWebMessageInfo[]): number {
    let added = 0;
    const chatsSeen = new Map<string, { group: 0 | 1; push?: { p: string; ts: number } }>();
    const seenChat = (chat: string) => { if (!chatsSeen.has(chat)) chatsSeen.set(chat, { group: chat.endsWith('@g.us') ? 1 : 0 }); return chatsSeen.get(chat)!; };
    // reactions wait until the batch's messages are in, so they can quote the message they react to
    const reactions: ReactEvent[] = [];
    this.tx(() => {
      for (const msg of msgs) {
        for (const ev of translate(msg, (j, alt) => this.norm(j, alt))) {
          if (ev.kind === 'react') { reactions.push(ev); if (!ev.history) seenChat(ev.chat); continue; }
          if (ev.kind === 'edit') { this.editBody(ev.chat, ev.id, ev.body); continue; }
          if (ev.kind === 'delete') { this.editBody(ev.chat, ev.id, '[deleted]', 'deleted'); continue; }
          added += this.putMessage(ev);
          const seen = seenChat(ev.chat);
          if (!ev.fromMe && ev.push && (seen.push?.ts ?? -1) <= ev.ts) seen.push = { p: ev.push, ts: ev.ts };
        }
      }
      for (const r of reactions) added += this.react(r.chat, r);
      // one write per chat for the batch, not one per message
      for (const [jid, seen] of chatsSeen) {
        const old = this.getChat(jid);
        const rec: ChatRec = old ?? { jid, group: seen.group };
        let changed = !old;
        if (seen.push && seen.push.ts >= (rec.pushTs ?? -1)) { rec.push = seen.push.p; rec.pushTs = seen.push.ts; changed = true; }
        if (changed) this.putChat(rec);
      }
      this.index.flush(); // one filter write per block touched by the batch
    });
    this.dirty();
    return added;
  }

  /** Store one message, or fill in what a repeat delivery knows that the stored copy doesn't. 1 if it was new. */
  private putMessage(ev: MessageEvent): number {
    const cid = this.pj(ev.chat);
    const sender = ev.fromMe ? 'me' : ev.senderJid ? this.pj(ev.senderJid) : null;
    const existing = this.sql.exec<{ sender: string | null; data: ArrayBuffer }>(`SELECT sender, data FROM messages WHERE chat = ? AND id = ?`, cid, ev.id).toArray()[0];
    if (!existing) {
      const blob: MsgBlob = { b: ev.body };
      if (ev.push) blob.p = ev.push;
      if (ev.senderJid) blob.s = ev.senderJid;
      if (ev.media) blob.m = ev.media;
      if (ev.quote) blob.q = ev.quote;
      this.sql.exec(
        `INSERT INTO messages (id, chat, ts, from_me, sender, type, data) VALUES (?,?,?,?,?,?,?)`,
        ev.id, cid, ev.ts, ev.fromMe ? 1 : 0, sender, ev.type, this.vault.seal(blob, MSG),
      );
      this.noteLid(ev.senderJid, sender);
      this.index.add(cid, ev.ts, ev.body);
      return 1;
    }
    if (existing.sender == null || ev.push || ev.media) {
      // a repeat delivery can still fill in who sent it, their push name, or (for a message stored before media
      // was kept) how to download its file
      const blob = this.vault.open<MsgBlob>(existing.data, MSG);
      const fillPush = !blob.p && ev.push;
      const fillSender = existing.sender == null && sender;
      const fillMedia = !blob.m && ev.media;
      if (fillPush || fillSender || fillMedia) {
        if (fillPush) blob.p = ev.push!;
        if (fillMedia) blob.m = ev.media;
        if (fillSender && ev.senderJid) blob.s = ev.senderJid;
        this.sql.exec(`UPDATE messages SET sender = COALESCE(sender, ?), data = ? WHERE chat = ? AND id = ?`, sender, this.vault.seal(blob, MSG), cid, ev.id);
        if (fillSender) this.noteLid(ev.senderJid, sender);
      }
    }
    return 0;
  }

  upsertContacts(contacts: { id?: string | null; lid?: string | null; phoneNumber?: string | null; name?: string | null; notify?: string | null; verifiedName?: string | null }[]) {
    this.tx(() => {
      for (const c of contacts) {
        if (!c.id) continue;
        const pn = c.id.endsWith('@lid') ? c.phoneNumber : c.id;
        const lid = c.id.endsWith('@lid') ? c.id : c.lid;
        if (lid && pn) this.addAlias(lid, pn);
        const jid = jidNormalizedUser(pn || c.id);
        const cid = this.pj(jid);
        const old = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM contacts WHERE cid = ?`, cid).toArray()[0];
        const prev = old ? this.vault.open<ContactRec>(old.data, CONTACT) : null;
        const name = isPlaceholder(c.name) ? null : c.name;
        const notify = isPlaceholder(c.notify ?? c.verifiedName) ? null : (c.notify ?? c.verifiedName);
        const rec: ContactRec = { jid, name: name ?? prev?.name ?? null, notify: notify ?? prev?.notify ?? null };
        if (prev && prev.name === rec.name && prev.notify === rec.notify) continue;
        this.sql.exec(`INSERT OR REPLACE INTO contacts (cid, data) VALUES (?, ?)`, cid, this.vault.seal(rec, CONTACT));
      }
    });
    this.dirty();
  }

  upsertChatNames(chats: { id?: string | null; name?: string | null; subject?: string | null }[]) {
    this.tx(() => {
      for (const c of chats) {
        const name = c.name ?? c.subject;
        if (!c.id || !name || isPlaceholder(name)) continue;
        const jid = this.norm(c.id) ?? c.id;
        const old = this.getChat(jid);
        if (old?.name === name) continue;
        const rec = old ?? { jid, group: jid.endsWith('@g.us') ? 1 : 0 } as ChatRec;
        rec.name = name;
        this.putChat(rec);
      }
    });
    this.dirty();
  }

  /**
   * Save names for numbers. An empty name removes a saved one. Keyed by jid, so a name sticks to the
   * phone number and shows up in every chat and group that person is in.
   */
  setCustomNames(rows: { jid: string; name: string }[]) {
    let saved = 0, removed = 0, withChat = 0;
    this.tx(() => {
      for (const r of rows) {
        const cid = this.pj(r.jid);
        if (r.name) {
          this.sql.exec(`INSERT OR REPLACE INTO custom_names (cid, data) VALUES (?, ?)`, cid, this.vault.seal({ jid: r.jid, name: r.name }, NAME));
          saved++;
        } else {
          removed += this.sql.exec(`DELETE FROM custom_names WHERE cid = ?`, cid).rowsWritten > 0 ? 1 : 0;
        }
        if (this.sql.exec(`SELECT 1 FROM messages WHERE chat = ? LIMIT 1`, cid).toArray().length) withChat++;
      }
    });
    this.dirty();
    return { saved, removed, withChat };
  }

  setMeta(k: string, v: string) {
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, k, v);
  }
  getMeta(k: string): string | null {
    return this.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0]?.v ?? null;
  }

  counts() {
    const r = this.sql.exec<{ messages: number; chats: number }>(`SELECT COALESCE(SUM(n), 0) AS messages, COUNT(*) AS chats FROM chat_stats`).toArray()[0];
    return { messages: r.messages, chats: r.chats };
  }

  /** A sender stored under a lid, so a later lid-to-number mapping knows there is something to rewrite. */
  private noteLid(jid: string | null | undefined, pid: string | null) {
    if (pid && jid?.endsWith('@lid')) this.sql.exec(`INSERT OR IGNORE INTO lid_senders (sender) VALUES (?)`, pid);
  }

  // ----- queries -----

  /** Chats that have messages, with their names and activity. */
  private chatRows() {
    const s = this.snapshot();
    const rows: { jid: string; name: string; numberOnly: boolean; is_group: number; messages: number; last_ts: number }[] = [];
    for (const [cid, st] of this.chatStats()) {
      const rec = s.chats.get(cid);
      if (!rec) continue;
      const { name, numberOnly } = this.nameOf(rec.jid, s);
      rows.push({ jid: rec.jid, name, numberOnly, is_group: rec.group, messages: st.n, last_ts: st.last });
    }
    return rows;
  }

  /** One-to-one chats that are still only a phone number: no WhatsApp name, no saved name, no display name. */
  unnamedChats(limit: number) {
    const rows = this.chatRows().filter((r) => !r.is_group && r.numberOnly).sort((a, b) => b.messages - a.messages || b.last_ts - a.last_ts).slice(0, limit);
    return rows.map((r) => {
      const theirs = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM messages WHERE chat = ? AND from_me = 0 ORDER BY ts DESC LIMIT 1`, this.pj(r.jid)).toArray()[0];
      return { jid: r.jid, name: r.name, messages: r.messages, last_ts: r.last_ts, last_theirs: theirs ? this.vault.open<MsgBlob>(theirs.data, MSG).b : null };
    });
  }
  unnamedCount(): number {
    return this.chatRows().filter((r) => !r.is_group && r.numberOnly).length;
  }

  /** Resolve a chat reference (jid, or name/number fragment) to jids. */
  resolveChat(ref: string): { jid: string; name: string }[] {
    if (ref.includes('@')) return [{ jid: ref, name: this.chatName(ref) }];
    const q = ref.toLowerCase();
    return this.chatRows()
      .filter((r) => r.name.toLowerCase().includes(q) || r.jid.toLowerCase().includes(q))
      .sort((a, b) => b.last_ts - a.last_ts).slice(0, 10)
      .map((r) => ({ jid: r.jid, name: r.name }));
  }

  chatName(jid: string): string {
    return this.nameOf(jid, this.snapshot()).name;
  }

  listChats(query: string | undefined, limit: number) {
    const q = query?.toLowerCase();
    return this.chatRows()
      .filter((r) => !q || r.name.toLowerCase().includes(q) || r.jid.toLowerCase().includes(q))
      .sort((a, b) => b.last_ts - a.last_ts).slice(0, limit)
      .map(({ jid, name, is_group, messages, last_ts }) => ({ jid, name, is_group, messages, last_ts }));
  }

  /** One stored row as callers see it. */
  private toMsg(r: MsgRow, s: Snapshot): Msg {
    const blob = this.vault.open<MsgBlob>(r.data, MSG);
    const out: Msg = { id: r.id, ts: r.ts, from_me: r.from_me, sender: this.senderLabel(r, blob, s), type: r.type, body: blob.b, media: Boolean(blob.m) };
    if (blob.m) { out.media_kind = blob.m.k; if (blob.m.name) out.file_name = blob.m.name; if (blob.t) out.transcribed = true; }
    if (blob.q) out.reply_to = blob.q;
    return out;
  }

  /** `beforeId` with `before` pages back exactly: messages older than that one, even ones from the same second. */
  getMessages(opts: { chat: string; before?: number; beforeId?: string; after?: number; limit: number; newestFirst?: boolean }): Msg[] {
    const where = [`chat = ?`];
    const args: (string | number)[] = [this.pj(opts.chat)];
    if (opts.before && opts.beforeId) { where.push(`(ts < ? OR (ts = ? AND id < ?))`); args.push(opts.before, opts.before, opts.beforeId); }
    else if (opts.before) { where.push(`ts < ?`); args.push(opts.before); }
    if (opts.after) { where.push(`ts > ?`); args.push(opts.after); }
    // newest N, shown oldest-first, unless an `after` cursor asks to page forward
    const order = opts.after && !opts.before ? 'ASC' : 'DESC';
    const s = this.snapshot();
    const rows = this.sql
      .exec<MsgRow>(`SELECT ${MSG_COLS} FROM messages WHERE ${where.join(' AND ')} ORDER BY ts ${order}, id ${order} LIMIT ?`, ...args, opts.limit)
      .toArray()
      .map((r) => this.toMsg(r, s));
    return order === 'DESC' ? rows.reverse() : rows;
  }

  /**
   * The messages around one message: up to `before` earlier and `after` later, oldest first, with the message itself
   * marked. Ties on the timestamp are broken by id so nothing shows twice. Null if the message isn't in that chat.
   */
  context(chat: string, id: string, before: number, after: number): { target: string; messages: Msg[] } | null {
    const cid = this.pj(chat);
    const t = this.sql.exec<MsgRow>(`SELECT ${MSG_COLS} FROM messages WHERE chat = ? AND id = ?`, cid, id).toArray()[0];
    if (!t) return null;
    const s = this.snapshot();
    const earlier = before ? this.sql.exec<MsgRow>(
      `SELECT ${MSG_COLS} FROM messages WHERE chat = ? AND (ts < ? OR (ts = ? AND id < ?)) ORDER BY ts DESC, id DESC LIMIT ?`, cid, t.ts, t.ts, id, before,
    ).toArray().reverse() : [];
    const later = after ? this.sql.exec<MsgRow>(
      `SELECT ${MSG_COLS} FROM messages WHERE chat = ? AND (ts > ? OR (ts = ? AND id > ?)) ORDER BY ts ASC, id ASC LIMIT ?`, cid, t.ts, t.ts, id, after,
    ).toArray() : [];
    return { target: id, messages: [...earlier, t, ...later].map((r) => this.toMsg(r, s)) };
  }

  /**
   * Who talked and how much, between two times. Counts only, from columns that are stored in the clear, so nothing is
   * decrypted except one message per sender to name them. Reactions are left out of the counts.
   * Without `chat`: the busiest chats. With `chat`: the busiest people in it.
   */
  activity(opts: { since: number; until: number; chat?: string; limit: number }): Activity {
    const s = this.snapshot();
    const range = [opts.since, opts.until] as const;
    const tot = this.sql.exec<{ n: number; mine: number; chats: number }>(
      `SELECT COUNT(*) n, COALESCE(SUM(from_me), 0) mine, COUNT(DISTINCT chat) chats FROM messages WHERE ts >= ? AND ts <= ? AND type != 'reaction'${opts.chat ? ' AND chat = ?' : ''}`,
      ...range, ...(opts.chat ? [this.pj(opts.chat)] : []),
    ).toArray()[0];
    const totals = { messages: tot.n, mine: tot.mine, chats: tot.chats };
    if (!opts.chat) {
      const jidOf = new Map<string, ChatRec>();
      for (const [cid, rec] of s.chats) jidOf.set(cid, rec);
      const rows = this.sql.exec<{ chat: string; n: number; mine: number; first: number; last: number }>(
        `SELECT chat, COUNT(*) n, SUM(from_me) mine, MIN(ts) first, MAX(ts) last FROM messages WHERE ts >= ? AND ts <= ? AND type != 'reaction' GROUP BY chat ORDER BY n DESC LIMIT ?`,
        ...range, opts.limit,
      ).toArray();
      const chats = rows.flatMap((r) => {
        const rec = jidOf.get(r.chat);
        return rec ? [{ jid: rec.jid, name: this.nameOf(rec.jid, s).name, is_group: rec.group, messages: r.n, mine: r.mine, first_ts: r.first, last_ts: r.last }] : [];
      });
      return { totals, chats, people: [] };
    }
    const cid = this.pj(opts.chat);
    const rows = this.sql.exec<{ sender: string | null; from_me: number; n: number; last: number }>(
      `SELECT sender, from_me, COUNT(*) n, MAX(ts) last FROM messages WHERE chat = ? AND ts >= ? AND ts <= ? AND type != 'reaction' GROUP BY sender, from_me ORDER BY n DESC LIMIT ?`,
      cid, ...range, opts.limit,
    ).toArray();
    const people = rows.map((r) => {
      if (r.from_me) return { name: 'Me', me: true, messages: r.n, last_ts: r.last };
      // not every message carries the sender's display name, so look at a few of their latest for one that does
      const seen = this.sql.exec<MsgRow>(
        `SELECT ${MSG_COLS} FROM messages WHERE chat = ? AND from_me = 0 AND sender IS ? ORDER BY ts DESC LIMIT 10`, cid, r.sender,
      ).toArray().map((one) => this.senderOf(one, this.vault.open<MsgBlob>(one.data, MSG), s));
      const name = (seen.find((n) => !n.numberOnly) ?? seen[0])?.name ?? 'unknown';
      return { name, me: false, messages: r.n, last_ts: r.last };
    });
    return { totals, chats: [], people };
  }

  /** The chat list with the latest message of each, for a screen that shows chats the way WhatsApp does. */
  chatList(query: string | undefined, limit: number) {
    const s = this.snapshot();
    return this.listChats(query, limit).map((c) => {
      const r = this.sql.exec<MsgRow>(`SELECT ${MSG_COLS} FROM messages WHERE chat = ? ORDER BY ts DESC, id DESC LIMIT 1`, this.pj(c.jid)).toArray()[0];
      const last = r ? this.toMsg(r, s) : null;
      return { ...c, last: last && { body: last.body, sender: last.sender, from_me: last.from_me, type: last.type } };
    });
  }

  /**
   * Find messages for several queries in one pass, newest first. There is no index to search: the messages are
   * sealed, so this streams them out of SQLite, decrypts each one and tests it against every query still looking.
   * Decrypting is the expensive part and it happens once per message however many queries ride along, so
   * agents should batch. It stops as soon as every query has `limit` hits.
   */
  search(opts: { queries: string[]; chat?: string; since?: number; until?: number; limit: number }): { hits: SearchHit[][]; scanned: number } {
    const wants = opts.queries.map((q) => ({ terms: parseQuery(q), hits: [] as SearchHit[] }));
    // A one-letter prefix (a*) sits in nearly every block's filter, so on its own it decrypts almost the
    // whole history to answer. Refuse it with the fix, unless another term narrows the search first
    // (zebra a* is cheap: the filter must hold zebra too). Two letters (fl*) narrow enough to allow.
    for (const [i, w] of wants.entries()) {
      const broad = (t: Term) => t.prefix && [...t.tokens[t.tokens.length - 1]].length < 2;
      if (w.terms.length && w.terms.every(broad)) {
        throw new Error(`"${opts.queries[i]}" is too broad: a one-letter prefix like a* matches nearly every message, so answering it reads almost the whole history. Give the prefix at least two letters (fl*), or add another word.`);
      }
    }
    const live = new Set(wants.filter((w) => w.terms.length));
    if (!live.size) return { hits: wants.map(() => []), scanned: 0 };
    if (!this.index.ready()) this.index.build(); // a store from before the index: build it once, now
    const s = this.snapshot();
    const jidOf = new Map<string, string>();
    for (const [cid, rec] of s.chats) jidOf.set(cid, rec.jid);
    const byTs = (a: SearchHit, b: SearchHit) => b.ts - a.ts;

    // the blocks that might hold a match, newest first; a block whose filter rules a query out is never read
    const blocks = this.index.candidates({
      chat: opts.chat ? this.pj(opts.chat) : undefined, since: opts.since, until: opts.until,
      needs: wants.map((w) => (w.terms.length ? needsOf(w.terms) : [])),
    });
    let scanned = 0;
    for (const b of blocks) {
      // a query is done once it has `limit` hits at least as new as anything left to read
      for (const w of live) if (w.hits.length >= opts.limit && w.hits[opts.limit - 1].ts >= b.last) live.delete(w);
      if (!live.size) break;
      const here = b.queries.map((q) => wants[q]).filter((w) => live.has(w));
      if (!here.length) continue;
      const where = [`chat = ?`, `ts >= ?`, `ts < ?`];
      const args: (string | number)[] = [b.chat, b.from, b.to];
      if (opts.since) { where.push(`ts >= ?`); args.push(opts.since); }
      if (opts.until) { where.push(`ts <= ?`); args.push(opts.until); }
      const rows = this.sql.exec<{ id: string; chat: string; ts: number; from_me: number; sender: string | null; data: ArrayBuffer }>(
        `SELECT id, chat, ts, from_me, sender, data FROM messages WHERE ${where.join(' AND ')} ORDER BY ts DESC`, ...args,
      );
      for (const row of rows) {
        scanned++;
        const blob = this.vault.open<MsgBlob>(row.data, MSG);
        for (const w of here) {
          if (!matches(blob.b, w.terms)) continue;
          const jid = jidOf.get(row.chat) ?? row.chat;
          w.hits.push({ id: row.id, chat: jid, chat_name: this.nameOf(jid, s).name, ts: row.ts, sender: this.senderLabel(row, blob, s), body: blob.b, media: Boolean(blob.m) });
        }
      }
      for (const w of here) { w.hits.sort(byTs); w.hits.length = Math.min(w.hits.length, opts.limit); }
    }
    return { hits: wants.map((w) => w.hits), scanned };
  }

  /**
   * One-to-one chats where the other person wrote last: nothing from me after their latest message. A reaction
   * of mine counts as an answer; one of theirs doesn't count as a new message. Groups, channels and broadcasts are
   * left out. Starts from chat_stats, so only chats active since `since` are read, and only their newest rows.
   */
  unanswered(opts: { since: number; limit: number }) {
    const s = this.snapshot();
    const LOOK = 20; // rows read per chat; more waiting than this shows as "20+"
    const out: { jid: string; name: string; waiting: number; more: boolean; since: number; last_ts: number; last: string }[] = [];
    for (const [cid, st] of this.chatStats()) {
      if (st.last < opts.since) continue;
      const rec = s.chats.get(cid);
      if (!rec || rec.group || !/@(s\.whatsapp\.net|lid)$/.test(rec.jid)) continue;
      const rows = this.sql.exec<{ ts: number; from_me: number; data: ArrayBuffer }>(
        `SELECT ts, from_me, data FROM messages WHERE chat = ? AND (from_me = 1 OR type != 'reaction') ORDER BY ts DESC LIMIT ?`, cid, LOOK,
      ).toArray();
      const mine = rows.findIndex((r) => r.from_me);
      const theirs = mine < 0 ? rows : rows.slice(0, mine);
      if (!theirs.length) continue;
      out.push({
        jid: rec.jid, name: this.nameOf(rec.jid, s).name,
        waiting: theirs.length, more: mine < 0 && rows.length === LOOK,
        since: theirs[theirs.length - 1].ts, last_ts: theirs[0].ts, last: this.vault.open<MsgBlob>(theirs[0].data, MSG).b,
      });
    }
    return out.sort((a, b) => b.last_ts - a.last_ts).slice(0, opts.limit);
  }

  /**
   * Messages that arrived after a point, across every chat, most recently active chat first and each chat's latest
   * `perChat` oldest first. The point is SQLite's rowid, which counts arrivals, so a backlog WhatsApp delivers late
   * shows up once, where a timestamp would skip it. Without a point (or with one from before the store was emptied)
   * it covers messages sent since `since`. Reactions are left out.
   */
  whatsNew(opts: { after?: number; since: number; perChat: number; maxChats: number }) {
    const s = this.snapshot();
    // the newest real message, not the newest row: taking back a reaction frees its rowid for the next message
    const last = this.sql.exec<{ n: number }>(`SELECT rowid AS n FROM messages WHERE type != 'reaction' ORDER BY rowid DESC LIMIT 1`).toArray()[0]?.n ?? 0;
    const after = opts.after !== undefined && opts.after <= last ? opts.after : undefined;
    const groups: { cid: string; rec: ChatRec; n: number; last: number }[] = [];
    const add = (cid: string, n: number, ts: number) => { const rec = s.chats.get(cid); if (rec && n) groups.push({ cid, rec, n, last: ts }); };
    if (after !== undefined) {
      for (const r of this.sql.exec<{ chat: string; n: number; last: number }>(
        `SELECT chat, COUNT(*) AS n, MAX(ts) AS last FROM messages WHERE rowid > ? AND type != 'reaction' GROUP BY chat`, after,
      ).toArray()) add(r.chat, r.n, r.last);
    } else {
      for (const [cid, st] of this.chatStats()) {
        if (st.last < opts.since) continue;
        const r = this.sql.exec<{ n: number; last: number }>(`SELECT COUNT(*) AS n, MAX(ts) AS last FROM messages WHERE chat = ? AND ts >= ? AND type != 'reaction'`, cid, opts.since).toArray()[0];
        add(cid, r.n, r.last);
      }
    }
    groups.sort((a, b) => b.last - a.last);
    const nameOf = (rec: ChatRec) => this.nameOf(rec.jid, s).name;
    const chats = groups.slice(0, opts.maxChats).map((g) => ({
      jid: g.rec.jid, name: nameOf(g.rec), is_group: g.rec.group, count: g.n,
      messages: this.sql.exec<MsgRow>(
        `SELECT ${MSG_COLS} FROM messages WHERE chat = ? AND ${after !== undefined ? 'rowid > ?' : 'ts >= ?'} AND type != 'reaction' ORDER BY ts DESC, id DESC LIMIT ?`,
        g.cid, after ?? opts.since, opts.perChat,
      ).toArray().reverse().map((r) => this.toMsg(r, s)),
    }));
    const rest = groups.slice(opts.maxChats).map((g) => ({ name: nameOf(g.rec), count: g.n }));
    return { last, fromCursor: after !== undefined, total: groups.reduce((n, g) => n + g.n, 0), chats, rest };
  }

  /**
   * What happened in each chat between `from` and `to`, for an end-of-day summary: every chat with a message in
   * the window, how many came in and went out, whether the other side is still waiting at the end of the window
   * (same rule as unanswered: my reaction counts as a reply, theirs doesn't count as a message), and the window's
   * messages oldest first, the latest `perChat` of them. Chats still waiting come first, then the most recent.
   * Groups, channels and broadcasts only with `groups`.
   */
  digest(opts: { from: number; to: number; groups: boolean; perChat: number; maxChats: number }) {
    const s = this.snapshot();
    const byChat = new Map<string, { id: string; ts: number; from_me: number; sender: string | null; type: string; data: ArrayBuffer }[]>();
    const rows = this.sql.exec<{ id: string; chat: string; ts: number; from_me: number; sender: string | null; type: string; data: ArrayBuffer }>(
      `SELECT id, chat, ts, from_me, sender, type, data FROM messages WHERE ts >= ? AND ts < ? ORDER BY ts ASC`, opts.from, opts.to,
    );
    for (const r of rows) {
      let list = byChat.get(r.chat);
      if (!list) byChat.set(r.chat, (list = []));
      list.push(r);
    }
    const out: {
      jid: string; name: string; is_group: number; incoming: number; outgoing: number; first_ts: number; last_ts: number;
      waiting: number; waiting_since: number | null; earlier: number;
      messages: { id: string; ts: number; sender: string; body: string; media: boolean }[];
    }[] = [];
    for (const [cid, list] of byChat) {
      const rec = s.chats.get(cid);
      if (!rec) continue;
      const direct = !rec.group && /@(s\.whatsapp\.net|lid)$/.test(rec.jid);
      if (!direct && !opts.groups) continue;
      const counted = list.filter((r) => r.from_me || r.type !== 'reaction');
      const lastMine = counted.map((r) => r.from_me).lastIndexOf(1);
      const theirs = direct ? counted.slice(lastMine + 1) : [];
      const shown = list.filter((r) => r.type !== 'reaction');
      const kept = shown.slice(-opts.perChat);
      out.push({
        jid: rec.jid, name: this.nameOf(rec.jid, s).name, is_group: rec.group,
        incoming: shown.filter((r) => !r.from_me).length, outgoing: shown.filter((r) => r.from_me).length,
        first_ts: list[0].ts, last_ts: list[list.length - 1].ts,
        waiting: theirs.length, waiting_since: theirs.length ? theirs[0].ts : null, earlier: shown.length - kept.length,
        messages: kept.map((r) => {
          const blob = this.vault.open<MsgBlob>(r.data, MSG);
          return { id: r.id, ts: r.ts, sender: this.senderLabel(r, blob, s), body: blob.b, media: Boolean(blob.m) };
        }),
      });
    }
    out.sort((a, b) => Number(b.waiting > 0) - Number(a.waiting > 0) || b.last_ts - a.last_ts);
    return { chats: out.slice(0, opts.maxChats), total: out.length };
  }

  // ----- notes -----
  // What the agent is asked to remember: facts about a customer, promised follow-ups. Sealed like messages; the
  // row keeps only the chat's keyed hash, when it was written, its reminder day and whether it is done.

  addNote(jid: string | null, text: string, due: number | null): number {
    this.sql.exec(
      `INSERT INTO notes (chat, created, due, done, data) VALUES (?, ?, ?, 0, ?)`,
      jid ? this.pj(jid) : null, Math.floor(Date.now() / 1000), due, this.vault.seal({ j: jid, t: text } satisfies NoteBlob, NOTE),
    );
    return this.sql.exec<{ id: number }>(`SELECT last_insert_rowid() AS id`).toArray()[0].id;
  }

  /** Notes, reminders soonest first, then undated ones newest first. `open` leaves out done ones; `dueBy` keeps only those due before it. */
  notes(opts: { jid?: string; open: boolean; dueBy?: number; limit: number }): Note[] {
    const where: string[] = [], args: (string | number)[] = [];
    if (opts.jid) { where.push(`chat = ?`); args.push(this.pj(opts.jid)); }
    if (opts.open) where.push(`done = 0`);
    if (opts.dueBy !== undefined) { where.push(`due IS NOT NULL AND due < ?`); args.push(opts.dueBy); }
    const s = this.snapshot();
    return this.sql.exec<{ id: number; created: number; due: number | null; done: number; data: ArrayBuffer }>(
      `SELECT id, created, due, done, data FROM notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY done, due IS NULL, due, created DESC, id DESC LIMIT ?`, ...args, opts.limit,
    ).toArray().map((r) => {
      const b = this.vault.open<NoteBlob>(r.data, NOTE);
      return { id: r.id, jid: b.j, name: b.j ? this.nameOf(b.j, s).name : null, text: b.t, created: r.created, due: r.due, done: Boolean(r.done) };
    });
  }

  /** Change a note's text, reminder day (null clears it) or done state. False if there is no such note. */
  updateNote(id: number, patch: { text?: string; due?: number | null; done?: boolean }): boolean {
    const row = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM notes WHERE id = ?`, id).toArray()[0];
    if (!row) return false;
    if (patch.text !== undefined) {
      const b = this.vault.open<NoteBlob>(row.data, NOTE);
      this.sql.exec(`UPDATE notes SET data = ? WHERE id = ?`, this.vault.seal({ j: b.j, t: patch.text } satisfies NoteBlob, NOTE), id);
    }
    if (patch.due !== undefined) this.sql.exec(`UPDATE notes SET due = ? WHERE id = ?`, patch.due, id);
    if (patch.done !== undefined) this.sql.exec(`UPDATE notes SET done = ? WHERE id = ?`, patch.done ? 1 : 0, id);
    return true;
  }

  deleteNote(id: number): boolean {
    if (!this.sql.exec(`SELECT 1 FROM notes WHERE id = ?`, id).toArray().length) return false;
    this.sql.exec(`DELETE FROM notes WHERE id = ?`, id);
    return true;
  }

  private blobOf(chat: string, id: string): { cid: string; ts: number; blob: MsgBlob } | null {
    const cid = this.pj(chat);
    const r = this.sql.exec<{ ts: number; data: ArrayBuffer }>(`SELECT ts, data FROM messages WHERE chat = ? AND id = ?`, cid, id).toArray()[0];
    return r ? { cid, ts: r.ts, blob: this.vault.open<MsgBlob>(r.data, MSG) } : null;
  }
  private putBlob(cid: string, id: string, blob: MsgBlob) {
    this.sql.exec(`UPDATE messages SET data = ? WHERE chat = ? AND id = ?`, this.vault.seal(blob, MSG), cid, id);
  }

  /** How to download a message's file: null if there is no such message, `{}` if it has no file we can fetch. */
  media(chat: string, id: string): { ref?: MediaRef; transcript?: string } | null {
    const m = this.blobOf(chat, id);
    return m ? { ref: m.blob.m, transcript: m.blob.t } : null;
  }

  /** Is there a conversation here already? Sending is limited to those. */
  hasChat(jid: string): boolean { return this.chatStats().has(this.pj(jid)); }

  /** A message to reply or react to, as the other side knows it: a transcript is this server's, so it is left out. */
  target(chat: string, id: string): Target | null {
    const r = this.sql.exec<{ from_me: number; type: string; data: ArrayBuffer }>(`SELECT from_me, type, data FROM messages WHERE chat = ? AND id = ?`, this.pj(chat), id).toArray()[0];
    if (!r || r.type === 'reaction' || r.type === 'deleted') return null;
    const b = this.vault.open<MsgBlob>(r.data, MSG);
    const said = b.t ? b.b.slice(0, b.b.length - transcriptSuffix(b.t).length) : b.b;
    return { id, fromMe: Boolean(r.from_me), sender: r.from_me ? null : b.s ?? null, type: r.type, said };
  }

  /** The encoded message a phone asks for again, only if it is asking from the chat it was sent to. */
  sentMessage(key: { id?: string | null; remoteJid?: string | null }): Uint8Array | null {
    const m = key.id ? this.outbox.sent(key.id) : null;
    if (!m) return null;
    const from = this.norm(key.remoteJid);
    // an anonymous id with no known number can't be compared; the message id itself is random, so only a recipient has it
    return from && from !== m.chat && !from.endsWith('@lid') && !m.chat.endsWith('@lid') ? null : m.message;
  }

  /** Where the phone re-uploaded a file to, after WhatsApp's copy expired. */
  setMediaLocation(chat: string, id: string, loc: { path?: string; url?: string }) {
    const m = this.blobOf(chat, id);
    if (!m?.blob.m) return;
    m.blob.m = { ...m.blob.m, ...loc };
    this.putBlob(m.cid, id, m.blob);
  }

  /** Keep a voice note's transcript with it, in its text too, so reading and search see what was said. */
  setTranscript(chat: string, id: string, transcript: string) {
    const m = this.blobOf(chat, id);
    if (!m) return;
    const label = m.blob.t ? m.blob.b.slice(0, m.blob.b.length - transcriptSuffix(m.blob.t).length) : m.blob.b;
    m.blob.t = transcript;
    m.blob.b = label + transcriptSuffix(transcript);
    this.tx(() => {
      this.putBlob(m.cid, id, m.blob);
      this.index.add(m.cid, m.ts, transcript);
      this.index.flush();
    });
  }
}
