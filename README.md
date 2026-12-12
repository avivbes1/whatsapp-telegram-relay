# whatsapp-telegram-relay

Chat with a Telegram-based assistant **from WhatsApp**. This is a small, no-AI
relay: it bridges one WhatsApp group and one Telegram chat (your assistant bot),
in both directions, logged in to Telegram as **your own user account** (MTProto).

It exists because many assistants are reachable on Telegram but not WhatsApp. If
you'd rather talk to yours from a WhatsApp group, this relay carries messages
across — text, links, images, voice/audio, documents — with idempotency,
edit-settling, long-message splitting, and visible failure notices.

> **No AI model anywhere in this service, and nothing that wakes a model on a
> timer.** It is pure plumbing.

---

## Architecture

```
   You (WhatsApp)                                   Your assistant (Telegram bot)
        │                                                        ▲
        ▼                                                        │
 ┌──────────────────┐   localhost HTTP    ┌───────────────┐  MTProto user  ┌──────────┐
 │ WhatsApp listener │ ──/inbound────────▶ │ whatsapp-     │  session       │ Telegram │
 │ (you provide —    │ ◀─/send-message──── │ telegram-relay│ ◀────────────▶ │  (your   │
 │  owns the WA conn)│   /send-image       │  (this repo)  │                │  account)│
 └──────────────────┘   /send-document     └───────────────┘                └──────────┘
        │  /health                                 │
        │                                          └── SQLite state (message map, last id)
```

- **This repo** is the middle box. It holds the Telegram user session and the
  relay logic.
- **The WhatsApp listener is NOT in this repo.** You provide a service that owns
  a WhatsApp connection and speaks the small localhost HTTP contract below. (Any
  WhatsApp library works — e.g. Baileys / whatsapp-web.js.)

---

## Why a Telegram *user* session (not a bot)

