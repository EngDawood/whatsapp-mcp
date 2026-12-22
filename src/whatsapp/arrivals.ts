/**
 * What a pull learns from the messages coming in: whether it has caught up with now, and how many messages it could
 * not decrypt. No socket and no clock of its own, so the rules can be tested alone.
 */
import { proto } from '@whiskeysockets/baileys';
import { num } from './translate.js';

/** A message this close to now, after the backlog, means what's arriving is live. */
const LIVE_S = 60;
/** Once live, wait this long for the rest of the same burst. */
const GRACE_MS = 3_000;
/** This many messages left undecrypted by one pull means the link's encryption is broken, not one bad message. */
export const UNDECRYPTED_WARN = 10;
/** Baileys' text for a message that arrived without encryption by design (some ads, view-once), not a failure. */
const NOT_ENCRYPTED = 'Message absent from node';

/** Messages the last pulls could not decrypt, once there are enough to matter. */
export interface Undecrypted { n: number; at: number }

export class Arrivals {
  private backlogAt = 0;
  private liveAt = 0;
  private read = 0;
  private failed = new Set<string>();

  /** WhatsApp said everything it had queued is delivered. */
  backlogDelivered(now: number) { this.backlogAt = now; }

  see(msgs: proto.IWebMessageInfo[], now: number) {
    for (const m of msgs) {
      const chat = m.key?.remoteJid;
      if (chat === 'status@broadcast') continue;
      const id = `${chat}|${m.key?.id}`;
      if (m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
        if (m.messageStubParameters?.[0] !== NOT_ENCRYPTED) this.failed.add(id);
        continue;
      }
      this.failed.delete(id); // the sender was asked for it again, and this copy opened
      this.read++;
      if (!this.liveAt && num(m.messageTimestamp) >= now / 1000 - LIVE_S) this.liveAt = now;
    }
  }

  /** The backlog is in and what follows is live, so a busy number's pull can end without waiting for silence. */
  caughtUp(now: number): boolean {
    return Boolean(this.backlogAt && this.liveAt) && now - Math.max(this.backlogAt, this.liveAt) > GRACE_MS;
  }

  get undecrypted(): number { return this.failed.size; }

  /** 'broken' starts the warning and 'fine' ends it. Null leaves it as it was: a quiet pull proves nothing. */
  verdict(): 'broken' | 'fine' | null {
    if (this.failed.size >= UNDECRYPTED_WARN) return 'broken';
    return !this.failed.size && this.read ? 'fine' : null;
  }
}
