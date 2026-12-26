# KaiClaw 🦀

A PicoClaw-like lightweight AI agent harness built to run on KaiOS/GerdaOS —
keypad-first, 240×320, hardware-verified on a Jio F90M running a
self-ported GerdaOS (direct mode, tool calls and the full voice-note loop
confirmed on device, 2026-12-26). Original code, written from scratch: **not** a PicoClaw fork or port
(a Go binary cannot run inside a KaiOS packaged web app). 
[PicoClaw](https://github.com/sipeed/picoclaw) is the inspiration only; no
affiliation.

The twist: **everything runs on the phone** — like ESP-Claw on an ESP32, the
harness holds its own (scoped) API token and calls a cloud model directly.
KaiClaw builds the prompt (soul + remembered facts + recent history), calls
Cloudflare Workers AI, executes tools, feeds results back, and shows every
step in a visible trace (`⚙ todo.add → todo added (#1): buy milk`). No PC,
no home Wi-Fi requirement: if the phone has data, KaiClaw thinks. A tiny
companion on your PC is **optional** — it only adds PC-side tools and a
zero-key mock model for demos.

## Architecture

```
┌─────────────────────────────┐     HTTPS (direct mode)      ┌──────────────────────────┐
│  Jio F90M · GerdaOS/KaiOS   │                              │  Cloudflare Workers AI   │
│                             │  POST .../ai/v1/             │  @cf/openai/gpt-oss-20b  │
│  KaiClaw packaged app       │      chat/completions        │  (free plan: 10,000      │
│  (privileged, systemXHR)    │ ───────────────────────────▶ │   neurons/day)           │
│  · agent loop (max 5 steps) │  {messages, tools}           │                          │
│  · soul + memory summary    │ ◀─────────────────────────── │  · function calling      │
│  · notes / todos / memory   │  {message, tool_calls}       │  · reasoning_effort: low │
│  · Cloudflare token in      │                              └──────────────────────────┘
│    app localStorage         │
│  · local tools on-phone     │     LAN (optional)           ┌──────────────────────────┐
│  · keypad UI + tool trace   │ ───────────────────────────▶ │  Your PC (optional)      │
└─────────────────────────────┘  POST /api/tool              │  companion/server.py     │
                                POST /api/chat (mock/proxy)  │  · PC tools: pc.stats,   │
                                                             │    web.fetch, file.*     │
                                                             │  · mock model, no key    │
                                                             └──────────────────────────┘
```

Mode is automatic: if a Cloudflare Account ID + token are set in Settings,
KaiClaw is in **direct mode** (header: `direct · gpt-oss-20b`). Else if a
companion URL is set, it uses the companion (mock or proxied model). Else it
says "not configured" and points you at Settings. PC tools are only
advertised to the model when a companion URL is configured.

With **no Cloudflare details and no API key**, the optional companion runs a
deterministic **mock model** that still exercises the full loop: ask it to
add a todo, take a note, tell the time, calculate, check the battery or show
PC stats and it emits real tool calls; anything else gets a clearly-labelled
`[mock]` reply. Zero keys, zero spend, fully demoable.

## Quick start

### 1. Get a free Cloudflare Workers AI token

Sign up/sign in at [dash.cloudflare.com](https://dash.cloudflare.com/?to=/:account/ai/workers-ai)
→ **AI → Workers AI → Use REST API** → **Create a Workers AI API Token**
(prefilled Workers AI permissions; shown once — copy it) and copy the
**Account ID** on the same page. No card: the Workers Free plan includes
10,000 neurons/day. Why Cloudflare, and the other free options ranked, are
in [docs/PROVIDERS.md](docs/PROVIDERS.md).

### 2. Install the app (phone)

Build the packages (or use the ones in `dist/`):

```bash
bash scripts/package.sh
```

- **GerdaPKG / OmniSD / Wallace Toolbox**: copy `dist/kaiclaw-gerdapkg.zip`
  to the phone and install it from the file manager / GerdaPKG. (These
  installers expect the OmniSD wrapper — `application.zip` + `metadata.json`
  + `update.webapp`; feeding them the plain zip fails with
  "missing metadata file".)
- **WebIDE**: use `dist/kaiclaw.zip` (plain app package, `manifest.webapp`
  at the zip root) or point WebIDE at the `kaiclaw/` folder.

### 3. Configure it (no T9 token-typing)

Typing a 32-char Cloudflare Account ID + a long API token on a keypad is
miserable, so import them from a file instead:

1. On a PC, copy `kaiclaw.example.json` to `kaiclaw.json` and fill in your
   `account_id` + `api_token` (model defaults to `@cf/openai/gpt-oss-20b`).
2. Copy `kaiclaw.json` to the phone via USB/SD card — SD root or
   `downloads/` both work.
3. On the phone: **SoftLeft** cycles Chat → Notes → Settings, then
   **Import kaiclaw.json (internal / SD)**. It saves the details, shows the
   account's last 4 characters + model (never the token), and runs a live
   test call. Header should read `direct · gpt-oss-20b`.
4. **Delete `kaiclaw.json` from the phone** — the token now lives only in
   the app's localStorage.

Manual entry in Settings (Cloudflare Account ID / API token / Model, then
**Save + test connection**) works too, as a fallback.

> **Model choice matters:** `@cf/openai/gpt-oss-20b` (default) and
> `gpt-oss-120b` run on the Workers **Free** plan with function calling.
> `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, `glm-5.3` and `kimi-k2.x`
> require Workers Paid / prepaid credits — on a Free plan they fail with a
> 403 / paid-plan error. That error means *switch model*, not a broken app.

Back in Chat, try:

- `add todo: buy milk`
- `note: wifi password is on the fridge`
- `remember that my exam is on Friday`
- `what time is it` · `calc 12*8+3` · `battery`

## Voice notes (v0.3)

WhatsApp-style voice notes, direct mode only (the companion/mock cannot
transcribe — the app says so plainly if you try):

1. In Chat, tap **Voice** (or press `*` when you're not typing) and grant
   the microphone prompt the first time (`audio-capture` permission).
2. Speak — the button and status line count up, auto-stop at 60 s.
   Tap **Stop** to send, **SoftRight** to cancel.
3. Your message lands as a voice-note bubble with a **Play 0:07** button;
   Cloudflare Whisper (`@cf/openai/whisper-large-v3-turbo`, native
   `/ai/run/` endpoint — speech models aren't on the OpenAI-compatible
   surface) transcribes it under the bubble, the agent loop runs on the
   transcript, and the reply is **spoken back** automatically.
4. Every assistant reply also has a **Play voice** button (Aura-2,
   `@cf/deepgram/aura-2-en`, fetched lazily on first tap and cached for
   the session; tap again to stop). Settings → **Speak replies automatically**
   extends spoken replies to typed chats too (default
   off — typed chats stay silent unless you tap Play).

Costs against the same free 10,000 neurons/day: transcription
~47 neurons per audio minute (a 10-second note is ~8 neurons), but
Aura-2 speech bills per character — ~2,727 neurons per 1,000 characters,
so a short 100-character spoken reply is ~270 neurons and a capped
400-character one ~1,100. Spoken text is cleaned (no markdown, tool
traces or URLs read aloud) and capped around 400 characters for exactly
that reason. (MeloTTS, the original pick, was deprecated by Cloudflare
on 2026-11-20; Aura-2 is its named replacement.)

Voice-note audio is **session only**: it lives in memory as a playable
bubble until you close the app. Transcripts persist in history like any
message; after a restart old bubbles show the transcript plus
"(audio from earlier session unavailable)" instead of a dead Play button.
Assistant Play buttons keep working after restart — the speech is
regenerated from the saved reply text.

If a build lacks in-page recording (`mozGetUserMedia`/`MediaRecorder`),
KaiClaw falls back to platform dictation (`speech-recognition`
permission, `webkitSpeechRecognition`): transcript only, no playable
bubble, and the status line says so.

### 4. Optional: PC companion (PC tools + mock)

Only needed for `pc.stats` / `web.fetch` / `file.*`, or to demo with the
mock model and no Cloudflare account:

```bash
python3 companion/server.py   # prints e.g. http://192.168.1.10:8765
```

Type that URL into Settings → **Companion URL (optional, PC tools)** and
Save. With Cloudflare details also set, direct mode still does the thinking
and the companion only serves PC tools. With *only* a companion URL, the
companion provides the model too (mock with no key, or any
OpenAI-compatible endpoint — see Companion configuration below and
[docs/PROVIDERS.md](docs/PROVIDERS.md)).

## Keys

| Key | Action |
|---|---|
| SoftLeft | Next screen (Chat → Notes → Settings) |
| SoftRight | Clear input (Chat) / back to Chat · cancel recording |
| Enter | Send (Chat) · Play/Stop on a focused voice button · toggle todo (Notes) · save + test (Settings) |
| `*` | Start/stop a voice note (Chat, when not typing) |
| ↑ / ↓ | Move focus; scrolls chat history when it's focused |
| Backspace | Text editing; outside a text field, back to Chat |

## Tools

On-phone (localStorage-backed, work offline once loaded):

| Tool | What it does |
|---|---|
| `note.add` / `note.list` | Notes on the phone |
| `todo.add` / `todo.list` / `todo.done` | Todos on the phone |
| `memory.set` / `memory.get` | Remembered facts, injected into the prompt |
| `clock.now` | Phone date/time |
| `calc` | Safe arithmetic parser (+ − * / % ^ brackets) — no `eval` |
| `battery` | Battery level when the device exposes it |

On the companion PC (optional; only advertised to the model when a
companion URL is configured, via `POST /api/tool`):

| Tool | What it does |
|---|---|
| `pc.stats` | Host, CPU cores, load, RAM, uptime (no psutil needed) |
| `web.fetch` | Public web page as plain text, 64 KB cap; private/loopback/link-local hosts blocked (SSRF guard, re-checked on redirects) |
| `file.list` / `file.read` | Sandboxed to the companion workspace folder; path traversal blocked, 32 KB read cap |

There is **no shell/exec tool** in v0.3 — deliberately. If it ever lands it
will be approval-gated on the phone, not silent.

Tool names reach the model with underscores (`todo_add`) because
OpenAI-compatible function names cannot contain dots; the phone maps them back
to the dotted form you see in the trace.

## Companion configuration (optional)

| Env var | Default | Meaning |
|---|---|---|
| `KAICLAW_API_KEY` | *(unset = mock mode)* | Model API key |
| `KAICLAW_PROVIDER` | *(unset)* | `cloudflare` = Workers AI preset (chosen primary; see [docs/PROVIDERS.md](docs/PROVIDERS.md)) |
| `CLOUDFLARE_ACCOUNT_ID` | *(unset)* | With the Cloudflare preset, builds the base URL; key = Workers AI token (`CLOUDFLARE_API_TOKEN` also accepted), model defaults to `@cf/openai/gpt-oss-20b` |
| `KAICLAW_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible base URL |
| `KAICLAW_MODEL` | `gpt-4o-mini` | Model name |
| `KAICLAW_REASONING_EFFORT` | `low` for gpt-oss on Cloudflare, else unset | `low`/`medium`/`high`/`off`; reasoning tokens burn free allowance |
| `KAICLAW_TOKEN` | *(unset = off)* | Pairing token; phone sends it as `X-KaiClaw-Token` (set the same value in Settings) |
| `KAICLAW_WORKSPACE` | `~/kaiclaw-workspace` | Folder `file.list`/`file.read` are sandboxed to |
| `KAICLAW_PORT` | `8765` | Listen port |
| `KAICLAW_HOST` | `0.0.0.0` | Listen address |

Endpoints: `GET /` setup page · `GET /api/status` · `POST /api/chat`
`{messages, tools}` → `{ok, mode, model, message}` · `POST /api/tool`
`{name, arguments}` → `{ok, result}`. CORS `*` with the private-network
header, like F90M Deck, so the packaged app can reach it over the LAN.

## Security notes

- **The Cloudflare token lives on the phone** — in the app's localStorage,
  entered/imported after install, so the shared zip never contains it.
  Anyone with the unlocked phone could in principle extract it: use a
  Workers-AI-scoped token (not a global API key), and revoke it in the
  Cloudflare dashboard if the phone is lost or shared. After importing
  `kaiclaw.json`, delete that file from the SD card.
- **Trusted LAN only** (companion). Anyone on your Wi-Fi can use the
  companion — and in live mode spend your API key — unless you set
  `KAICLAW_TOKEN`. Don't port-forward it to the internet.
- `web.fetch` resolves the host and refuses private/loopback/link-local/
  reserved addresses (including after redirects). A determined DNS-rebinding
  attack is out of scope for a LAN toy; the token is your real boundary.
- `file.*` cannot escape `KAICLAW_WORKSPACE` (`../`, absolute paths and
  symlinks out of the sandbox are rejected after resolution).
- Chat history, notes, todos, memory and settings (including the token)
  live in the app's localStorage on the phone, with size caps. Nothing is
  uploaded anywhere except the prompt to Cloudflare (direct mode) or your
  chosen companion endpoint.
- The app is `privileged` with exactly four permissions: `systemXHR`
  (call Cloudflare directly, bypassing CORS via `mozSystem`),
  `device-storage:sdcard` readonly (import `kaiclaw.json`),
  `audio-capture` (record voice notes; prompts) and
  `speech-recognition` (platform dictation fallback).

## Honest limits

- KaiOS 2.5 is Gecko 48: ES5 JavaScript, `XMLHttpRequest` only, no WASM, no
  modern syntax. The app is written to that floor and the tests enforce it.
- The model does **not** run on the phone — it runs on Cloudflare, called
  directly by the phone. Offline, the phone still has its
  notes/todos/memory, but no brain.
- Context is capped (last ~12 messages + memory summary) and the loop stops
  after 5 tool steps — feature-phone manners.
- **Hardware-verified (v0.2.1, DS's Jio F90M, 2026-12-26):** GerdaPKG
  grants the privileged permissions, Gecko 48 TLS to api.cloudflare.com
  works, direct mode + live tool calls (todo) run with no companion
  server. **Voice unknowns (v0.3, same phone decides):**
  `mozGetUserMedia`/`MediaRecorder` behaviour and the mic permission
  prompt on this GerdaOS build, whether Whisper accepts the recorded
  format (ogg/opus expected fine), WAV playback on device, and whether
  the platform SpeechRecognition service works on GerdaOS at all (it is
  only a fallback). Every failure path names itself in the voice status
  line instead of failing silently.
- Phase-2 experiment (untested): a native Go daemon under Gonk/B2G could run
  a PicoClaw-style binary directly on the phone. KaiClaw does not need it;
  direct mode gets the same loop today.

## Development

```bash
python3 -m unittest discover -s tests -v   # package + companion tests
bash scripts/package.sh                    # dist/kaiclaw.zip + -gerdapkg.zip
python3 scripts/make_icons.py              # regenerate icons (needs Pillow)
```

Tests are stdlib-only: manifest/ES5-safety/icon/zip-layout checks, the calc
parser + direct-mode helpers + kaiclaw.json parser under node (if present),
and companion tests against a real local
server in mock mode (status, plain reply, todo tool-call round trip, PC
tools, SSRF/traversal blocks, token enforcement, CORS).

## Folder tree

```
kaiclaw/
├── kaiclaw/                  the packaged KaiOS app
│   ├── manifest.webapp       type "privileged", systemXHR + device-storage:sdcard (readonly) + audio-capture + speech-recognition
│   ├── index.html            Chat / Notes / Settings screens
│   ├── css/app.css           Gecko-48-safe styles, 240×320
│   ├── js/app.js             ES5 agent loop, local tools, keypad UI
│   └── icons/                icon-56/84/112.png (claw mark)
├── kaiclaw.example.json      config-import template (placeholders only)
├── companion/server.py       OPTIONAL stdlib LAN companion (PC tools/mock)
├── scripts/package.sh        builds both dist zips
├── scripts/make_icons.py     icon generator (Pillow, dev-only)
├── tests/                    test_package.py, test_companion.py
├── docs/screenshots/         chat/settings/credits (240×320, .svg for GitHub)
└── dist/                     kaiclaw.zip, kaiclaw-gerdapkg.zip
```

![KaiClaw chat: live model reply with tool trace](docs/screenshots/chat.svg)
![KaiClaw settings: direct Cloudflare mode](docs/screenshots/settings.svg)
![KaiClaw credits screen](docs/screenshots/credits.svg)

## Credits

Made by **Darshan** ([@darsh.ml](https://instagram.com/darsh.ml) ·
[darshan-technophile](https://github.com/darshan-technophile)).
Inspired by [PicoClaw](https://github.com/sipeed/picoclaw) — original code,
no affiliation. MIT licensed; see `LICENSE`.