Telegram **bots cannot message other bots.** Your assistant is a bot, so to send
it messages programmatically you must act as a **user** — hence an MTProto user
session (via [GramJS](https://github.com/gram-js/gramjs)). The session file is a
full-account credential; this relay **pins to exactly one peer** (your assistant)
and refuses every send/read to any other chat. It never lists or reads your other
chats.

---

## Hard prerequisites

1. **Node.js 20+.**
2. **A Telegram user account** that can already chat with your assistant bot, and
   **MTProto API credentials** (`api_id` + `api_hash`) from
   <https://my.telegram.org> → *API development tools*.
3. **Your assistant's Telegram bot handle** (e.g. `@your_assistant_bot`).
4. **A WhatsApp "listener" identity + a dedicated group.** The listener must log
   in to WhatsApp as a number that is **not yours** — a second account / bot
   persona (think of it as the assistant's WhatsApp presence). Create a WhatsApp
   group containing **only you and that listener number**. This matters: your own
   messages then arrive at the listener as a *separate participant* (not
   `fromMe`), which is exactly how the relay tells "my messages" apart from the
   relay's own posts (and avoids an echo loop).
5. **A WhatsApp listener service** exposing the HTTP contract below on localhost.

---

## The WhatsApp listener contract (what you must provide)

The listener owns the WhatsApp connection and must:

**Expose (default `http://127.0.0.1:3001`):**
| Method | Path | Body | Purpose |
|---|---|---|---|
| POST | `/send-message` | `{ to, text }` | send text to the group |
| POST | `/send-image` | `{ jid, filePath, caption }` | send an image file |
| POST | `/send-document`| `{ jid, filePath, caption }` | send any other file (allow audio/video types too) |
| GET  | `/health` | — | liveness (any 2xx/4xx = reachable) |

`filePath` is a local path on the same host (this relay writes the file, the
listener reads it).

**Forward inbound:** when a message arrives in the relay group, POST it to this
relay at `http://127.0.0.1:3003/inbound`:

```json
{
  "from": "<group jid>",
  "msgId": "<stable message id>",
  "fromMe": false,
  "senderPhone": "<digits, resolved>",
  "senderLid": "<lid or null>",
  "body": "<text/caption>",
  "type": "chat|image|audio|ptt|video|document|...",
  "mediaPath": "<local file path if the listener archived an attachment, else null>",
  "timestamp": 1700000000000
}
```

The relay applies the "only my messages / ignore fromMe" rule itself — forward
everything in the group and let it decide.

---

## Configuration

All config is read at startup from `~/.instinct-relay/relay.env` (mode `600`),
merged over `process.env`. Secrets and ids live **only** there, never in code or
git. See `.env.example`.

| Var | Meaning |
|---|---|
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | MTProto app credentials |
| `INSTINCT_TG_USERNAME` | your assistant bot handle, e.g. `@your_assistant_bot` |
| `RELAY_GROUP_JID` | the dedicated WhatsApp group's JID |
| `OWNER_PHONE` | **your** WhatsApp number (E.164 digits) — only messages from it are relayed |
| `LISTENER_HTTP` | listener base URL (default `http://127.0.0.1:3001`) |
| `RELAY_PORT` / `RELAY_HOST` | this service's bind (default `127.0.0.1:3003`) |
| `RELAY_STAGE` | `observe` \| `tg2wa` \| `wa2tg` \| `full` (see rollout) |
| `RELAY_MEDIA` | `1` to relay real media, `0` for one-line placeholders |
| `RELAY_SETTLE_QUIET_MS` / `RELAY_SETTLE_MAX_MS` | edit-settle timing |

The session file is written to `~/.instinct-relay/session` (mode `600`); state
(message map, last-seen Telegram id) to `~/.instinct-relay/relay.db`.

---

## Setup

```bash
npm install
# 1. Put your Telegram api_id/api_hash + bot handle in ~/.instinct-relay/relay.env
#    (chmod 600). Also set RELAY_GROUP_JID and OWNER_PHONE.
# 2. Log in to Telegram (interactive — prompts for phone, code, 2FA in YOUR
#    terminal; the session string is saved, never printed):
npm run login
# 3. Start (default stage=observe — logs what it would relay, posts nothing):
npm start          # or run under a process manager (PM2, systemd, ...)
```

`GET /health` returns `{ ok, stage, telegram, listener, counts, ... }` — wire it
into whatever monitoring you use (it reports `degraded` if the session is
missing/revoked; the service stays up rather than crash-looping).

## Rollout (graduate one stage at a time)

| `RELAY_STAGE` | Behaviour |
|---|---|
| `observe` | connect to Telegram, **log only, post nothing** — watch how your assistant behaves |
| `tg2wa` | Telegram → WhatsApp only |
| `wa2tg` | WhatsApp → Telegram only |
| `full` | both directions |

Start at `observe`, read the logs, then move up. Set `RELAY_MEDIA=1` once you
want real files instead of `[photo]`/`[voice note]` placeholders.

---

## For the AI agent setting this up

If you are an assistant/agent configuring this for a human, **do not just run
it** — most of the work is onboarding the human through things only they can do.
Walk them through this, in order, and confirm each before moving on:

1. **Confirm the target.** The human must already use a Telegram assistant that
   is a **bot** (`@handle`). Get that exact handle from them. Verify (at login)
   that it resolves to a real peer before relaying.
2. **Telegram account + API creds.** They need a Telegram **user** account that
   can message that bot. Have them create an app at my.telegram.org → *API
   development tools* and put `api_id`/`api_hash` into `~/.instinct-relay/relay.env`
   themselves (don't ask them to paste secrets into a chat).
3. **The WhatsApp listener identity.** There must be a WhatsApp number that is
   **not the human's** — a second account / bot persona (in the reference
   deployment this was a household assistant called "Lipa"). It is what actually
   connects to WhatsApp. If they don't have one, that's a prerequisite to set up
   first; this repo does not provide it.
4. **The dedicated group.** Have them create a WhatsApp group containing **only
   themselves and the listener number** — nothing else. Get its JID (the listener
   can list it) into `RELAY_GROUP_JID`. Put the human's own WhatsApp number into
   `OWNER_PHONE`.
5. **The listener service.** Confirm a WhatsApp listener is running that exposes
   `/send-message`, `/send-image`, `/send-document`, `/health` on localhost and
   **forwards relay-group inbound messages to `/inbound`** (contract above). If
   none exists, building/adapting one is part of the job.
6. **Login.** The human runs `npm run login` in their own terminal (never relay
   the code/2FA through a chat). The session lands in `~/.instinct-relay/session`
   (mode 600).
7. **Graduate stages with their OK.** Start in `observe`; report what the
   assistant does on Telegram (does it stream by editing messages? use inline
   buttons for approvals? send media? what formatting?). Then move `tg2wa` →
   `wa2tg` → `full`, flipping `RELAY_MEDIA` when they want real media. Keep each
   step behind their explicit approval.

**Things worth checking per assistant (they vary):** whether it uses inline
buttons (if so, map numbered WhatsApp replies to button clicks — the code has a
hook for this); whether it streams replies by editing one message (edit-settle
handles it); how it sends media (some fall back to links). Observe before
assuming.

**Safety invariants to preserve:** the Telegram session is pinned to one peer —
never broaden it; keep secrets in `~/.instinct-relay/*` at mode 600 and out of
git/logs; no AI calls and no model woken on a timer; and the relay group must be
excluded from any other pipeline on the listener side so the private chat isn't
forwarded anywhere else.

---

## Development

```bash
npm test     # unit tests with fake Telegram + WhatsApp clients (no network)
```

Covers the message map / idempotency, edit-settle, 4096-char splitting, TG→WA
formatting, media routing, and the relay orchestration (sender filter, button
clicks, failure notices).

## License

MIT — see [LICENSE](LICENSE).
