/**
 * The daily check on whether WhatsApp is still reaching this server. It runs without the account key, so it can't
 * pull; it reads what pulls leave in the clear (paired, last_pull, last_fail, undecrypted) and says what needs the owner.
 * Pulls happen when something reads (the end-of-day summary does every day), so a long gap with no failure may
 * only mean nobody asked; the message says so.
 */
import type { Undecrypted } from './arrivals.js';

export interface Health { paired: boolean; lastPull: number; lastFail: { reason: string; at: number } | null; undecrypted?: Undecrypted | null }

/** No successful pull for this long is worth a look, even with no recorded failure. A day plus some slack. */
export const STALE_MS = 26 * 3600_000;

const RELINK = "On your phone, remove this device under WhatsApp > Linked devices, then open the server's page and use 'Unlink and scan again'. Stored messages are kept.";

/** What to tell the owner, or null when all is well. Counts and reasons only: no names, numbers or content. */
export function healthAlert(h: Health, now: number): { title: string; body: string } | null {
  if (!h.paired) return { title: 'WhatsApp is not linked', body: `No phone is linked, so no new messages are arriving. Open the server's page and scan the QR code. Stored messages are kept.` };
  const hours = (t: number) => `${Math.round((now - t) / 3600_000)} hours`;
  const since = h.lastPull ? `The last successful pull was ${hours(h.lastPull)} ago.` : 'There has been no successful pull yet.';
  if (h.lastFail && h.lastFail.at > h.lastPull) {
    const hint = h.lastFail.reason === 'no_backlog_signal' ? ` WhatsApp connected but delivered nothing, which means the link has stopped receiving. ${RELINK}`
      : ` If the next pulls fail too, try relinking: ${RELINK}`;
    return { title: `WhatsApp sync is failing (${h.lastFail.reason})`, body: `The latest pull failed ${hours(h.lastFail.at)} ago (${h.lastFail.reason}). ${since}${hint}` };
  }
  if (h.undecrypted) {
    return { title: 'WhatsApp messages could not be decrypted', body: `${h.undecrypted.n} messages could not be decrypted ${hours(h.undecrypted.at)} ago, so some chats are probably missing messages. This clears by itself once a sync comes through clean; if you get this email again, relink: ${RELINK}` };
  }
  if (now - h.lastPull > STALE_MS) {
    return { title: 'WhatsApp has not synced in over a day', body: `${since} No pull has failed, so this may only mean nothing asked for messages (pulls happen when something reads, such as the end-of-day summary). Open the chats page or ask your assistant for today's messages; if that fails, this email will say why tomorrow.` };
  }
  return null;
}

/**
 * The alerts for every number of the account, main first. An extra number with no link and no pull on record was never
 * linked, or was unlinked on purpose, so it stays quiet; one that WhatsApp dropped still has its last pull. This runs
 * without the key, so a number is named by its place on the dashboard, not by its label.
 */
export function accountAlerts(all: Health[], now: number): { title: string; body: string }[] {
  return all.flatMap((h, i) => {
    const a = i > 0 && !h.paired && !h.lastPull ? null : healthAlert(h, now);
    if (!a) return [];
    return all.length === 1 ? [a] : [{ title: `${a.title}, number ${i + 1} of ${all.length}`, body: `This is about number ${i + 1} in the order shown on the server's page. ${a.body}` }];
  });
}
