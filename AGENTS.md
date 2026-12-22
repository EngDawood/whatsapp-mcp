# whatsapp-mcp (EngDawood fork)

A single-user MCP server, read-only unless `ALLOW_SENDING` is on, over the owner's WhatsApp Business chats, running on the owner's Cloudflare Workers Paid account at `https://whatsapp-mcp.engdawood.workers.dev`. The owner's assistant (Meta Muse, Claude) uses it for an end-of-day summary, reminders about customers waiting on a reply, and notes about customers. Imported as one commit from [finereli/whatsapp-mcp](https://github.com/finereli/whatsapp-mcp) (MIT); `README.md` documents this deployment (setup, tools, ban-risk practice) and the architecture, crypto and data model; upstream's multi-user and Docker docs were dropped from it.

## Invariants

Hold these on every change:

- **Read-only to WhatsApp unless the owner turns sending on.** `ALLOW_SENDING` is off by default, and off means the sending tools aren't registered and `Account` refuses (`sendLimitOf` in `src/account/limits.ts`). Marking read and editing on WhatsApp stay out; the session runs with `markOnlineOnConnect: false` so the phone keeps notifying.
- **Sending is two steps and bounded.** `prepareSend` drafts, `sendDraft` sends a draft at most once; existing chats only, `SEND_DAILY_LIMIT` per 24 hours for each number, no bulk tool. After a message may have left the server it is never retried automatically. Both live in `src/whatsapp/account.ts`, the drafts in `src/store/outbox.ts`, the wire content in `src/whatsapp/send.ts`.
- **Single-user mode.** Sign-in is the `WA_OWNER_PASSWORD` secret; `OPEN_SIGNUP` stays unset, so the finereli login service is never used.
- **Numbers never mix.** Each WhatsApp number is its own Durable Object (`owner`, `owner#2`, ...) opened with the one data key; the main one keeps the list, labels sealed (`src/account/numbers.ts`). A request picks one with `Identity.slot`, `?n=` or the tools' `number`. Something malformed or unknown is refused, never read as the main number. A tool call for another number runs on a server built for that number (`Numbers.open` in `src/mcp/server.ts`); don't switch a shared variable, since calls can overlap.
- **Everything the owner owns is sealed** with the account key (`Vault`): message text, names, notes. A new table that holds user content stores a keyed hash (`vault.pid`) for anything it indexes and a sealed blob for the rest, with its own AAD letter (see the constants at the top of `src/store/store.ts`).
- **Audio leaves Cloudflare only by choice, and only when asked.** Voice notes are transcribed on request (the tool or the chats page button), never on arrival. `TRANSCRIBE_MODEL` lists `groq/...` and `mistral/...` steps tried in order through AI Gateway with logging off per request, then Workers AI; the privacy page and the `transcribe_audio` description name the providers from that setting. A new outside provider is added in `GATEWAY_PATHS` and `PROVIDER_NAMES` in `src/whatsapp/transcribe.ts`.
- **Files leave only through a short link the assistant asked for.** `get_media` returns what chat apps accept inline (images, audio, text); a PDF also gets its first pages drawn as PNGs in the Worker (`src/whatsapp/pdf-pages.ts`, PDFium WebAssembly); anything else is a `/file/<token>/<name>` link (`mintFileLink` in `src/account/auth.ts`, 15 minutes). The KV entry holds the key wrapped and the chat and message id sealed under the token, never in the clear. The link is made from the stored media ref (`Account.mediaInfo`) without downloading; the bytes are fetched from WhatsApp on each download and never stored.
- **Logs carry counts and timings only.** Message content, names and numbers stay out of `console.log` and the `/debug` events.

## Names that look renamable but aren't

- Secrets are `WA_OWNER_PASSWORD` and `WA_PIN` (upstream: `OWNER_PASSWORD`, `PIN`), plus `AI_GATEWAY_TOKEN` for Groq/Mistral transcription (the provider keys are stored on the AI Gateway, not in the Worker) and the optional `MCP_BEARER_TOKEN` — a fixed Bearer token for `/connect`, single-user only, served in `src/mcp/bearer.ts` on `/connect` only; `/mcp` stays OAuth-only, with the data key cached wrapped under it in KV (see `bearerIdentity` in `src/account/auth.ts`).
- The KV namespace is named `WA_OAUTH_KV` in the account, but its **binding** stays `OAUTH_KV`: `@cloudflare/workers-oauth-provider` reads `env.OAUTH_KV` and has no option to change it.
- `wrangler.jsonc` is this deployment's real config (KV id, `TIMEZONE=Asia/Riyadh`, `DEFAULT_COUNTRY_CODE=966`) and is committed; there is no `wrangler.local.jsonc`.

## Layout

