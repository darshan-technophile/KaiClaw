# Free LLM endpoints for KaiClaw

Checked 2026-12-26 against provider docs and dated free-tier trackers.
Free tiers move fast — re-check limits in the provider console before
relying on a number here. KaiClaw speaks OpenAI-compatible
`/chat/completions` with tool calling. Cloudflare is called directly
from the phone (token in app localStorage); the other options go
through the optional PC companion as three environment variables.

One KaiClaw task is **1–5 model requests** (one per agent-loop step), so
daily request caps are the number that bites: 50 requests/day is roughly
10–25 real tasks.

## Ranked for KaiClaw

### 1. Google AI Studio (Gemini) — best brain, no card
- Base URL: `https://generativelanguage.googleapis.com/v1beta/openai/`
- Key: free from AI Studio with a Google account, no credit card.
- Models: the current Flash / Flash-Lite models shown in AI Studio
  (free-tier eligible ones are marked there). Prefer a Flash-Lite variant
  for quota, a Flash variant for smarts.
- Limits: per-project RPM/TPM/RPD, shown in AI Studio; Google does not
  publish fixed free numbers. Daily quota resets midnight Pacific.
- Caveats: free-tier prompts may be used to improve Google's products.
  The OpenAI-compat layer is stricter about tool JSON schemas than
  OpenAI's, and tools + structured output together returns 400
  (KaiClaw doesn't combine them). If tool calls error, that's the first
  suspect — try Groq to compare.

```bash
KAICLAW_API_KEY=... \
KAICLAW_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/ \
KAICLAW_MODEL=<flash-or-flash-lite-model-from-ai-studio> \
python3 companion/server.py
```

### 2. Groq — fastest, cleanest tool calling, no card
- Base URL: `https://api.groq.com/openai/v1`
- Models: `openai/gpt-oss-20b` (snappy) or `openai/gpt-oss-120b` (smarter);
  both support tool calling.
- Limits: free plan, no payment card. December 2026 reports conflict —
  30 RPM / 1,000 RPD earlier in the month, with one Dec 23 report of a cut
  to 10 RPM / 100 RPD; 8,000 tokens/min and 200,000 tokens/day in both.
  Your console's Limits page is authoritative. The 8K TPM cap is the real
  constraint for agent loops with long history.
- Caveat: Llama models left Groq's free tier in August 2026; old guides
  naming them are stale.

```bash
KAICLAW_API_KEY=... \
KAICLAW_BASE_URL=https://api.groq.com/openai/v1 \
KAICLAW_MODEL=openai/gpt-oss-20b \
python3 companion/server.py
```

### 3. Cloudflare Workers AI — CHOSEN PRIMARY (2026-12-26)
- Base URL: `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1`
- Free: 10,000 neurons/day on the Workers Free plan, no card, resets
  00:00 UTC. At gpt-oss-20b prices ($0.20/$0.30 per M tokens in/out) a
  typical KaiClaw step (~2K in, ~300 out) costs roughly 45 neurons, so
  the free pool is on the order of 200 agent steps/day — plenty.
- Model: `@cf/openai/gpt-oss-20b` — Cloudflare's catalog marks it
  function-calling + reasoning, 128K context, free plan. KaiClaw defaults
  to it and sends `reasoning_effort: low` so hidden reasoning doesn't
  burn neurons. `@cf/openai/gpt-oss-120b` is the smarter swap-in.
  **Paid-only trap:** `@cf/deepseek-ai/deepseek-v4.1-flash-1017`,
  `glm-5.3` and `kimi-k2.x` require Workers Paid / prepaid credits and
  fail on the Free plan (403 / paid-plan error). That error means switch
  model, not a broken app.
- Setup (once, in the dashboard): sign up/sign in at dash.cloudflare.com
  → AI → Workers AI → **Use REST API** → **Create a Workers AI API
  Token** (prefilled Workers AI Read+Edit permissions; token shown once)
  → copy the **Account ID** on the same page. Then, on the phone, either
  type both into KaiClaw Settings, or (much easier) fill in
  `kaiclaw.json` from `kaiclaw.example.json`, copy it to the SD card, and
  use Settings → **Import kaiclaw.json (internal / SD)** — then delete the
  file from the phone. The token lives only in the app's localStorage,
  entered after install, so the shared zip never contains it. Use a
  Workers-AI-scoped token; revoke it in the dashboard if the phone is
  lost or shared. (The companion preset below still works if you prefer
  the token on a PC: `KAICLAW_PROVIDER=cloudflare
  CLOUDFLARE_ACCOUNT_ID=<your-account-id> KAICLAW_API_KEY=<token>
  python3 companion/server.py` — but the companion is optional now.)
- Voice (v0.3): speech models are not on the `/ai/v1` OpenAI surface;
  KaiClaw calls the native `/ai/run/` endpoint with the same token —
  `@cf/openai/whisper-large-v3-turbo` for voice-note transcription
  (~47 neurons/audio-min) and `@cf/deepgram/aura-2-en` for spoken
  replies (~2,727 neurons/1,000 chars — the pricey half; MeloTTS
  was deprecated 2026-11-20), both fine on the Free plan.
- Vision (v0.4): camera photos go to
  `@cf/meta/llama-3.2-11b-vision-instruct` (Free plan; ~4,410 neurons
  per million input tokens) as an OpenAI-style `image_url` data URL on
  the same `/ai/v1/chat/completions` endpoint. Captures are downscaled
  to 640px JPEG on the phone first. `@cf/meta/llama-4-scout-17b-16e-instruct`
  is the pricier vision alternative.
- Verified on hardware 2026-12-26 (DS's F90M, v0.2.1): GerdaPKG grants
  privileged systemXHR, direct mode and live tool calls work with no
  companion. Voice recording/playback on that build is the open
  hardware question for v0.3.

### 4. OpenRouter `:free` models — good fallback, thin daily cap
- Base URL: `https://openrouter.ai/api/v1`
- Model: `openrouter/free` (router picks a free model that supports the
  request, including tool calling) or a pinned `...:free` ID.
- Limits: 20 RPM but only **50 requests/day** until $10 of credits have
  ever been bought (then 1,000/day). At agent-loop burn rates that's a
  fallback, not a primary.
- Caveats: free model list rotates; some free routes may retain/train on
  prompts — check the model's data policy on its page.

### 5. NVIDIA NIM (build.nvidia.com) — generous but likely phone-gated
- Base URL: `https://integrate.api.nvidia.com/v1`
- Free Developer Program trial, no card, ~40 RPM reported, big open
  models with tool calling.
- Caveats: trial terms are prototyping/evaluation only, limits are
  unpublished and vary by model/load, and phone verification is reported
  during signup — a blocker if you have no number to use. Input/output
  may be recorded to improve NVIDIA's models.

### 6. Local Ollama / LM Studio — unlimited, private, your hardware
- Base URL: `http://localhost:11434/v1` (Ollama), dummy key `ollama`.
- No caps, no account, nothing leaves the PC. Quality and speed depend
  entirely on the machine and model; small models are noticeably worse
  at reliable tool calling. A Raspberry Pi 4 (4 GB) can run 1–3B
  quantized models slowly — fine for a demo, painful as a daily brain.

```bash
KAICLAW_API_KEY=ollama \
KAICLAW_BASE_URL=http://localhost:11434/v1 \
KAICLAW_MODEL=<your-local-model> \
python3 companion/server.py
```

## Dead ends (don't chase these)
- **GitHub Models** — retired 30 July 2026; endpoints are offline.
- **Mistral free API** — removed November 2026; Free mode no longer
  includes API access (keys exist but calls return 402 without billing).
- **Cerebras** — no permanent free tier; one-time $5/30-day trial that
  requires adding a payment method.

## Chosen setup
Primary: **Cloudflare Workers AI** (`@cf/openai/gpt-oss-20b`), chosen
2026-12-26, called **directly from the phone** (v0.2.0; companion
optional for PC tools/mock). Keep a second free key (Gemini or Groq)
ready via the companion when the daily neuron pool runs dry. Automatic
multi-provider fallback is a possible upgrade — not built yet.
