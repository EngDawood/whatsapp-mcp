/**
 * An open account: everything that needs the owner's key. The message store, the WhatsApp session (pulls and
 * pairing), media and transcripts. Only WhatsAppStore.open(key) makes one, so nothing keyed can run on a locked
 * account.
 *
 * Pull model: nothing stays connected. pull() opens a Baileys socket, lets WhatsApp deliver whatever it queued for
 * this linked device since we last connected, writes it to SQLite, and hangs up. Pairing is the same session with the
 * QR exposed and a longer leash, so the first full history sync lands.
 *
 * The Worker reaches it as an RPC stub (it is an RpcTarget), and reaches the store through history().
 */
import { RpcTarget } from 'cloudflare:workers';
import { liveIntervals } from '../platform/polyfills.js';
import { makeWASocket, DisconnectReason, fetchLatestWaWebVersion, generateMessageIDV2, generateWAMessageFromContent, proto } from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-generator';
import type { sqliteAuthState } from './auth-state.js';
import { initSchema, type Store } from '../store/store.js';
import type { MediaKind, MediaRef } from './translate.js';
import { downloadMedia } from './media.js';
import { Arrivals, type Undecrypted } from './arrivals.js';
import { TEXT_MAX, authorOf, contentOf, fetchFile, isEmoji, uploadFile } from './send.js';
import type { OutFile, Outgoing } from '../store/outbox.js';
import { MAX_AUDIO_BYTES, transcribe } from './transcribe.js';
import type { Vault } from '../account/vault.js';
import type { WaNumber } from '../account/numbers.js';
import { limitsOf, sendLimitOf, verdict } from '../account/limits.js';
import { contactText, xHandle } from '../web/ui.js';
import type { Env } from '../index.js';

type Phase = 'idle' | 'connecting' | 'qr' | 'syncing';
/** `ok` is false when the session ended for any reason other than a clean catch-up (e.g. `closed_405`). */
export interface SessionResult { reason: string; ok: boolean; added: number; ms: number }
/** How long reads leave WhatsApp alone after a failed pull, so a refused login isn't retried on every call. */
const RETRY_AFTER_FAIL_MS = 5 * 60_000;
/** Caught up means the backlog arrived and then it went quiet or live; `max_time` means it was cut off. */
const okReason = (r: string) => r === 'idle' || r === 'caught_up';
/** What a caller gets when it stops waiting while the session is still running in the background. */
export const STILL_SYNCING = 'still_syncing';
/**
 * A pull whose connection opened but never got WhatsApp's "pending messages delivered" signal, and then heard nothing.
 * Seen when the linked device had stopped receiving new messages: every pull ran to max_time with nothing new, and an
 * unlink and rescan fixed it. Not a success: quiet here means WhatsApp isn't delivering, not that we are caught up.
 */
export const NO_BACKLOG_SIGNAL = 'no_backlog_signal';
/** How long after the connection opens a pull waits for that signal before giving up, if nothing is arriving. */
const NO_SIGNAL_MS = 90_000;
/** How long nothing must have arrived for the missing signal to count. */
const NO_SIGNAL_QUIET_MS = 30_000;

const PAIR_MAX_MS = 10 * 60_000;
const PAIR_ABANDON_MS = 3 * 60_000;
/**
 * A pull ends as soon as the backlog is in and WhatsApp goes quiet or live (Arrivals), seconds when we are current. The cap
 * only matters after a long gap, when WhatsApp streams the backlog slowly (about 40 messages a minute was seen).
 */
const PULL_MAX_MS = 5 * 60_000;
/** How long a caller waits for a pull. MCP clients give up at 60s. */
const PULL_WAIT_MS = 50_000;
const REUPLOAD_WAIT_MS = 30_000;
/** How long a send waits for WhatsApp's answer. */
const ACK_WAIT_MS = 25_000;
/** How long the session stays after a send: a phone that couldn't open the message asks for it again within seconds. */
const SEND_LINGER_MS = 8_000;
/** Largest file get_media hands back. Bigger ones would swamp an agent's context anyway. */
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

const show = (x: unknown): string =>
  x instanceof Error ? `${x.name}: ${x.message}` : typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => (v instanceof Error ? `${v.name}: ${v.message}` : v));

const silent = (sink?: (level: string, args: unknown[]) => void) => {
  const l: any = {
    level: 'warn',
    child: () => l,
    trace() {}, debug() {}, info() {},
    warn: (...a: unknown[]) => sink?.('warn', a),
    error: (...a: unknown[]) => sink?.('error', a),
  };
  return l;
};