`src/` is split by concern: `account/` (keys, sign-in, seats), `whatsapp/` (the Durable Object, the open `Account`, the WhatsApp session and wire format), `store/` (SQLite, names, search filters), `history/` (the reader both front ends use), `mcp/` (tools), `web/` (pages and the chat viewer), `platform/` (workerd shims). The README's file table lists each file.

- **Keyed vs keyless.** `WhatsAppStore` holds only what needs no key. Everything keyed lives on `Account`, which only `open(key)` returns; there is no "locked" mode to forget about.
- **Read rules live in `src/history/history.ts`.** Which chat a name means, when a read pulls first, default windows (14 days unanswered, 7 days activity) and paging cursors are decided there. The MCP tools and the web chat API format results; they don't re-decide these.
- **Names live in `src/store/names.ts`.** Chat and sender names use one ranking; ask it for `{ name, numberOnly }` rather than parsing a label.
- **WhatsApp's wire format lives in `src/whatsapp/translate.ts`.** New message kinds are added there as events; the store only applies events.

## Behaviour that lives in more than one place

- **Search tokens.** `fold` and `core` in `src/store/search-index.ts` decide what a word is (Arabic normalisation, definite-prefix stripping). Any change to them, or to `entriesOf`/`needsOf`, bumps `INDEX_VERSION` so existing stores rebuild their filters on the next search; the query side (`matches`/`hasTerm` in `src/store/store.ts`) must apply the same `core`.
- **Time.** `TIMEZONE` wins over the zone saved at sign-up (`WhatsAppStore.timezone`). Day windows for tools come from `src/history/zone.ts`.
- **Waiting on a reply.** `unanswered` and `digest` in `src/store/store.ts` share one rule: the owner's reaction counts as a reply, the customer's reaction is not a new message, groups never wait.
- **Pull failures.** A pull's reason is shown in five places: `refresh` in `src/history/history.ts`, `link_status` and `sync_now` in `src/mcp/server.ts`, the chats page status line, the dashboard card (`card` in `src/web/pages.ts`), and the daily email in `src/whatsapp/health.ts`. A new failure reason that needs specific advice (like `no_backlog_signal` → relink) goes in all of them.
- **Tools that need the number named.** With several numbers, a new tool that sends, or takes an id that can repeat across numbers, goes in `NAME_THE_NUMBER` in `src/mcp/server.ts`. A `whats_new` cursor carries its number instead (`n123.2`) and is refused on any other.
- **Undecrypted messages.** The warning (`Arrivals` in `src/whatsapp/arrivals.ts`, kept as `undecrypted` in meta) shows in the same five places, and in `refresh` as `warning`, not `error`: the pull itself worked.
- **The `messages_ts` index stays.** Upstream dropped it, but `digest` and `activity` here read by time across chats.
- **What the pages promise.** Whether the server can send is stated on the consent page, landing page, `llms.txt` and privacy page, and in the MCP `instructions`; each takes it from `sendLimitOf`.
- **Connect steps.** The per-assistant steps live only in `src/web/connect-guides.ts`, ported from upstream's `src/connect.ts`; `/guide`, `/guide.txt` and `llms.txt` read them. Update `checked` when you re-check one. Upstream serves them at `/connect`, which here is the bearer MCP endpoint, so never move them there.
- **Agent guidance.** The MCP `instructions` string and each tool's `description` in `src/mcp/server.ts` are what Muse and Claude read to decide which tool to call. When adding or changing a tool, update them there; that string is the single source of truth for how assistants use the server.

## Making a change

1. Work on a feature branch; the owner merges to `main` and deploys with `npm run deploy`.
2. `npm ci` (not `npm install`): `postinstall` regex-patches the pinned `whatsapp-rust-bridge`, and a different version breaks it.
3. Add tests beside the code they cover: `test/store.test.mts` runs the real `Store` on `node:sqlite`; `test/history.test.mts` checks the reader's rules over a real Store; `test/send.test.mts` runs the sending path on a real `Account` with a fake socket; `test/link.test.mts` covers linking by phone code, catching up, expired media and OAuth scopes; `test/numbers.test.mts` runs two numbers end to end and checks they never mix; `test/names.test.mts` and `test/translate.test.mts` cover those modules alone; `test/digest-render.test.mts` drives the real MCP server in-process through `buildServer` over a History reader, which is how tool output is checked. `npm test` runs every `test/*.test.mts`; `cloudflare:workers` is shimmed in `test/ts-resolve.mjs`.
4. Done means all three are green: `npm test`, `npm run typecheck`, and `npx wrangler deploy --dry-run --outdir /tmp/dryrun` (proves the bundle builds).
5. README tool table and this file updated if a tool, secret, or invariant changed.

## Upstream

There is no shared history with upstream. To take an upstream fix: `git remote add upstream https://github.com/finereli/whatsapp-mcp.git` if missing, `git fetch upstream`, read `git log upstream/main` since `b49d494` (the imported commit), and port the change by hand, keeping the renames and additions above.
