/**
 * Building what the owner sends: the file behind a link, its encrypted upload, and WhatsApp's message content. Baileys'
 * own media path writes temporary files and looks up link previews; this does neither. Deciding whether something may
 * be sent is Account's job (account.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import type { proto, WASocket } from '@whiskeysockets/baileys';
import { encryptMedia } from './media.js';
import type { Outgoing, Target } from '../store/outbox.js';

export const SEND_MAX_BYTES = 16 * 1024 * 1024;
export const TEXT_MAX = 4000;
const FETCH_MS = 20_000;
const MAX_REDIRECTS = 3;
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();

/** A public https address. The link comes from an assistant, so no IP addresses, bare host names or sign-ins in it. */
export function publicUrl(raw: string, base?: string): URL | null {
  let u: URL;
  try { u = new URL(raw, base); } catch { return null; }
  const h = u.hostname;
  const bad = u.protocol !== 'https:' || u.username || u.password || !h.includes('.') || h.startsWith('[') || /^[\d.]+$/.test(h) || /\.(local|internal|localhost)$/.test(h);
  return bad ? null : u;
}

export type Fetched = { ok: true; bytes: Uint8Array; mime: string; name: string; image: boolean; sha256: string } | { ok: false; error: string };

/** What the bytes are, for the kinds that matter here, whatever the web server calls them. */
function sniff(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
  return null;
}

const cleanName = (s: string) => s.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\]+/g, '_').trim().slice(0, 120);
function nameFrom(url: URL): string {
  const last = url.pathname.split('/').pop() ?? '';
  try { return decodeURIComponent(last); } catch { return last; }
}

/** Download the file to send, reading no more than the limit. */
export async function fetchFile(link: string, name?: string): Promise<Fetched> {
  const fail = (error: string): Fetched => ({ ok: false, error });
  const tooBig = `the file is over the ${SEND_MAX_BYTES / 1024 / 1024} MB limit`;
  let url = publicUrl(link);
  if (!url) return fail('the file link has to be a public https:// address');
  const first = url;
  try {
    const signal = AbortSignal.timeout(FETCH_MS);
    let res: Response | null = null;
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const r = await fetch(url, { redirect: 'manual', signal });
      if (r.status < 300 || r.status >= 400) { res = r; break; }
      const next = publicUrl(r.headers.get('location') ?? '', url.href);
      if (!next) return fail('the file link redirects somewhere that is not a public https:// address');
      url = next;
    }
    if (!res) return fail('the file link redirects too many times');
    if (!res.ok || !res.body) return fail(`the file link answered ${res.status}`);
    if (Number(res.headers.get('content-length') ?? 0) > SEND_MAX_BYTES) return fail(tooBig);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.length;
      if (size > SEND_MAX_BYTES) { await reader.cancel(); return fail(tooBig); }
      chunks.push(r.value);
    }
    if (!size) return fail('the file is empty');
    const bytes = new Uint8Array(Buffer.concat(chunks));
    const file = cleanName(name || nameFrom(first)) || 'file';
    const known = sniff(bytes);
    const mime = known ?? ((res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream');
    // a sign-in or preview page in place of the file is the usual way a sharing link goes wrong
    if (mime === 'text/html' && !/\.html?$/i.test(file)) return fail('the link opens a web page, not a file; use a direct download link');
    return { ok: true, bytes, mime, name: file, image: Boolean(known?.startsWith('image/')), sha256: sha256(bytes).toString('hex') };
  } catch (e: any) {
    return fail(e?.name === 'TimeoutError' ? 'the file took too long to download' : 'the file could not be downloaded');
  }
}

/** The fields that tell WhatsApp where an uploaded file is and how to open it. */
export type Uploaded = Pick<proto.Message.IDocumentMessage, 'url' | 'directPath' | 'mediaKey' | 'fileSha256' | 'fileEncSha256' | 'fileLength' | 'mediaKeyTimestamp'>;