/** What a sealed number label is bound to (see the letters at the top of store/store.ts). */
const LABEL = 'w';
const cleanLabel = (s: string) => String(s ?? '').replace(/[\u0000-\u001f"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
/** Assistants pick a number by its label, so two can't share one. */
function freeLabel(label: string, others: WaNumber[]): string {
  const taken = new Set(others.map((n) => n.label.toLowerCase()));
  if (!taken.has(label.toLowerCase())) return label;
  let i = 2;
  while (taken.has(`${label} ${i}`.toLowerCase())) i++;
  return `${label} ${i}`;
}

/** What the Durable Object lends an open account: its storage, its config, the keyless flags and the event log. */
export interface Host {
  ctx: DurableObjectState;
  env: Env;
  meta(k: string): string | null;
  setMeta(k: string, v: string): void;
  /**
   * Add a line to the /debug log. `keep` also saves it so it outlives a restart: only for lines this file writes
   * in a fixed shape (states, close codes, counts). Baileys' own warnings can carry numbers, so they are never kept.
   */
  note(msg: string, keep?: boolean): void;
  /** Drop this open account (after its data is erased). */
  forget(): void;
}

/** What a prepared message will be, for the owner to check. */
export type Prepared =
  | { ok: true; id: string; file?: Pick<OutFile, 'name' | 'mime' | 'size' | 'image'>; about?: string; left: number }
  | { ok: false; error: string };
/** `unknown`: it went out but WhatsApp never confirmed, so sending again could make a second copy. */
export type SendResult = { ok: true; chat: string; id: string } | { ok: false; retry: boolean; unknown?: boolean; error: string };

export class Account extends RpcTarget {
  private session: Promise<SessionResult> | null = null;
  private phase: Phase = 'idle';
  private qr: string | null = null;
  private pairingCode: string | null = null;
  private lastPoll = 0;
  private sessionAdded = 0;
  private historyProgress: number | null = null;

  constructor(private host: Host, private auth: ReturnType<typeof sqliteAuthState>, private store: Store, private vault: Vault) { super(); }

  /** The message store: chats, messages, search, names, notes. */
  history(): Store { return this.store; }

  // ---------- the list of numbers, kept on the main one (see account/numbers.ts) ----------

  /** The account's numbers, main first. The labels are the owner's words, so they are sealed. */
  numbers(): WaNumber[] {
    const list = JSON.parse(this.host.meta('numbers') || '[]') as { slot: number; l: string }[];
    return list.length ? list.map((n) => ({ slot: n.slot, label: this.vault.open<string>(Buffer.from(n.l, 'base64'), LABEL) })) : [{ slot: 1, label: 'Main' }];
  }
  private saveNumbers(list: WaNumber[]) {
    this.host.setMeta('numbers', JSON.stringify(list.map((n) => ({ slot: n.slot, l: Buffer.from(this.vault.seal(n.label, LABEL)).toString('base64') }))));
  }
  /** Put another number on the list. Null if there are already `max`. */
  addNumber(label: string, max: number): number | null {
    const list = this.numbers();
    if (list.length >= max) return null;
    let slot = 2;
    while (list.some((n) => n.slot === slot)) slot++;
    this.saveNumbers([...list, { slot, label: freeLabel(cleanLabel(label) || `Number ${slot}`, list) }]);
    return slot;
  }
  /** False when there is no such number, or nothing is left of the label once cleaned. */
  labelNumber(slot: number, label: string): boolean {
    const list = this.numbers();
    if (!list.some((n) => n.slot === slot) || !cleanLabel(label)) return false;
    const others = list.filter((n) => n.slot !== slot);
    this.saveNumbers(list.map((n) => (n.slot === slot ? { slot, label: freeLabel(cleanLabel(label), others) } : n)));
    return true;
  }
  dropNumber(slot: number) { if (slot !== 1) this.saveNumbers(this.numbers().filter((n) => n.slot !== slot)); }

  isPaired(): boolean { return this.host.meta('paired') === '1'; }
  timezone(): string { return this.host.env.TIMEZONE || this.host.meta('tz') || 'UTC'; }
  /** Keeps the Durable Object alive while a session runs (see WhatsAppStore.alarm). */
  async idle() { await this.session?.catch(() => {}); }
  /** Session state for the operator's /debug view. No content. */
  sessionPhase(): Phase { return this.phase; }


  /** Everything the pairing page needs, and a heartbeat that keeps the pairing session alive. */
  /** `watching`: the linking screen is open, which keeps a pairing session going. The dashboard's cards only look. */
  pairStatus(watching = true) {
    if (watching) this.lastPoll = Date.now();
    let qrSvg: string | null = null;
    if (this.qr) {
      const q = qrcode(0, 'M');
      q.addData(this.qr);
      q.make();
      qrSvg = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    }
    return {
      paired: this.auth.isPaired(),
      phase: this.phase,
      running: Boolean(this.session),
      progress: this.historyProgress,
      unnamed: this.session ? 0 : this.store.unnamedCount(), // counting names is wasted work while history is still arriving
      qrSvg,
      pairingCode: this.pairingCode,
      phone: this.phone(),
      lastPull: this.lastPull(),
      lastFail: this.lastFail(),
      undecrypted: this.undecrypted(),
      ...this.standing(),
      ...this.store.counts(),
    };
  }

  /** Begin (or continue) a pairing session. Runs in the alarm so it outlives this request. */
  async startPairing() {
    this.lastPoll = Date.now();
    this.host.ctx.storage.sql.exec(`DELETE FROM meta WHERE k IN ('rejected', 'full')`);
    if (!this.session) {
      this.session = this.runSession({ pairing: true, maxMs: PAIR_MAX_MS, idleMs: 8_000 })
        .finally(() => { this.session = null; });
      await this.host.ctx.storage.setAlarm(Date.now() + 50);
    }
  }

  /**
   * A code to type into WhatsApp instead of scanning. WhatsApp takes the request only once it would show a QR code, so
   * wait for one. One retry, if the connection drops on the way.
   */
  async requestPairingCode(phone: string) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) throw new Error('That number looks too short or too long. Include the country code.');
    await this.startPairing();
    const ready = async () => {
      for (let i = 0; i < 80 && !(this.sock && this.qr); i++) await new Promise((r) => setTimeout(r, 250));
      if (!this.sock || !this.qr) throw new Error('WhatsApp did not answer in time. Try again in a minute.');
      return this.sock;
    };
    // an earlier request that came to nothing leaves its number as the account's identity, and the socket then tries to
    // log in as it instead of offering a new link
    if (!this.auth.isPaired() && this.auth.state.creds.me) this.resetPairing();
    for (let attempt = 0; ; attempt++) {
      try {
        this.pairingCode = await (await ready()).requestPairingCode(digits);
        this.host.note('pairing code issued', true);
        return this.pairingCode;
      } catch (e: any) {
        this.host.note('pairing code failed', true);
        if (!this.auth.isPaired()) this.resetPairing();
        if (attempt >= 1) throw e;
      }
    }
  }

  /** Forget a half-finished link and reconnect with fresh credentials, so WhatsApp offers a new QR. */
  private resetPairing() {
    this.auth.clear();
    this.pairingCode = null;
    this.qr = null;
    try { this.sock?.end(undefined); } catch {} // the session reconnects by itself
  }

  /** Unlink this device on WhatsApp's side (so it vanishes from the phone's list), then forget the session. Messages stay. */
  async logout() {
    if (this.auth.isPaired()) {
      try {
        await this.unlinkOnServer();
      } catch (e: any) {
        this.host.note(`server-side unlink failed: ${e?.message}; remove the device in WhatsApp > Linked Devices`);
      }
    }
    this.auth.clear();
    this.host.ctx.storage.sql.exec(`DELETE FROM meta WHERE k IN ('last_pull', 'last_try', 'last_fail', 'undecrypted')`);
  }

  /**
   * The WhatsApp Web version to announce. The one baked into Baileys goes stale, and WhatsApp answers a stale client
   * with 405 and no messages. Ask WhatsApp for the current one, remember it, and fall back to the remembered one (then
   * to Baileys' own) when the lookup fails. Returns undefined to mean "use Baileys' default".
   */
  private async waVersion(): Promise<[number, number, number] | undefined> {
    try {
      const r = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5_000) });
      if (r.isLatest) {
        this.store.setMeta('wa_version', r.version.join('.'));
        return r.version as [number, number, number];
      }
      this.host.note(`wa version lookup: ${(r.error as any)?.message ?? 'no version found'}`);
    } catch (e: any) {
      this.host.note(`wa version lookup failed: ${e?.message}`);
    }
    const kept = (this.store.getMeta('wa_version') ?? '').split('.').map(Number);
    return kept.length === 3 && kept.every(Number.isFinite) ? (kept as [number, number, number]) : undefined;
  }

  private async unlinkOnServer() {
    const sock = makeWASocket({ auth: this.auth.state, version: await this.waVersion(), logger: silent(), markOnlineOnConnect: false, getMessage: async () => undefined });
    try {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out connecting')), 20_000);
        sock.ev.on('connection.update', (u) => {
          if (u.connection === 'open') { clearTimeout(t); resolve(); }
          if (u.connection === 'close') { clearTimeout(t); reject(new Error('closed before open')); }
        });
      });
      await sock.logout();
    } finally {
      try { sock.end(undefined); } catch {}
    }
  }

  /** Unlink from WhatsApp and erase everything this person has here: messages, names, keys, the account itself. */
  async destroy() {
    try { await this.logout(); } catch {}
    await this.host.ctx.storage.deleteAlarm();
    await this.host.ctx.storage.deleteAll();
    this.host.forget(); // a later sign-up on this login makes fresh tables in createAccount
  }

  linkInfo() {
    return { paired: this.auth.isPaired(), phone: this.phone(), lastPull: this.lastPull(), lastFail: this.lastFail(), undecrypted: this.undecrypted(), unnamed: this.store.unnamedCount(), ...this.standing(), ...this.store.counts() };
  }

  /** The linked number, for the owner's own dashboard. */
  private phone(): string | null {
    const id = this.auth.isPaired() ? this.auth.state.creds.me?.id : undefined;
    return id ? '+' + id.split(/[:@]/)[0] : null;
  }

  /** When we last caught up with WhatsApp. A failed attempt doesn't move it. */
  lastPull(): number {
    return Number(this.store.getMeta('last_pull') ?? 0);
  }

  /** The most recent pull that failed, if no pull has succeeded since. */
  lastFail(): { reason: string; at: number } | null {
    const raw = this.store.getMeta('last_fail');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  /** Messages the last pulls could not decrypt, when there were enough to mean the link needs redoing. */
  undecrypted(): Undecrypted | null {
    const raw = this.store.getMeta('undecrypted');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  /** Where this account stands against the size limits, for the pages and the agent to explain. */
  private standing() {
    const lim = limitsOf(this.host.env);
    const rejected = this.host.meta('rejected');
    return {
      rejected: rejected ? (JSON.parse(rejected) as { messages: number; at: number }) : null,
      full: this.host.meta('full') === '1',
      limits: { messages: lim.messages, mb: Math.round(lim.bytes / 1024 / 1024) },
      contact: xHandle(this.host.env.CONTACT_X) ?? null,
    };
  }

  private size() {
    return { messages: this.store.counts().messages, bytes: this.host.ctx.storage.sql.databaseSize ?? 0 };
  }

  /** A history that is too big for this service: unlink the phone and delete what arrived. Runs after the session has ended. */
  private async reject(total: number) {
    this.host.setMeta('rejected', JSON.stringify({ messages: total, at: Date.now() }));
    await this.logout();
    // chat_stats and lid_senders go first, so deleting the messages doesn't run the stats triggers row by row
    this.host.ctx.storage.sql.exec(`DROP TRIGGER IF EXISTS chat_stats_ad`);
    for (const t of ['chat_stats', 'lid_senders', 'messages', 'chats', 'contacts', 'custom_names', 'alias', 'notes', 'outbox']) this.host.ctx.storage.sql.exec(`DELETE FROM ${t}`);
    initSchema(this.host.ctx.storage.sql); // puts the trigger back
    this.store.reset();
  }

  /** Pull anything new from WhatsApp. Safe to call concurrently; callers share one session. */
  async pull(): Promise<SessionResult> {
    if (!this.auth.isPaired()) throw new Error('not paired');
    if (this.host.meta('full') === '1') {
      // an account that was full may have room now, if the operator raised the limit or messages were removed
      if (verdict(this.size(), limitsOf(this.host.env), false)) {
        throw new Error(`This account has reached the size limit for this service, so new messages aren't being added.${contactText(this.host.env.CONTACT_X)}`);
      }
      this.host.ctx.storage.sql.exec(`DELETE FROM meta WHERE k = 'full'`);
    }
    if (!this.session) {
      this.session = this.runSession({ pairing: false, maxMs: PULL_MAX_MS, idleMs: 4_000 })
        .finally(() => { this.session = null; });
      // the session can outlast this call (and the caller's own timeout); the alarm keeps the object alive until it ends
      await this.host.ctx.storage.setAlarm(Date.now() + 50);
    }
    // Callers wait a bounded time. A big backlog keeps streaming in the background and a later call sees the result.
    const session = this.session;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<SessionResult>((resolve) => {
      timer = setTimeout(() => resolve({ reason: STILL_SYNCING, ok: false, added: this.sessionAdded, ms: PULL_WAIT_MS }), PULL_WAIT_MS);
    });
    return Promise.race([session, waited]).finally(() => clearTimeout(timer));
  }

  /** Pull if the store is older than maxAgeMs. Returns null if it was fresh enough. */
  async pullIfStale(maxAgeMs: number): Promise<SessionResult | null> {
    const now = Date.now();
    if (now - this.lastPull() < maxAgeMs) return null;
    const fail = this.lastFail();
    if (fail && now - Number(this.store.getMeta('last_try') ?? 0) < RETRY_AFTER_FAIL_MS) {
      throw new Error(`the last pull failed (${fail.reason}, ${Math.max(1, Math.round((now - fail.at) / 60_000))} min ago); trying again shortly`);
    }
    return this.pull();
  }

  // ---------- media ----------

  /**
   * Download one message's file. WhatsApp keeps a file on its servers for a few weeks; after that the phone is
   * asked to upload it again, which needs the phone online and still holding it. The bytes are returned, never kept.
   */
  async fetchMedia(chat: string, id: string): Promise<
    { ok: true; kind: MediaKind; mime: string; name?: string; data: string; size: number; reuploaded: boolean } | { ok: false; error: string }
  > {
    const got = await this.mediaBytes(chat, id);
    if (!got.ok) return got;
    const { ref, bytes, reuploaded } = got;
    return {
      ok: true, kind: ref.k, mime: ref.mime ?? 'application/octet-stream', ...(ref.name ? { name: ref.name } : {}),
      data: Buffer.from(bytes).toString('base64'), size: bytes.length, reuploaded,
    };
  }

  /**
   * What a message's file is, from what the message said about it, without downloading it: so get_media can hand out
   * a link and the file is fetched from WhatsApp once, when the link is opened.
   */
  mediaInfo(chat: string, id: string): { ok: true; kind: MediaKind; mime: string; name?: string; len?: number } | { ok: false; error: string } {
    const m = this.store.media(chat, id);
    if (!m) return { ok: false, error: 'there is no message with that id in that chat' };
    const ref = m.ref;
    if (!ref) return { ok: false, error: 'that message has no file this server can fetch. Files from before this server kept download keys come back after a relink (stored messages are kept)' };
    if (ref.len && ref.len > MEDIA_MAX_BYTES) return { ok: false, error: `the file is ${(ref.len / 1024 / 1024).toFixed(1)} MB, over the ${MEDIA_MAX_BYTES / 1024 / 1024} MB limit` };
    return { ok: true, kind: ref.k, mime: ref.mime ?? 'application/octet-stream', ...(ref.name ? { name: ref.name } : {}), ...(ref.len ? { len: ref.len } : {}) };
  }

  private async mediaBytes(chat: string, id: string, maxBytes = MEDIA_MAX_BYTES): Promise<{ ok: true; ref: MediaRef; bytes: Uint8Array; reuploaded: boolean } | { ok: false; error: string }> {
    const m = this.store.media(chat, id);
    if (!m) return { ok: false, error: 'there is no message with that id in that chat' };
    const ref = m.ref;
    if (!ref) return { ok: false, error: 'that message has no file this server can fetch. Files from before this server kept download keys come back after a relink (stored messages are kept)' };
    let got = await downloadMedia(ref, maxBytes);
    if (got.ok) return { ok: true, ref, bytes: got.bytes, reuploaded: false };
    if (!got.expired) return { ok: false, error: got.error };
    const why = got.error;
    try {
      const loc = await this.reupload(id, ref);
      this.store.setMediaLocation(chat, id, loc);
      got = await downloadMedia({ ...ref, ...loc }, maxBytes);
    } catch (e: any) {
      this.host.note(`media re-upload: ${e?.message}`);
      return { ok: false, error: `${why}, and asking the phone to upload it again failed (${e?.message}). The phone has to be online and still have the file` };
    }
    return got.ok ? { ok: true, ref, bytes: got.bytes, reuploaded: true } : { ok: false, error: got.error };
  }

  /**
   * Voice notes to text, kept with each message so a note is transcribed once and search finds its words after.
   * One result per id, in order.
   */
  async transcribeAudio(chat: string, ids: string[]): Promise<{ id: string; ok: boolean; text: string }[]> {
    const ai = this.host.env.AI;
    if (!ai) return ids.map((id) => ({ id, ok: false, text: 'transcription is not set up on this server' }));
    const one = async (id: string): Promise<{ id: string; ok: boolean; text: string }> => {
      const m = this.store.media(chat, id);
      if (m?.transcript) return { id, ok: true, text: m.transcript };
      if (m?.ref && m.ref.k !== 'audio') return { id, ok: false, text: `that is ${m.ref.k === 'image' ? 'an' : 'a'} ${m.ref.k}, not a voice note` };
      const got = await this.mediaBytes(chat, id, MAX_AUDIO_BYTES);
      if (!got.ok) return { id, ok: false, text: got.error };
      try {
        const env = this.host.env;
        const t = await transcribe(ai, got.bytes, { mime: got.ref.mime, model: env.TRANSCRIBE_MODEL, gatewayId: env.AI_GATEWAY_ID, gatewayToken: env.AI_GATEWAY_TOKEN });
        if (t.failed.length) this.host.note(`transcribe: ${t.failed.join('; ')}; used ${t.by}`.slice(0, 300));
        const text = t.text || '[no speech]';
        this.store.setTranscript(chat, id, text);
        return { id, ok: true, text };
      } catch (e: any) {
        this.host.note(`transcribe: ${e?.message}`.slice(0, 300));
        return { id, ok: false, text: `transcription failed (${e?.message ?? 'unknown error'})` };
      }
    };
    // a note takes a few seconds, so four at a time keeps a full batch inside an agent's patience
    const out: { id: string; ok: boolean; text: string }[] = new Array(ids.length);
    let next = 0;
    const worker = async () => { for (let i = next++; i < ids.length; i = next++) out[i] = await one(ids[i]); };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    return out;
  }

  // ---------- sending ----------

  /**
   * Check a message and keep it as a draft; nothing goes to WhatsApp. A file is downloaded here so the owner sees what
   * it really is, and only its fingerprint is kept: sendDraft fetches it again and stops if it changed.
   */
  async prepareSend(m: { chat: string; text?: string; fileUrl?: string; fileName?: string; target?: string; emoji?: string }): Promise<Prepared> {
    const no = (error: string): Prepared => ({ ok: false, error });
    const limit = sendLimitOf(this.host.env);
    if (!limit) return no('sending is turned off on this server');
    if (!this.auth.isPaired()) return no('WhatsApp is not linked');
    if (!/@(s\.whatsapp\.net|lid|g\.us)$/.test(m.chat) || !this.store.hasChat(m.chat)) return no('there is no conversation with them here. Only existing chats can be written to; a first message has to come from the phone');
    const left = limit - this.store.outbox.tried();
    if (left <= 0) return no(`the limit of ${limit} messages in 24 hours is used up`);
    const out: Outgoing = { chat: m.chat };
    if (m.target) {
      const t = this.store.target(m.chat, m.target);
      if (!t) return no('there is no message with that id in that chat to answer');
      out.target = t;
    }
    if (m.emoji !== undefined) {
      if (!out.target) return no('a reaction needs the message it is for');
      if (!isEmoji(m.emoji)) return no('a reaction has to be one emoji');
      out.emoji = m.emoji;
    } else {
      const text = m.text?.trim();
      if (!text && !m.fileUrl) return no('there is nothing to send');
      if (text && text.length > TEXT_MAX) return no(`the text is over ${TEXT_MAX} characters`);
      if (text) out.text = text;
      if (m.fileUrl) {
        const f = await fetchFile(m.fileUrl, m.fileName);
        if (!f.ok) return no(f.error);
        out.file = { url: m.fileUrl, name: f.name, mime: f.mime, size: f.bytes.length, sha256: f.sha256, image: f.image };
      }
    }
    const { file, target } = out;
    return {
      ok: true, id: this.store.outbox.add(out), left,
      ...(file ? { file: { name: file.name, mime: file.mime, size: file.size, image: file.image } } : {}), ...(target ? { about: target.said } : {}),
    };
  }

  /** Send a draft, once. A failure before anything left the server gives the draft back; after that it is spent. */
  async sendDraft(id: string): Promise<SendResult> {
    const box = this.store.outbox;
    const limit = sendLimitOf(this.host.env);
    if (!limit) return { ok: false, retry: false, error: 'sending is turned off on this server' };
    const c = box.claim(id, limit);
    if (!c.ok) {
      const error = {
        none: 'there is no prepared message with that id', expired: 'that prepared message is too old; prepare it again',
        limit: `the limit of ${limit} messages in 24 hours is used up`, sending: 'that message is being sent, or was cut off while it was', sent: 'that message was already sent',
        failed: 'that message was already tried and WhatsApp refused it', unknown: 'that message was already tried and WhatsApp never confirmed it',
      }[c.why];
      return { ok: false, retry: false, ...(c.why === 'unknown' || c.why === 'sending' ? { unknown: true } : {}), error };
    }
    const out = c.out;
    let gone = false; // set right before the message is handed to WhatsApp
    try {
      let bytes: Uint8Array | null = null;
      if (out.file) {
        const f = await fetchFile(out.file.url, out.file.name);
        if (!f.ok) throw new Error(f.error);
        if (f.sha256 !== out.file.sha256) throw new Error('the file behind the link changed since it was prepared; prepare it again');
        bytes = f.bytes;
      }
      return await this.withSocket(async (sock): Promise<SendResult> => {
        const me = this.auth.state.creds.me!;
        const author = await authorOf(sock, out, me);
        const up = bytes ? await uploadFile(sock, bytes, out.file!.image) : undefined;
        const msg = generateWAMessageFromContent(out.chat, contentOf(out, author, up), { userJid: me.id, messageId: generateMessageIDV2(me.id) });
        const wa = msg.key.id!;
        box.built(id, wa, proto.Message.encode(msg.message!).finish());
        gone = true;
        // listen first: the answer can come before relayMessage returns. Undefined means it never came.
        const ack = sock.waitForMessage<{ attrs: Record<string, string> }>(wa, ACK_WAIT_MS).catch(() => undefined);
        const relayed = sock.relayMessage(out.chat, msg.message!, { messageId: wa });
        relayed.catch(() => {}); // it may still fail after the wait ran out
        const answer = await Promise.race([ack, relayed.then(() => ack)]);
        this.lingerUntil = Date.now() + SEND_LINGER_MS;
        const code = answer?.attrs?.error;
        box.finish(id, !answer ? 'unknown' : code ? 'failed' : 'sent');
        this.host.note(`send: ${!answer ? 'no answer' : code ? `refused ${code}` : 'ok'}`, true);
        if (!answer) return { ok: false, retry: false, unknown: true, error: 'WhatsApp did not confirm it' };
        if (code) return { ok: false, retry: false, error: `WhatsApp refused it (code ${code})${code === '463' ? '. That means the number is restricted from messaging this person: stop sending and check the phone' : ''}` };
        this.store.ingestMessages([msg]); // WhatsApp doesn't send our own message back to us
        return { ok: true, chat: out.chat, id: wa };
      });
    } catch (e: any) {
      this.host.note(`send: ${gone ? 'failed while sending' : 'failed before sending'}`, true);
      if (gone) box.finish(id, 'unknown');
      else box.release(id);
      return { ok: false, retry: !gone, ...(gone ? { unknown: true } : {}), error: e?.message ?? 'unknown error' };
    }
  }

  /** Ask the phone to put an expired file back on WhatsApp's servers. */
  private async reupload(id: string, ref: MediaRef): Promise<{ path?: string; url?: string }> {
    const field = `${ref.k}Message`;
    const content = { mediaKey: Buffer.from(ref.key, 'base64'), directPath: ref.path, url: ref.url, mimetype: ref.mime };
    const message = { key: { ...ref.rk, id }, message: { [field]: content } };
    return this.withSocket(async (sock) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the phone did not answer')), REUPLOAD_WAIT_MS); });
      try {
        const updated: any = await Promise.race([sock.updateMediaMessage(message as any), timeout]);
        const c = updated?.message?.[field] ?? content;
        return { path: c.directPath ?? undefined, url: c.url ?? undefined };
      } finally {
        clearTimeout(timer);
      }
    });
  }

  /** Run fn on an open socket, starting a pull if none is running, and keeping the session from ending meanwhile. */
  private async withSocket<T>(fn: (sock: WASocket) => Promise<T>): Promise<T> {
    if (!this.auth.isPaired()) throw new Error('WhatsApp is not linked');
    this.holds++;
    try {
      if (!this.session) void this.pull().catch(() => {});
      for (let i = 0; i < 80 && !(this.sock && this.phase === 'syncing'); i++) await new Promise((r) => setTimeout(r, 250));
      if (!this.sock || this.phase !== 'syncing') throw new Error('could not connect to WhatsApp');
      return await fn(this.sock);
    } finally {
      this.holds--;
    }
  }

  // ---------- the session ----------

  private sock: WASocket | null = null;
  /** Callers using the open socket (a media re-upload, a send). A session doesn't end for being idle while any wait. */
  private holds = 0;
  /** A session doesn't end before this: set after a send. */
  private lingerUntil = 0;

  private async runSession(opts: { pairing: boolean; maxMs: number; idleMs: number }): Promise<SessionResult> {
    const started = Date.now();
    const intervalsBefore = new Set(liveIntervals);
    this.sessionAdded = 0;
    this.historyProgress = null;
    this.phase = 'connecting';
    this.qr = null;
    this.pairingCode = null;
    const version = await this.waVersion();

    return new Promise<SessionResult>((resolve) => {
      let done = false;
      let lastActivity = Date.now();
      let backlogDelivered = false;
      const arrivals = new Arrivals();
      let openedAt = 0;
      let restarts = 0;
      const touch = () => { lastActivity = Date.now(); };
      const baseCount = this.store.counts().messages;
      const limits = limitsOf(this.host.env);

      /** After each batch of messages: is the account too big? */
      const guard = async () => {
        if (done) return;
        const total = baseCount + this.sessionAdded;
        const v = verdict({ messages: total, bytes: this.host.ctx.storage.sql.databaseSize ?? 0 }, limits, opts.pairing);
        if (!v) return;
        this.host.note(`over the size limit (${total} messages): ${v}`, true);
        await finish(v === 'reject' ? 'rejected' : 'full');
        if (v === 'reject') await this.reject(total);
        else this.host.setMeta('full', '1');
      };

      const finish = async (reason: string) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        try { this.sock?.end(undefined); } catch {}
        this.sock = null;
        // stop the timers Baileys leaked, so the object can go idle and pick up new code
        for (const id of [...liveIntervals]) if (!intervalsBefore.has(id)) clearInterval(id);
        this.phase = 'idle';
        this.qr = null;
        this.pairingCode = null;
        const ok = okReason(reason);
        if (this.auth.isPaired() && reason !== 'logged_out') {
          const at = Date.now();
          this.store.setMeta('last_try', String(at));
          // last_pull is the last time we really caught up; a refused or broken session must not look like one
          if (ok) {
            this.store.setMeta('last_pull', String(at));
            this.store.setMeta('last_fail', '');
          } else {
            this.store.setMeta('last_fail', JSON.stringify({ reason, at }));
          }
        }
        if (this.auth.isPaired() && openedAt) {
          const v = arrivals.verdict();
          if (v === 'broken') this.store.setMeta('undecrypted', JSON.stringify({ n: arrivals.undecrypted, at: Date.now() } satisfies Undecrypted));
          else if (v === 'fine' && this.undecrypted()) this.store.setMeta('undecrypted', '');
        }
        this.host.note(`session end: ${reason}, +${this.sessionAdded} messages${arrivals.undecrypted ? `, ${arrivals.undecrypted} not decrypted` : ''}`, true);
        resolve({ reason, ok, added: this.sessionAdded, ms: Date.now() - started });
      };

      const connect = () => {
        try { open(); } catch (e: any) { this.host.note(`connect error: ${e?.stack ?? e}`.slice(0, 600)); void finish('error'); }
      };
      const open = () => {
        const sock = makeWASocket({
          auth: this.auth.state,
          version,
          logger: silent((lvl, a) => this.host.note(`${lvl}: ${a.map(show).join(' ').slice(0, 300)}`)),
          syncFullHistory: true,
          markOnlineOnConnect: false, // stay invisible so the phone keeps notifying
          generateHighQualityLinkPreview: false,
          // a phone that couldn't open a message we sent asks for it again
          getMessage: async (key) => { const m = this.store.sentMessage(key); return m ? proto.Message.decode(m) : undefined; },
        });
        this.sock = sock;

        sock.ev.process(async (ev) => {
          if (ev['messaging-history.set'] || ev['messages.upsert']) touch();
          try {
            if (ev['creds.update']) await this.auth.saveCreds();

            if (ev['connection.update']) {
              const u = ev['connection.update'];
              if (u.qr) { this.qr = u.qr; this.phase = 'qr'; this.host.note('qr', true); }
              if (u.receivedPendingNotifications) { backlogDelivered = true; arrivals.backlogDelivered(Date.now()); this.host.note('backlog delivered', true); }
              if (u.connection === 'open') {
                this.qr = null;
                this.phase = 'syncing';
                if (!openedAt) openedAt = Date.now();
                this.host.note('open', true);
                // group names only come from an explicit fetch
                sock.groupFetchAllParticipating()
                  .then((g) => this.store.upsertChatNames(Object.values(g)))
                  .catch((e) => this.host.note(`groups: ${e?.message}`));
              }
              if (u.connection === 'close') {
                const code = (u.lastDisconnect?.error as any)?.output?.statusCode;
                this.host.note(`close ${code}`, true);
                if (code === DisconnectReason.loggedOut) {
                  this.auth.clear();
                  await finish('logged_out');
                } else if (code === DisconnectReason.connectionReplaced) {
                  await finish('replaced');
                } else if (!done && restarts++ < 8) {
                  // 515 restartRequired follows every successful pairing; reconnect with the new creds
                  this.sock = null;
                  connect();
                } else {
                  await finish(`closed_${code}`);
                }
              }
            }

            if (ev['messaging-history.set']) {
              const h = ev['messaging-history.set'];
              for (const m of h.lidPnMappings ?? []) this.store.addAlias(m.lid, m.pn);
              this.store.upsertContacts(h.contacts ?? []);
              this.store.upsertChatNames(h.chats ?? []);
              this.sessionAdded += this.store.ingestMessages(h.messages ?? []);
              if (typeof h.progress === 'number') this.historyProgress = h.progress;
              this.host.note(`history chunk: ${h.messages?.length ?? 0} msgs, progress ${h.progress ?? '-'}`, true);
            }
            if (ev['messages.upsert']) {
              arrivals.see(ev['messages.upsert'].messages, Date.now());
              this.sessionAdded += this.store.ingestMessages(ev['messages.upsert'].messages);
            }
            if (ev['messaging-history.set'] || ev['messages.upsert']) await guard();
            if (ev['lid-mapping.update']) this.store.addAlias(ev['lid-mapping.update'].lid, ev['lid-mapping.update'].pn);
            if (ev['contacts.upsert']) this.store.upsertContacts(ev['contacts.upsert']);
            if (ev['contacts.update']) this.store.upsertContacts(ev['contacts.update'] as any);
            if (ev['chats.upsert']) this.store.upsertChatNames(ev['chats.upsert']);
            if (ev['chats.update']) this.store.upsertChatNames(ev['chats.update'] as any);
            if (ev['groups.upsert']) this.store.upsertChatNames(ev['groups.upsert']);
            if (ev['groups.update']) this.store.upsertChatNames(ev['groups.update'] as any);
          } catch (e: any) {
            this.host.note(`handler error: ${e?.message}`);
          }
        });
      };

      const timer = setInterval(() => {
        const now = Date.now();
        if (now - started > opts.maxMs) return void finish('max_time');
        const paired = this.auth.isPaired();
        if (opts.pairing && !paired && now - this.lastPoll > PAIR_ABANDON_MS) return void finish('abandoned');
        if (!paired) return; // waiting on a scan
        if (this.holds || now < this.lingerUntil) return;
        if (!opts.pairing && openedAt && !backlogDelivered && now - openedAt > NO_SIGNAL_MS && now - lastActivity > NO_SIGNAL_QUIET_MS) {
          return void finish(NO_BACKLOG_SIGNAL);
        }
        // a first link waits for WhatsApp's own "100%"; a plain pull just waits for quiet
        const historyDone = !opts.pairing || this.historyProgress === 100;
        if (backlogDelivered && historyDone && now - lastActivity > opts.idleMs) return void finish('idle');
        // a busy number is never quiet that long, and would otherwise stay connected until maxMs
        if (!opts.pairing && arrivals.caughtUp(now)) void finish('caught_up');
      }, 1000);

      connect();
    });
  }
}
