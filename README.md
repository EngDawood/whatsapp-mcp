# whatsapp-mcp

An MCP server over my WhatsApp Business chats, read-only unless sending is turned on (`ALLOW_SENDING`, off by default). It runs on my Cloudflare Workers Paid account at `https://whatsapp-mcp.engdawood.workers.dev`, and my assistants (Meta Muse, Claude) use it for an end-of-day summary, reminders about customers waiting on a reply, and notes about customers.

The server is a linked device, like WhatsApp Web. It reads and searches the history and keeps notes on its own side. It cannot mark as read, edit or delete anything on WhatsApp, and it can send only when `ALLOW_SENDING` is on (see [Sending](#sending)).

## How it works

The phone stays the source of truth. The server does not stay connected to WhatsApp: when an assistant reads and the stored copy is more than 30 minutes old, it logs in, collects whatever WhatsApp queued since last time, writes it to its own database and disconnects after a few quiet seconds, or as soon as what arrives is live (5 minutes at most, for a long backlog). The web page's refresh button uses a 5-minute window, and `sync_now` pulls on demand. The windows are long on purpose: each pull is a fresh login from a Cloudflare IP, and fewer logins keep the business number's risk low.

Everything lives in one Durable Object's SQLite database, sealed with a key that comes from my password. The session connects with `markOnlineOnConnect: false`, so the phone keeps showing notifications.

## What it guarantees, and what it doesn't

**It only reads, unless sending is on.** With `ALLOW_SENDING` off no tool sends anything. No tool ever edits or deletes anything in WhatsApp.

**Stored data is encrypted at rest.**
- The account has a random 32-byte data key. It seals everything I own: message text, chat and contact names, saved names, notes and WhatsApp's session keys.
- The data key is stored only wrapped by my password (PBKDF2-SHA256, 600,000 rounds run as six chained passes of 100,000, then AES-256-GCM). There is no master key and no recovery key. Neither Cloudflare nor someone who copies the database can read it without the password.
- Phone numbers and chat ids are replaced by keyed hashes, so the database can sort and group without knowing who anyone is. Timestamps, message types, which side sent each message and rough message lengths stay readable.
- Search uses a keyed filter per block of about 128 messages (see "Searching encrypted messages"). Without the key it reveals only roughly how many distinct words a block holds.
- After sign-in the data key travels inside the OAuth token the assistant holds and the browser session, each encrypted under that token. The server stores nothing that opens the data on its own.

**It is not end-to-end encryption.**
- While a request runs, the server has the key in memory and works with messages in plain text.
- Whatever an assistant reads goes to the company that runs the assistant.
- Files sent by customers can contain instructions aimed at the assistant (prompt injection). Other tools the assistant has can send things, and so can this server when `ALLOW_SENDING` is on, so treat what is inside customer files as untrusted.

**Lose the password and the stored copy is gone.** Nobody can reset it. The messages are still in WhatsApp: relink and import what WhatsApp sends.

**Dashboard.** `/` shows the linked number, the last sync (and why it failed, if it did), what is stored, and every app that signed in, each with a Disconnect button. Apps using the fixed `/connect` token are not listed; rotate `MCP_BEARER_TOKEN` to cut them off. `/guide` has the steps for connecting each assistant.

**More than one number.** "Add another WhatsApp number" on the dashboard links up to 5 under the same sign-in, each with its own card. Chats, names, notes, drafts and the daily send limit are separate per number. Assistants then see a `number` option on every tool: reads without it use the first number, while sending, changing a note and `relink` refuse to run until it is given. `/chats` gets a switcher. An assistant that was already connected may need a new conversation, or a reconnect, to see the option. "Remove" unlinks an extra number and erases what is stored for it.

**Delete everything.** "Delete my data" on the dashboard unlinks WhatsApp, erases messages, names, notes, keys and the account, and disconnects every assistant.

**WhatsApp discourages this.** The server speaks the WhatsApp Web protocol through Baileys, an unofficial library, which WhatsApp's terms don't allow. Bans mostly hit sending (bulk, cold outreach, status uploads from servers); a read-only device that logs in rarely is in the lowest-risk group, but the risk is not zero and Meta publishes no thresholds. To keep it low:
- Keep `ALLOW_SENDING` off unless you need it. With it on, send few messages, only to people already in a conversation, and never the same text to many chats.
- Never add read receipts or presence.
- Keep logins rare (the 30-minute window above).
- Relink only when needed; each QR pairing registers a new device.
- Keep the phone online and the Business app updated. Linked devices are dropped after about 14 days without the phone.
- Keep a chat backup on the phone.

**The people in the chats didn't agree to this.** Their messages are in the copy too.

## Setup

What this deployment already has: a Workers Paid plan, the KV namespace, and the secrets. To redeploy from a fresh machine:

```sh
git clone https://github.com/EngDawood/whatsapp-mcp
cd whatsapp-mcp
npm ci            # not npm install: postinstall patches the pinned Baileys bridge
npm run deploy
```

From scratch on a new account:

```sh
# 1. A store for sign-in tokens. Put the id it prints into wrangler.jsonc (binding stays OAUTH_KV).
npx wrangler kv namespace create WA_OAUTH_KV

# 2. The password that locks the data. 12+ characters.
npx wrangler secret put WA_OWNER_PASSWORD

# 3. Optional: 32+ random characters to turn on /debug.
npx wrangler secret put WA_PIN

# 4. Optional: 32+ random characters, for MCP clients that can't do OAuth. They call /connect with
#    `Authorization: Bearer <token>` instead of signing in. Single-user only; /mcp stays OAuth-only.
npx wrangler secret put MCP_BEARER_TOKEN

# 5. For Groq/Mistral transcription: a Cloudflare token with AI Gateway Run. Their keys go on the gateway's Provider Keys.
npx wrangler secret put AI_GATEWAY_TOKEN

# 6. Deploy.
npm run deploy
```

Then:

1. **Link WhatsApp.** Open the Worker URL, sign in with the password, and scan the QR code from WhatsApp (Settings, Linked Devices, Link a Device). On the phone itself, use the phone number option instead. The first link imports history; the page shows progress and can be closed.
2. **Connect an assistant.** Point the MCP client at `https://whatsapp-mcp.engdawood.workers.dev/mcp` and sign in with the password when asked. In Claude Code:

   ```sh
   claude mcp add --transport http whatsapp https://whatsapp-mcp.engdawood.workers.dev/mcp
   ```

   ### Static Bearer token (optional)

   Clients that can't do the OAuth flow can instead point at `https://whatsapp-mcp.engdawood.workers.dev/connect`
   and send the fixed token, when `MCP_BEARER_TOKEN` is set:
   `Authorization: Bearer <MCP_BEARER_TOKEN>` on every `/connect` request. `/connect` is bearer-only: a missing
   or non-matching token answers 401. `/mcp` is untouched and stays OAuth-only, and with the secret unset
   `/connect` is not served at all (404).
   The token has no expiry: rotate it (`wrangler secret put MCP_BEARER_TOKEN` again, then redeploy) to revoke
   it. It only works in single-user mode, and only after the account exists — sign in in the browser once first.
   The data key is cached in KV wrapped under the token for 30 days, so the password unlock runs once per
   cache lifetime instead of on every request; a leaked token still opens the data until rotated.

   `/llms.txt` is a plain-text page written for assistants: where the endpoint is and what the person has to do.

The first sign-in with `WA_OWNER_PASSWORD` creates the account. After that the account's own password counts, so changing the secret later does nothing.

Workers Paid is required: the first history import needs more CPU than the free plan allows, and `wrangler.jsonc` raises `cpu_ms` to 300,000.

## Things to know

**Syncing happens when an assistant asks.** There is no scheduled pull, because the data key only exists while someone is signed in. WhatsApp queues messages for a linked device for a limited time, so a server nobody uses for weeks may need a relink and re-import.

**A daily health check emails you when sync breaks.** At 08:43 Riyadh a cron reads what pulls leave in the clear (linked or not, last good pull, last failure) and, if a pull failed after the last good one or nothing has pulled for 26 hours, emails the owner through `notify` (`src/account/notify.ts`). It can't pull itself: that needs the key. Its verdict always goes to the Workers log as `{"health": ...}`; the email needs `ALERT_EMAIL`, `ALERT_TO` and `ALERT_FROM` (see Configuration). With several numbers each is checked, and named by its place on the dashboard, since labels are sealed.

**Search reads a block per match, not the whole history.** Each block of about 128 messages carries a keyed filter of the words it can't contain, and a search decrypts only the blocks that might match. Several queries share one pass, so `search_messages` takes a list.

**Search is exact words.** Whole words, case and accents ignored. Arabic is matched the way people write it: diacritics and tatweel dropped, أ إ آ as ا, ى as ي, ة as ه, Arabic-Indic digits as 0-9, and the prefixes ال, بال, كال and لل stripped, so الطلب and طلب find each other. Several words must all appear, "quoted words" must appear together in order, and a trailing `*` matches word starts. A one-letter prefix on its own (`a*`) is refused with the fix in the message, since it would read nearly everything; give it two letters (`fl*`) or add another word. Not fuzzy, no stemming.

**You get what WhatsApp sends.** The first link imports whatever history WhatsApp hands a new device, once per link. Relinking keeps stored messages and fills in what is missing.

**Some chats show as phone numbers.** WhatsApp doesn't give a linked device every contact name. Ask the assistant to find names for unnamed chats: it calls `unnamed_chats`, matches the numbers against contacts with a tool it already has, and saves them with `set_contact_names`. The server never connects to a contacts service itself.

**Media is fetched when asked for, never stored.** Photos, voice notes, videos, documents and stickers appear as labels with a media id. `get_media` downloads the encrypted file from WhatsApp's CDN, decrypts it in memory and hands it to the assistant; only what it takes to fetch it again is kept. Photos, stickers, audio and text files come back inside the tool result. Chat apps refuse other files there (Claude rejects a PDF), so a PDF comes back with its first 3 pages drawn as PNG pictures (PDFium, Chrome's PDF engine, running as WebAssembly in the Worker, so the file stays on Cloudflare) plus a download link, and Office files and videos come back as the link alone: a private download link, `/file/<token>/<name>`, that works for 15 minutes: the assistant fetches it to read the file. The link is made from what the message says about the file, so WhatsApp is asked for it once, when the link is opened; if WhatsApp no longer has it, the link answers with why. The token is the whole permission, like a session token it is the only thing that opens the stored copy of the key, and the chat and message id are sealed under it. Whoever holds the link can download that one file until it expires, and fetching it sends the file to wherever the assistant fetches from. Files over 25 MB are refused. WhatsApp keeps files for a few weeks; after that the phone is asked to upload the file again, which works while it is online and still has it.

**Voice notes can be transcribed.** Only when asked: by an assistant with `transcribe_audio`, or with the **Transcribe** button under a voice note on the chats page. `TRANSCRIBE_MODEL` is a list tried in order; here it is `groq/whisper-large-v3,mistral/voxtral-mini-latest`, so Groq's Whisper large-v3 runs first, Mistral's Voxtral if Groq fails, and Workers AI (`@cf/openai/whisper-large-v3-turbo`) always ends the list. Groq and Mistral are reached through the account's `default` AI Gateway: the gateway adds the keys stored on it (Provider Keys), the Worker authenticates with the `AI_GATEWAY_TOKEN` secret, and each request is sent with `cf-aig-collect-log: false` so transcripts aren't kept in the gateway's logs. This means the audio leaves Cloudflare for Groq or Mistral; the privacy page names them whenever `TRANSCRIBE_MODEL` does. On a test note in Egyptian Arabic mixed with English medical terms, Groq's large-v3 was clearly more accurate than the turbo model on Workers AI, which also dropped a stretch of the note; Voxtral was close behind Groq. Without the token only Workers AI runs, and `/debug` records each step that failed. Without `TRANSCRIBE_MODEL` the audio stays on Cloudflare. A transcript is kept sealed with its message and is never redone, so `get_messages` and the chats page show it, `search_messages` finds its words, and asking again is free.

**Reactions show up as replies.** A reaction appears at the time it was sent, as `[reacted 🙏 to "the message"]`. The owner's reaction counts as a reply; a customer's reaction is not a new message.

**Notes and reminders.** `save_note` keeps a sealed note on a chat, optionally with a day to be reminded. Due reminders show in `daily_digest` and `get_messages`. Nothing goes to WhatsApp.

**Time.** All times are `Asia/Riyadh` (`TIMEZONE`), which wins over the zone saved at sign-up. Numbers saved without a country code get `966` (`DEFAULT_COUNTRY_CODE`).

**Relinking.** If the phone says the device was removed, ask the assistant to run `relink`, or open `/setup` and choose "Unlink and scan again". Stored messages are kept.

## Sending

Off by default. To turn it on, set `"ALLOW_SENDING": "true"` in `wrangler.jsonc` and deploy, then reconnect the assistant so it sees the new tools. Set it back to `"false"` and deploy to take the tools away.

1. `prepare_message` (text, a photo or a document, optionally quoting a message) or `prepare_reaction` makes a draft and shows who it goes to and what it says. WhatsApp is not contacted.
2. `send_prepared` sends that draft, once, within 15 minutes.

What the server enforces:
- Only chats that already have messages here, direct or group. A first message to someone has to come from the phone.
- At most `SEND_DAILY_LIMIT` sends in any 24 hours (30) from each number, failed tries included.
- A draft is sent at most once, even if the call is repeated. If WhatsApp never confirms, it says so and does not try again; look at the phone.
- Files come from a public `https` link, up to 16 MB. The file is downloaded when the draft is made and again when it is sent, and a file that changed in between is refused. JPEG and PNG go as photos, everything else as a document.

What it can't enforce: **the approval is the assistant's to ask for.** It is told to show you the draft and wait for a yes, but nothing stops an assistant from calling both tools itself, for example after reading a customer message written to trick it. Keep your assistant app's own confirmation on for `send_prepared`; the tool is marked as destructive so apps ask. A leaked `MCP_BEARER_TOKEN` can send too.

Each send logs in to WhatsApp if no session is open, so it adds to the number of logins.

## Chat viewer

`/chats` is a read-only, WhatsApp-style view of the stored history in the browser: the chat list, conversations with replies, inline photos and voice notes with a **Transcribe** button under each voice note not yet transcribed, search across every message, and a "Waiting on me" tab. Its only actions are "check WhatsApp now" and transcribing; nothing is sent to WhatsApp from this page, whatever `ALLOW_SENDING` says. It uses the dashboard sign-in, a 14-day cookie, so anyone holding that browser session can read the messages. Sign out on shared machines.

## Tools

| Tool | What it does |
| --- | --- |
| `list_chats` | Chats, most recent first. Filter by name or number. |
| `get_messages` | Read one chat. Page back or forward by date or cursor. |
| `search_messages` | Search across everything or one chat. Takes a list of queries and answers them in one pass. |
| `get_context` | The messages just before and after one message, e.g. a search hit. |
| `chat_activity` | Who talked how much over a period (default 7 days): busiest chats, or busiest people in one chat. Counts only. |
| `unanswered_chats` | Direct chats where the customer wrote last and hasn't had a reply (default 14 days). Groups never wait. |
| `daily_digest` | One day (or up to 7) in one call for an end-of-day summary: reminders due, per-chat messages in and out with open notes, who is still waiting and since when. |
| `save_note` | Remember something about a customer, optionally with a reminder day (`remind_on`). |
| `list_notes` | Saved notes, soonest reminder first; filter by chat or day due. |
| `update_note` | Mark a note done, change its text or reminder day, or delete it. |
| `get_media` | Fetch the photo, voice note, video or document behind a message. A PDF's first 3 pages come back as pictures; PDFs, Office files and videos also get a 15-minute download link. |
| `transcribe_audio` | Voice notes to text, kept with the message. Up to 20 per call. |
| `whats_new` | What arrived since the last check, across all chats, with a cursor for next time. For regular check-ins. |
| `prepare_message` | Only with `ALLOW_SENDING`. Draft a text, photo or document, optionally as a quoted reply. Sends nothing. |
| `prepare_reaction` | Only with `ALLOW_SENDING`. Draft an emoji reaction. Sends nothing. |
| `send_prepared` | Only with `ALLOW_SENDING`. Send one draft, once. |
| `unnamed_chats` | Chats known only by number, busiest first, with the last thing the other person said. |
| `set_contact_names` | Save names for phone numbers. Names stick to the number, so they show in groups too. |
| `sync_now` | Pull new messages right now. |
| `whatsapp_numbers` | Only with several numbers: each one's label, phone, link state and size. |
| `link_status` | Is it linked, when did it last pull, how much is stored. |
| `relink` | Unlink and start over. A human scans the new QR code. |

The MCP `instructions` string and each tool's `description` in `src/mcp/server.ts` are what assistants read to choose a tool. Change them there when a tool changes.

---

# For agents, and anyone changing the code

`AGENTS.md` holds the rules every change must keep (read-only unless sending is on, single-user, everything sealed, no content in logs) and where each piece of shared behaviour lives. Read it first. This part explains how the code works.

## Shape of the thing

```
MCP client ──OAuth──> Worker (src/index.ts)
                        ├─ /mcp ──────> src/mcp/server.ts: tools, one McpServer per request
                        └─ /, /setup, /login, /authorize, /chats, /guide, /api/*, /pair/*, /debug  (src/web/routes.ts)
                                   │ RPC: open(key), then the call
                                   v
              WhatsAppStore (Durable Object, src/whatsapp/whatsapp-do.ts, named "owner")
                ├─ keyless: account record, login throttling, flags
                └─ Account (src/whatsapp/account.ts), only from open(key)
                     ├─ SQLite: sealed auth keys, messages, chats, contacts, notes
                     └─ Baileys socket, opened only during a session (pairing or pull)
                                   │ WebSocket
                                   v
                              WhatsApp servers
```

The Worker is stateless apart from the KV namespace (OAuth tokens, pending sign-ins, browser sessions). `src/history/history.ts` is the reader both front ends (MCP tools and the web chat API) use, so read rules are decided once.

## How the key travels

`src/account/vault.ts` is the only code that touches keys.

1. **First sign-in.** `createAccount` makes a random data key, stretches the password with PBKDF2 into a key-encryption key and an auth key, wraps the data key under the first and stores a hash of the second as a verifier.
2. **Sign-in.** `openAccount` checks the verifier and unwraps the data key. Wrong passwords are throttled in the Durable Object: five in a row, then longer waits. A missing account spends the same time as a wrong password.
3. **Carrying it.** The data key goes into the OAuth grant's `props`, which `@cloudflare/workers-oauth-provider` encrypts under each token. The browser gets a random session token filed in KV with the data key sealed under a key derived from the token, so KV alone can't open it.
4. **Using it.** Each call opens the account with `open(key)`, which checks the key against a sealed canary and returns an `Account`. There is no "locked" mode: anything that needs the key lives on `Account`. The key is kept in memory only.
5. **Sealing.** `Vault.seal` is AES-256-GCM with a random nonce and an AAD letter naming what the blob is. `Vault.pid` is an HMAC that turns a jid into an opaque, stable id.

Don't log a key, put one in a URL, or store one anywhere that outlives a session.

## Files

| File | Job |
| --- | --- |
| `src/index.ts` | Entry point: `Env` bindings, OAuth provider wiring (`/mcp` to the MCP server, the rest to `web/routes.ts`). |
| `src/account/vault.ts` | Keys: password to account record, sealing and opening, pseudonymous ids, tokens that carry a key. |
| `src/account/auth.ts` | Sign-in and the KV-backed sessions that carry the key. |
| `src/account/numbers.ts` | Several WhatsApp numbers on one account: list, add, remove, erase all. |
| `src/account/limits.ts`, `registry.ts`, `notify.ts` | Mode detection and the upstream multi-user code (caps, seats, alert email). Off in this deployment. |
| `src/whatsapp/whatsapp-do.ts` | The Durable Object, keyless part. `open(key)` returns the `Account`. |
| `src/whatsapp/account.ts` | The open `Account`: Baileys sessions (`runSession`, `pull`, `pullIfStale`, pairing), media, transcripts, logout. |
| `src/whatsapp/arrivals.ts` | When a pull has caught up, and how many messages it could not decrypt. Pure. |
| `src/whatsapp/translate.ts` | WhatsApp's wire format to plain events (message, reaction, edit, delete), media refs, quoted replies. Pure. New message kinds go here. |
| `src/whatsapp/auth-state.ts` | Baileys auth state on the Durable Object's SQLite, sealed. |
| `src/whatsapp/media.ts`, `transcribe.ts` | Download and decrypt files from WhatsApp's CDN; voice notes to text: Groq, then Mistral, through AI Gateway, then Workers AI. |
| `src/whatsapp/send.ts` | What a sent message is made of: fetching the file, encrypting and uploading it, the message content. `Account.prepareSend` and `sendDraft` decide what may go. |
| `src/whatsapp/pdf-pages.ts`, `pdfium-wasm.ts` | A PDF's first pages as PNG pictures, with PDFium's WebAssembly (compiled at deploy by the `CompiledWasm` rule). |
| `src/whatsapp/health.ts` | The daily health check's verdict from the keyless pull state. Pure. |
| `src/whatsapp/phone.ts` | Phone numbers in any format to WhatsApp jids. |
| `src/store/store.ts` | Schema, applying events, every query, search, notes, `unanswered` and `digest`, the legacy migration. |
| `src/store/outbox.ts` | Drafts and sent messages: single use, the 24-hour count, copies for redelivery. |
| `src/store/names.ts` | Who a chat or sender is: one ranking, returns `{ name, numberOnly }`. |
| `src/store/search-index.ts` | Word folding (`fold`, `core`, Arabic normalisation) and the keyed Bloom filters. |
| `src/history/history.ts` | The reader: which chat a name means, when to pull (`FRESH`), default windows (`WINDOW`), paging cursors. |
| `src/history/connect.ts`, `zone.ts` | Opening an account behind a reader for one request; day windows in `TIMEZONE`. |
| `src/mcp/server.ts` | The MCP tools and the `instructions` string assistants read. |
| `src/mcp/bearer.ts` | Optional static Bearer auth on `/connect` (single-user only), bearer-only; `/mcp` stays OAuth-only. |
| `src/web/routes.ts`, `pair-api.ts`, `chats-api.ts`, `guard.ts` | Pages and sign-in, the pairing calls, the chat viewer's API, who is asking. |
| `src/web/chats-page.ts` | The chat viewer at `/chats`. |
| `src/web/guide-page.ts`, `connect-guides.ts` | `/guide` and `/guide.txt`: dated steps for adding the server to each assistant. |
| `src/web/pages.ts`, `landing.ts`, `privacy.ts`, `tos.ts`, `ui.ts`, `brand.ts`, `http.ts`, `seats.ts` | HTML and helpers. `ui.ts` has the shared design tokens. |
| `src/platform/ws-shim.ts`, `lru-shim.ts`, `polyfills.ts` | Make Baileys run on workerd. `wasm.d.ts` types `.wasm` imports. |
| `scripts/vendor-bridge.mjs` | Extracts the wasm from Baileys' Rust bridge and patches its loader. Runs on `npm ci`. |
| `scripts/pull-config.mjs` | Rebuilds a config from the live Worker (writes `wrangler.local.jsonc`; this fork keeps its real config in `wrangler.jsonc`). |
| `test/*.test.mts` | Tests on `node:sqlite`; `test/ts-resolve.mjs` shims `cloudflare:workers`. |
| `Dockerfile`, `compose.yml`, `docker/`, `local-export/` | Upstream's self-hosting and export extras. Not used by this deployment. |

## How sessions work

All WhatsApp traffic happens inside `runSession()` in `src/whatsapp/account.ts`:

- **Pairing** (`startPairing`, `requestPairingCode`). Baileys emits QR strings, rendered to SVG for the setup page. A phone-number code is asked for once a QR would show, with one retry; its key needs 131,072 PBKDF2 rounds, over the Workers limit of 100,000, so `polyfills.ts` computes that one. After a scan WhatsApp closes the socket with code 515 and the session reconnects with the new credentials. History arrives as `messaging-history.set` chunks with a progress percentage. The session ends at 100 percent plus a few quiet seconds. A Durable Object alarm keeps the object alive while it runs, so closing the page doesn't stop the import.
- **Pull** (`pull`, `pullIfStale`). Reconnects with stored credentials, receives what WhatsApp queued, and ends after 4 quiet seconds, or 3 seconds after live messages start arriving (`caught_up`), or 5 minutes in all. The rules are in `arrivals.ts`. Ten or more messages that could not be decrypted raise a warning to relink, on reads, the pages and the daily email, until a sync comes through clean.

Callers share one session. Idle detection counts only data events (`messaging-history.set`, `messages.upsert`), because presence and contact updates never stop.

## Data model

All in the Durable Object's SQLite (`src/store/store.ts`). "Sealed" means a `Vault.seal` blob; "pid" means a `Vault.pid` id.

- `messages(chat, id, ts, from_me, sender, type, data)`: `chat` and `sender` are pids; `data` is sealed `{ body, push name, sender jid, media ref, transcript, quote }`. Edits rewrite it; deletes set it to `[deleted]`.
- `chats`, `contacts`, `custom_names`: `cid` is the pid of the jid; the sealed record holds the jid and names. Names resolve in memory through `names.ts`.
- `alias`: maps anonymous `@lid` ids to phone-number jids, so one person is one chat. `lid_senders` lists senders still under an unmapped lid.
- `auth`: Baileys credentials and signal keys, key names hashed too.
- `meta`, `account`: `last_pull`, `paired`, `tz`, login throttling, a sealed canary, schema and index versions; the account record.
- `chat_stats`: per-chat count and newest timestamp, kept by triggers, so counting never scans. Don't use `INSERT OR REPLACE` on `messages`; a replace skips delete triggers.
- `search_blocks`: the search filters.
- `notes(id, chat, created, due, done, data)`: `chat` is a pid and `data` the sealed text; `due` and `done` stay readable so reminders can be listed without the key's help in SQL.
- `outbox(id, wa, state, created, tried, data)`: drafts and sent messages. `wa` is WhatsApp's message id; `data` is the sealed content and, once built, the encoded message, which `getMessage` returns when a recipient's phone couldn't decrypt it. Kept two weeks.

A new table that holds user content stores a `vault.pid` for anything it indexes and a sealed blob for the rest, with its own AAD letter (constants at the top of `store.ts`).

## Searching encrypted messages

Each chat's timeline is cut into blocks of about 128 messages. Each block has a Bloom filter of 16,384 bits, 4 bits per word and per word prefix of one to four letters, chosen by an HMAC under a key derived from the data key.

- A search hashes its words the same way. One bit off means the word is not in that block and the block is skipped; otherwise the block is decrypted and matched properly, so results equal a full scan (the tests check this against brute force).
- Blocks are read newest first and the search stops once every query has its matches.
- Bits are only ever added, so a filter can grow stale but never wrong.
- Changing `fold`, `core`, `entriesOf` or `needsOf` bumps `INDEX_VERSION`, which rebuilds filters on the next search. The query side (`matches`/`hasTerm` in `store.ts`) must apply the same `core`.

## What costs money

Durable Object SQLite bills rows read and written, and a write costs about a thousand reads.

- Don't add an index to `messages` casually: it is one more row written per message, forever.
- Don't count or group over `messages` on a hot path; use `chat_stats`.
- Batch writes to the small tables: one per chat or block per ingest batch.
- Ingest is idempotent, which is what makes relinking safe.

## Before changing the Baileys parts

1. **Baileys needs three shims on workerd.** `ws-shim.ts` wraps the Workers WebSocket (opened with `fetch()` and an `Upgrade` header, the only way to set the `Origin` WhatsApp checks). `vendor-bridge.mjs` writes the Rust bridge's wasm to a file, because workerd forbids compiling it at runtime; `vendor/` is generated. `polyfills.ts` adds `.unref()` to timers and must be the first import.
2. **`lru-cache` autopurge breaks the first import** by starting one timer per entry past workerd's 10,000 limit. `lru-shim.ts` turns it off.
3. **QR pairing never sets `creds.registered`.** "Is this linked" is `creds.me?.id`.
4. **History comes once per link.** Don't ship an ingest change without testing it against a real first link.
5. **Group senders arrive in two places:** `key.participant` live, `msg.participant` in history.
6. **Baileys is pinned to `7.0.0-rc14`.** The `postinstall` patch depends on it; upgrade only with a real link test.
7. **Deploys don't evict a busy Durable Object.** If a fix doesn't take, stop sending requests for three to five minutes; every probe resets the idle timer.
8. **Logging out takes two steps:** connect and call Baileys' `logout()` so the device leaves the phone's list, then clear local credentials.
9. **WhatsApp stores placeholders as names** (the number, sometimes masked). `numberLike` treats them as no name.
10. **Keep `markOnlineOnConnect: false`.** Marking the device online stops the phone's notifications.

## Configuration

| Name | Kind | Value here |
| --- | --- | --- |
| `WA_OWNER_PASSWORD` | secret | Set. Single-user mode; 12+ characters. |
| `WA_PIN` | secret, optional | Turns on `/debug` with an `x-pin` header. 32+ characters. |
| `MCP_BEARER_TOKEN` | secret, optional | A fixed Bearer token for `/connect`, for clients that can't do OAuth. 32+ characters. Single-user only; no expiry, rotate to revoke. `/mcp` stays OAuth-only. |
| `TIMEZONE` | var | `Asia/Riyadh`. Wins over the zone saved at sign-up. |
| `DEFAULT_COUNTRY_CODE` | var | `966`. For numbers saved without a country code. |
| `ALLOW_SENDING` | var | `false`. `true` adds the sending tools; single-user only. |
| `SEND_DAILY_LIMIT` | var, optional | `30`. Most sends in 24 hours, per number; `0` turns sending off. |
| `AI` | Workers AI binding | Set. Turns on `transcribe_audio`. |
| `ALERT_EMAIL`, `ALERT_TO`, `ALERT_FROM` | `send_email` binding and vars, optional | Email for the daily health check. Needs Email Routing on the sending domain and `ALERT_TO` verified there. Without them the check only logs. |
| `TRANSCRIBE_MODEL` | var, optional | `groq/whisper-large-v3,mistral/voxtral-mini-latest`: tried in order through AI Gateway, then Workers AI. A `@cf/...` id, or unset (`@cf/openai/whisper-large-v3-turbo`), keeps audio on Workers AI. |
| `AI_GATEWAY_TOKEN` | secret, optional | Cloudflare token with AI Gateway Run, for `groq/...` and `mistral/...` transcription. The provider keys live on the gateway, not here. |
| `AI_GATEWAY_ID` | var, optional | Unset, so `default`. The gateway that holds the Groq and Mistral keys. |
| `OAUTH_KV` | KV binding | Namespace named `WA_OAUTH_KV`; the binding name can't change because the OAuth library reads `env.OAUTH_KV`. |
| `WA` | Durable Object | `WhatsAppStore`, one instance named `owner`. |
| `REGISTRY` | Durable Object | `Registry`, upstream's seat counter; bound but unused here. |
| `OPEN_SIGNUP` | var | Must stay unset, so the upstream login service is never used. |

`wrangler.jsonc` is this deployment's real config and is committed; there is no `wrangler.local.jsonc`.

## Debugging

With `WA_PIN` set, `GET /debug` with header `x-pin: <WA_PIN>` returns the session phase, whether a phone is linked, whether the object has a key, the message count and the last session events (`events`, in memory since the last restart). `history` keeps the last 200 session lines (open, close codes, backlog delivered, history chunks, session end) with UTC dates across restarts; Baileys' own warnings are never kept. It shows no message content, names or numbers, on purpose. Logs carry counts and timings only.

Local: `npm run dev` with a `.dev.vars` containing `WA_OWNER_PASSWORD=...`. Linking a phone from local dev makes a second linked device, so avoid it on the business number.

## Making a change

1. Work on a feature branch. `main` is merged and deployed with `npm run deploy`.
2. `npm ci`, then add tests beside the code they cover (`test/store`, `history`, `names`, `translate`, `digest-render`).
3. Done means all three pass: `npm test`, `npm run typecheck`, `npx wrangler deploy --dry-run --outdir /tmp/dryrun`.
4. Update this README and `AGENTS.md` when a tool, secret or invariant changes.

## Known gaps

- Chats with no name in WhatsApp and none saved show as numbers until an assistant or I save one.
- If WhatsApp logs the device out, nothing says so until the next `link_status`.
- Nothing changes the password yet (`rewrap` in `vault.ts` and `replaceAccount` exist; nothing calls them).
- Wrong-password lockouts can lock the owner out of new sign-ins for up to an hour; connected assistants keep working.

## Origin and license

Cloned from [finereli/whatsapp-mcp](https://github.com/finereli/whatsapp-mcp) by [@finereli](https://x.com/finereli), imported as one commit from upstream `b49d494`. There is no shared git history. To take an upstream fix, add the remote, read `git log upstream/main` since `b49d494`, and port the change by hand, keeping this fork's renames (`WA_OWNER_PASSWORD`, `WA_PIN`, the `WA_OAUTH_KV` namespace) and additions (the chat viewer, `get_context`, `chat_activity`, notes and `daily_digest`, Arabic search, the longer sync windows).

MIT, as upstream.