/** Encrypt a file and put it on WhatsApp's servers. */
export async function uploadFile(sock: Pick<WASocket, 'refreshMediaConn'>, bytes: Uint8Array, image: boolean): Promise<Uploaded> {
  const kind = image ? 'image' : 'document';
  const mediaKey = randomBytes(32);
  const file = await encryptMedia(bytes, mediaKey, kind);
  const fileEncSha256 = sha256(file);
  const token = fileEncSha256.toString('base64url');
  const { hosts, auth } = await sock.refreshMediaConn(false);
  let last = 'no upload server was offered';
  for (const { hostname } of hosts) {
    try {
      const res = await fetch(`https://${hostname}/mms/${kind}/${token}?auth=${encodeURIComponent(auth)}&token=${token}`, {
        method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream', Origin: 'https://web.whatsapp.com' }, signal: AbortSignal.timeout(FETCH_MS),
      });
      const r = (await res.json().catch(() => null)) as { url?: string; direct_path?: string } | null;
      if (res.ok && r?.direct_path) {
        return {
          url: r.url, directPath: r.direct_path, mediaKey, fileEncSha256, fileSha256: sha256(bytes), fileLength: bytes.length,
          mediaKeyTimestamp: Math.floor(Date.now() / 1000),
        };
      }
      last = `status ${res.status}`;
    } catch (e: any) { last = e?.name ?? 'network error'; }
  }
  throw new Error(`the upload to WhatsApp failed (${last})`);
}

/** The quoted message as the reply carries it. Media goes without its file: apps show the original they already have. */
function quoted(t: Target): proto.IMessage {
  const caption = t.said.replace(/^\[[^\]]*\]\s*/, '');
  if (t.type === 'image') return { imageMessage: { caption } };
  if (t.type === 'video') return { videoMessage: { caption } };
  return { conversation: t.said };
}

/** WhatsApp's content for a message. `author` is the target's sender as this chat addresses people. */
export function contentOf(o: Outgoing, author: string | undefined, up?: Uploaded): proto.IMessage {
  const t = o.target;
  if (o.emoji !== undefined && t) {
    const key = { remoteJid: o.chat, fromMe: t.fromMe, id: t.id, ...(o.chat.endsWith('@g.us') && !t.fromMe ? { participant: author } : {}) };
    return { reactionMessage: { key, text: o.emoji, senderTimestampMs: Date.now() } };
  }
  const contextInfo = t ? { contextInfo: { stanzaId: t.id, participant: author, quotedMessage: quoted(t) } } : {};
  const messageContextInfo = { messageSecret: randomBytes(32) }; // what WhatsApp's own apps put on every message
  if (o.file && up) {
    const caption = o.text ? { caption: o.text } : {};
    return o.file.image
      ? { imageMessage: { ...up, mimetype: o.file.mime, ...caption, ...contextInfo }, messageContextInfo }
      : { documentMessage: { ...up, mimetype: o.file.mime, fileName: o.file.name, title: o.file.name, ...caption, ...contextInfo }, messageContextInfo };
  }
  return { extendedTextMessage: { text: o.text ?? '', ...contextInfo }, messageContextInfo };
}

/**
 * Who wrote the target, by the id this chat uses. Groups moved to anonymous "lid" ids while the store keeps phone
 * numbers, and a reply or reaction naming the wrong one doesn't attach on the other side.
 */
export async function authorOf(sock: Pick<WASocket, 'groupMetadata'>, o: Outgoing, me: { id: string; lid?: string }): Promise<string | undefined> {
  const t = o.target;
  if (!t) return undefined;
  const mine = (lid: boolean) => jidNormalizedUser(lid && me.lid ? me.lid : me.id);
  if (!o.chat.endsWith('@g.us')) return t.fromMe ? mine(o.chat.endsWith('@lid')) : o.chat;
  const g = await sock.groupMetadata(o.chat);
  if (t.fromMe) return mine(g.addressingMode === 'lid');
  const same = (x?: string | null) => Boolean(x) && jidNormalizedUser(x!) === t.sender;
  return g.participants.find((p) => same(p.id) || same(p.phoneNumber) || same(p.lid))?.id ?? t.sender ?? undefined;
}

/** One emoji, or nothing to take a reaction back. */
export const isEmoji = (s: string) => s === '' || (s.length <= 20 && /^(\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\ufe0f?\u20e3)[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}\u2640\u2642]*$/u.test(s));
