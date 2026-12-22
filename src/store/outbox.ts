/**
 * Messages prepared for sending, and the ones sent. A row starts as a draft, is claimed once, and ends as sent, failed
 * or unknown (WhatsApp never confirmed). The content is sealed; state and times stay readable so the daily limit is a
 * count. Sent rows are kept a while because a recipient's phone may ask for a message again (see sent()).
 *
 * Reached only inside the Durable Object (Store.outbox), never over RPC: Account decides what may be sent.
 */
import { randomBytes } from 'node:crypto';
import type { Vault } from '../account/vault.js';

const OUT = 's';
/** How long a prepared message can be sent. */
export const DRAFT_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
/** How long a sent message can be delivered again to a phone that couldn't open it. */
const KEEP_MS = 14 * DAY_MS;

/** The message a reply or reaction is about. `sender` is null for the owner's own messages. */
export interface Target { id: string; fromMe: boolean; sender: string | null; type: string; said: string }
export interface OutFile { url: string; name: string; mime: string; size: number; sha256: string; image: boolean }
/** What to send: text, a file with an optional caption (`text`), or a reaction to `target`. */
export interface Outgoing { chat: string; text?: string; file?: OutFile; target?: Target; emoji?: string }

type State = 'draft' | 'sending' | 'sent' | 'failed' | 'unknown';
interface OutBlob { o: Outgoing; p?: string } // what to send, and the encoded WhatsApp message once it was built

export type Claim = { ok: true; out: Outgoing } | { ok: false; why: 'none' | 'expired' | 'limit' | Exclude<State, 'draft'> };

export function createOutbox(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, wa TEXT, state TEXT NOT NULL, created INTEGER NOT NULL, tried INTEGER, data BLOB NOT NULL)`);
}

export class Outbox {
  constructor(private sql: SqlStorage, private vault: Vault, private now: () => number = Date.now) {}

  private row(id: string) {
    return this.sql.exec<{ state: State; created: number; data: ArrayBuffer }>(`SELECT state, created, data FROM outbox WHERE id = ?`, id).toArray()[0];
  }

  add(out: Outgoing): string {
    const now = this.now();
    this.sql.exec(`DELETE FROM outbox WHERE (state = 'draft' AND created < ?) OR created < ?`, now - DAY_MS, now - KEEP_MS);
    const id = randomBytes(5).toString('hex');
    this.sql.exec(`INSERT INTO outbox (id, state, created, data) VALUES (?, 'draft', ?, ?)`, id, now, this.vault.seal({ o: out } satisfies OutBlob, OUT));
    return id;
  }

  /** Attempts in the last 24 hours, whatever came of them. */
  tried(): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox WHERE state != 'draft' AND tried > ?`, this.now() - DAY_MS).toArray()[0].n;
  }

  /** Take a draft for sending. Only one caller ever gets it, so a repeated call can't send twice. */
  claim(id: string, limit: number): Claim {
    const r = this.row(id);
    if (!r) return { ok: false, why: 'none' };
    if (r.state !== 'draft') return { ok: false, why: r.state };
    if (this.now() - r.created > DRAFT_MS) return { ok: false, why: 'expired' };
    if (this.tried() >= limit) return { ok: false, why: 'limit' };
    this.sql.exec(`UPDATE outbox SET state = 'sending', tried = ? WHERE id = ?`, this.now(), id);
    return { ok: true, out: this.vault.open<OutBlob>(r.data, OUT).o };
  }

  /** Nothing left this server, so the draft can be tried again. */
  release(id: string) { this.sql.exec(`UPDATE outbox SET state = 'draft', tried = NULL WHERE id = ?`, id); }

  /** Keep the encoded message before it goes out, under the id WhatsApp will know it by. */
  built(id: string, wa: string, message: Uint8Array) {
    const r = this.row(id);
    if (!r) return;
    const { o } = this.vault.open<OutBlob>(r.data, OUT);
    this.sql.exec(`UPDATE outbox SET wa = ?, data = ? WHERE id = ?`, wa, this.vault.seal({ o, p: Buffer.from(message).toString('base64') } satisfies OutBlob, OUT), id);
  }

  finish(id: string, state: 'sent' | 'failed' | 'unknown') { this.sql.exec(`UPDATE outbox SET state = ? WHERE id = ?`, state, id); }

  /** An encoded message by its WhatsApp id, for a phone that couldn't open it, with the chat it was sent to. */
  sent(wa: string): { chat: string; message: Uint8Array } | null {
    const r = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM outbox WHERE wa = ?`, wa).toArray()[0];
    const b = r && this.vault.open<OutBlob>(r.data, OUT);
    return b?.p ? { chat: b.o.chat, message: Buffer.from(b.p, 'base64') } : null;
  }
}
