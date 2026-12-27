# KaiClaw

A lightweight AI agent harness for KaiOS/GerdaOS keypad phones. The agent
loop, memory, notes, todos and tools run on the phone; the model is called
directly from the device over HTTPS. No PC or home server is required.

Inspired by [PicoClaw](https://github.com/sipeed/picoclaw); original code,
no affiliation. Current version: v0.4.1. Hardware-verified on a Jio F90M
running GerdaOS (KaiOS 2.5): direct mode, tool calls, voice notes and
camera confirmed on device.

![KaiClaw chat: numbered agent-loop tool traces](docs/screenshots/chat.svg)
![KaiClaw camera viewfinder](docs/screenshots/camera.svg)
![KaiClaw schedules on the Notes screen](docs/screenshots/schedule.svg)
![KaiClaw settings: direct Cloudflare mode](docs/screenshots/settings.svg)

## Features

- **Direct mode** — the phone calls Cloudflare Workers AI itself
  (privileged app, `systemXHR`/`mozSystem`), using a scoped token stored
  in the app's localStorage. Default model `@cf/openai/gpt-oss-20b`
  (Workers Free plan, function calling).
- **Agent loop on-device** — up to 8 tool steps per message. The header
  shows the current step (`thinking · step 2/8`) and each tool call is
  traced with its step number (`⚙ [1] schedule.add → scheduled (#1) …`,
  `⚙ [2] todo.list → 1. [ ] buy milk`).
- **Local tools** — `note.add/list`, `todo.add/list/done`,
  `memory.set/get`, `clock.now`, `calc` (safe parser, no `eval`),
  `battery`, `schedule.add/list/cancel`, `camera.look`. Notes, todos and
  remembered facts persist on the phone; remembered facts are included
  in the prompt.
- **Schedules** — ask for a reminder or a repeating task ("remind me in
  20 minutes to drink water", "every day at 7am summarise my todos").
  The KaiOS Alarm API wakes the app at the due time and the agent runs
  the task; upcoming schedules are listed on the Notes screen (Enter
  cancels). One-shot, daily and hourly repeats are supported.
- **Camera** — ask KaiClaw to look at something, or press `#` in Chat.
  A viewfinder opens; Enter captures. The photo (downscaled to 640px)
  is answered by `@cf/meta/llama-3.2-11b-vision-instruct` on the Free
  plan; the Meta licence "agree" prompt is submitted automatically on
  first use. The thumbnail is session only.
  ([vision answer screenshot](docs/screenshots/vision.svg))
- **Voice notes** — record in chat, transcribed by Whisper
  (`@cf/openai/whisper-large-v3-turbo`), answered by the agent, and
  spoken back with Aura-2 (`@cf/deepgram/aura-2-en`). Every reply has a
  Play voice button; **Speak replies automatically** is available in
  Settings. Voice-note audio is session only; transcripts persist.
- **Keypad-first UI** — 240×320, Chat / Notes / Settings, softkey
  navigation.
- **Optional PC companion** — adds `pc.stats`, `web.fetch` and
  `file.list/read` tools over LAN, plus a zero-key mock model for demos.
  Not required for normal use.

## Quick start

1. **Get a free token.** At
   [dash.cloudflare.com](https://dash.cloudflare.com/?to=/:account/ai/workers-ai):
   AI → Workers AI → Use REST API → Create a Workers AI API Token. Copy
   the token and the Cloudflare Account ID. The Workers Free plan
   includes 10,000 neurons/day; no card required. Provider comparison:
   [docs/PROVIDERS.md](docs/PROVIDERS.md).
2. **Install.** Copy `dist/kaiclaw-gerdapkg.zip` to the phone and install
   via GerdaPKG/OmniSD, or use `dist/kaiclaw.zip` with WebIDE. Build the
   packages yourself with `bash scripts/package.sh`.
3. **Configure.** Copy `kaiclaw.example.json` to `kaiclaw.json`, fill in
   `account_id` and `api_token`, copy it to the phone's downloads folder
   or storage root, then Settings → **Import kaiclaw.json (internal /
   SD)**. The header should read `direct · gpt-oss-20b`. Delete
   `kaiclaw.json` from the phone afterwards. Manual entry in Settings
   also works.
4. **Try it:** `add todo: buy milk` · `remind me in 20 minutes to drink
   water` · `look at this and tell me what you see` — or press Voice
   and say it.

Model note: `gpt-oss-20b` and `gpt-oss-120b` run on the Free plan.
`@cf/deepseek-ai/deepseek-v4.1-flash-1017`, `glm-5.3` and `kimi-k2.x`
require Workers Paid or prepaid credits and return a paid-plan error on
Free accounts.

## Architecture

```
Phone (KaiOS 2.5, privileged app)
  agent loop · soul + memory · notes/todos/schedules · local tools ·
  voice notes · camera
        │  HTTPS, systemXHR (mozSystem)
        ▼
Cloudflare Workers AI
  gpt-oss-20b (chat + tools) · whisper-large-v3-turbo (STT) ·
  aura-2-en (TTS) · llama-3.2-11b-vision-instruct (camera)

Optional: PC companion (companion/server.py, port 8765)
  pc.stats · web.fetch (SSRF-guarded) · file.* (sandboxed) · mock model
```

Mode is automatic: Cloudflare details set → direct mode; companion URL
only → companion/mock mode; neither → "not configured". PC tools are
advertised to the model only when a companion URL is configured. There is
no shell tool.

## Keys

| Key | Action |
|---|---|
| SoftLeft | Next screen (Chat → Notes → Settings) |
| SoftRight | Clear input / back to Chat / cancel recording or camera |
| Enter | Send · Play/Stop voice · capture photo · toggle todo · cancel schedule · save + test |
| `*` | Start/stop a voice note (Chat, when not typing) |
| `#` | Open camera (Chat, when not typing) |
| ↑ / ↓ | Move focus, scroll history |

## Companion (optional)

```bash
python3 companion/server.py   # prints http://<LAN-IP>:8765
```

Enter the URL in Settings → Companion URL. Configuration via environment:
`KAICLAW_API_KEY` (unset = mock mode), `KAICLAW_PROVIDER=cloudflare`
with `CLOUDFLARE_ACCOUNT_ID`, `KAICLAW_BASE_URL`, `KAICLAW_MODEL`,
`KAICLAW_TOKEN` (pairing token), `KAICLAW_WORKSPACE`, `KAICLAW_PORT`
(default `8765`), `KAICLAW_HOST`. Endpoints: `GET /api/status`,
`POST /api/chat`, `POST /api/tool`.

## Security

- The Cloudflare token is stored only in the app's localStorage, entered
  after install; the distributed zip contains no credentials. Use a
  Workers-AI-scoped token and revoke it if the phone is lost or shared.
- Companion: **Trusted LAN only.** Anyone on the network can use it
  unless `KAICLAW_TOKEN` is set. Do not port-forward it.
- `web.fetch` blocks private/loopback/link-local addresses, including
  after redirects. `file.*` is confined to `KAICLAW_WORKSPACE`.
- Permissions (7): `systemXHR`, `device-storage:sdcard` (readonly, config
  import), `audio-capture` (voice notes), `speech-recognition`
  (dictation fallback), `alarms` (scheduled tasks), `camera` and
  `video-capture` (photo capture; both prompt). Photos are sent only to
  Cloudflare Workers AI for the vision answer.

## Limitations

- KaiOS 2.5 is Gecko 48: ES5 JavaScript and `XMLHttpRequest` only. The
  codebase is written to that floor; tests enforce it.
- Inference runs on Cloudflare, not on the phone. Offline, notes/todos/
  memory remain available; the agent does not.
- Context is capped (last ~12 messages plus memory summary); the loop
  stops after 8 tool steps.
- Voice costs: transcription ~47 neurons/audio-minute; Aura-2 speech
  ~2,727 neurons per 1,000 characters (spoken replies are capped at
  ~400 characters).
- Scheduled tasks run when the alarm wakes the app; if the phone is off
  at the due time, the task runs on next launch and is labelled late.
  Repeating schedules fire once per occurrence, not once per missed
  occurrence.
- Camera capture needs the camera permission prompt granted; if in-page
  video capture is unavailable on a build, the system photo picker is
  used instead.

## Development

```bash
python3 -m unittest discover -s tests -v
bash scripts/package.sh
python3 scripts/make_icons.py   # regenerate icons (Pillow)
```

```
kaiclaw/
├── kaiclaw/              packaged app (manifest.webapp, index.html, css/, js/, icons/)
├── companion/server.py   optional LAN companion
├── docs/                 PROVIDERS.md, screenshots/
├── scripts/              package.sh, make_icons.py
├── tests/                package + companion tests
└── kaiclaw.example.json  config template (placeholders only)
```

## Credits

Made by **Darshan** ([@darsh.ml](https://instagram.com/darsh.ml) ·
[darshan-technophile](https://github.com/darshan-technophile)).
Thanks to the BananaHackers and GerdaOS communities. MIT licensed; see
`LICENSE`.

![KaiClaw credits screen](docs/screenshots/credits.svg)
