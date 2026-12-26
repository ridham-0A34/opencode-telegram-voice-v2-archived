---
name: telegram-voice
description: "Adds Telegram voice-note/voice-chat (STT + TTS) support to the custom OpenCode Telegram bot. Triggers: voice note, voice message, speech-to-text, text-to-speech, /voice command."
---

# telegram-voice — Telegram voice notes / voice chat for the OpenCode bot

## What it does

Extends the custom Telegram bot (`~/.local/bin/opencode-telegram-bot.mjs`) to accept incoming Telegram voice notes (and audio messages) in allowed chats, transcribe them (STT), and feed the transcript into the **same** OpenCode agent/session/queue flow as a text message. When `/voice` replies are on, the agent's final answer to a voice-originated prompt is synthesized (TTS) and sent back as a Telegram voice note via `sendVoice`.

No telephony. Node built-ins only (fetch, FormData, Blob); no ffmpeg/sox/opusenc/python and no new npm runtime deps.

## Architecture / pipeline

Inbound voice (`msg.voice`, or `msg.audio` with an `audio/*` mime):

1. Reject if `file_size > 20 MB` (Telegram cloud download limit) with a short text reply.
2. `sendChatAction record_voice` while working.
3. Download via Telegram `getFile` + `https://api.telegram.org/file/bot<token>/<file_path>` (the URL embeds the bot token — **never logged**).
4. Transcribe with the configured STT provider (multipart or raw body per provider).
5. On success, enqueue the transcript as a text message from that chat (`enqueueMessage(chatId, transcript, { voiceOriginated: true })`) — same `state.chats[chatId].sessionId`, queue, model/agent/autoApprove semantics as normal text, so conversation context continues.
6. On STT not configured or failure: concise text reply ("Voice transcription is not configured/failed"), no stack traces, no secrets, bot stays alive.

Outbound voice reply (only for voice-originated prompts, when `/voice` is on and TTS configured):

1. Strip markdown/code fences/links/URLs to speakable plain text (`toSpeakable`).
2. Cap at `maxVoiceChars` (default 1200).
3. Synthesize MP3 via the configured TTS provider and `sendVoice` multipart upload (`voice` blob `reply.mp3`, `audio/mpeg`, ≤50 MB).
4. If text was truncated OR `replyTextAlso` is true, also send the full text via the existing text delivery path. If TTS not configured/fails, fall back to normal text reply.

Text-triggered messages always keep normal text replies even when `/voice` is on.

## Config (`~/.config/opencode/telegram-bot.json`, mode 600)

A `voice` block was added (empty keys, no secrets). Bot works if the block is absent:

```json
"voice": {
  "enabled": true,
  "replyWithVoice": true,
  "maxVoiceChars": 1200,
  "replyTextAlso": false,
  "stt": { "provider": "auto", "apiKey": "", "apiUrl": "", "model": "", "language": "" },
  "tts": {
    "provider": "auto",
    "apiUrl": "",
    "model": "",
    "voice": "",
    "kokoro": { "apiUrl": "", "lang": "en-us", "speed": 1 }
  }
}
```

API key precedence: config `apiKey` if non-empty, else env `STT_API_KEY`/`TTS_API_KEY`, else provider-specific env key. Kokoro is keyless and needs no API key.

## Environment variables

| Purpose | Vars |
|---|---|
| STT provider | `STT_PROVIDER` (alias), `STT_API_KEY`, `STT_API_URL`, `STT_MODEL`, `STT_LANGUAGE` |
| TTS provider | `TTS_PROVIDER` (alias), `TTS_API_KEY`, `TTS_API_URL`, `TTS_MODEL`, `TTS_VOICE` |
| Kokoro (keyless) | `KOKORO_TTS_API_URL`, `KOKORO_TTS_LANG`, `KOKORO_TTS_SPEED` |
| Provider keys | `OPENAI_API_KEY`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY` |

## Providers

STT (`voice.stt.provider` / auto order `[openai, groq, elevenlabs, deepgram, kaggle]`):

| Provider | Endpoint | Auth | Default model | Response |
|---|---|---|---|---|
| openai | `${apiUrl\|https://api.openai.com/v1}/audio/transcriptions` | Bearer | `gpt-4o-transcribe` | `{text}` multipart |
| groq | `${apiUrl\|https://api.groq.com/openai/v1}/audio/transcriptions` | Bearer | `whisper-large-v3-turbo` | `{text}` multipart |
| elevenlabs | `https://api.elevenlabs.io/v1/speech-to-text` | `xi-api-key` | `scribe_v2` | `{text}` multipart |
| deepgram | `https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true` | `Authorization: Token` | nova-3 | `results.channels[0].alternatives[0].transcript`, raw body |
| kaggle | Kaggle CPU kernel via `~/.local/bin/kaggle-voice` (Serveo tunnel) | Bearer (local token) | `faster-whisper-base` | `{text}` multipart, OGG/Opus via ffmpeg |

TTS (`voice.tts.provider` / auto order `[openai, elevenlabs, deepgram, kaggle, kokoro]`):

| Provider | Endpoint | Auth | Default model/voice | Output |
|---|---|---|---|---|
| openai | `${apiUrl\|https://api.openai.com/v1}/audio/speech` | Bearer | `gpt-4o-mini-tts`, `alloy` | MP3 binary |
| elevenlabs | `https://api.elevenlabs.io/v1/text-to-speech/{voiceId}?output_format=mp3_44100_128` | `xi-api-key` | `21m00Tcm4TlvDq8ikWAM` | MP3 binary |
| deepgram | `https://api.deepgram.com/v1/speak?model=aura-asteria-en` | `Authorization: Token` | `aura-asteria-en` | MP3 binary |
| kaggle | Kaggle CPU kernel via `~/.local/bin/kaggle-voice` (Serveo tunnel) | Bearer (local token) | `kokoro-v1.0.int8.onnx`, `af_heart` | OGG/Opus directly (`reply.ogg`, `audio/ogg`) |
| kokoro | `https://pendrokar-kokoro-tts.hf.space` (Gradio `/generate_first`) | none (keyless) | `af_heart`, `en-us`, speed 1 | WAV 24kHz mono → MP3 |

Provider selection: explicit name, or `"auto"`/omitted → keyed providers `[openai, elevenlabs, deepgram]` are tried in order; if none have a key, `kaggle` is used (keyless, runs on a private Kaggle CPU kernel, cold-started lazily), then `kokoro` as the public-HF-Space fallback. So on a host with no TTS keys, `"auto"` resolves to `kaggle`. Explicit `kokoro` works even when other keys are set.

## Kaggle TTS (keyless, Kaggle CPU kernel)

With no TTS keys configured, `"auto"` resolves to `kaggle` by default. TTS is synthesized on a private Kaggle CPU kernel via kokoro-onnx (ONNX int8 model) and returned as OGG/Opus (`reply.ogg`, `audio/ogg`) — sent directly via `sendVoice` with no MP3 transcoding needed. The kernel is cold-started on first use (takes a few minutes; a `⏳ Cold-starting…` notice is sent once) and models are persisted at `/kaggle/working/voice_models` for reuse. See the `kaggle-voice` skill for full details, CLI, and limits.

## Kokoro TTS (keyless) and WAV → MP3

Kokoro returns RIFF/WAVE audio (24 kHz mono, 16-bit PCM), which Telegram's `sendVoice` does not accept, so it is transcoded to MP3 with a vendored pure-JS LAME encoder (`@breezystack/lamejs`, vendored at `~/.config/opencode/skills/telegram-voice/scripts/lamejs.js`, imported at runtime via `pathToFileURL` — **no npm runtime dependency**). MP3 is encoded at ~64 kbps mono at the input sample rate (24 kHz is natively supported). The Kokoro 5000-char call limit is guarded (the bot caps speakable input at `maxVoiceChars`, default 1200).

## Commands

- `/voice` — status: STT provider/model configured?, TTS provider/voice configured?, voice replies on/off, maxVoiceChars, replyTextAlso. No keys printed.
- `/voice on` — enable voice replies (persisted per chat in `state.json` via `saveState`).
- `/voice off` — disable voice replies.

Existing commands (`/help`, `/new`, `/session`, `/status`, `/stop`, `/model`, `/cd`) are unchanged; `/voice` added to `setMyCommands`.

## How to enable

1. Add a provider API key to config (`voice.stt.apiKey` / `voice.tts.apiKey`) or env (`STT_API_KEY`/`TTS_API_KEY` or a provider-specific key, e.g. `OPENAI_API_KEY`). **Kokoro TTS needs no key** — with no TTS keys configured, `"auto"` resolves to kokoro automatically.
2. For voice replies, ensure TTS is configured and `/voice on` (default on if TTS configured).
3. Restart: `~/.local/bin/opencode-telegram restart`; verify `~/.local/bin/opencode-telegram status` → running.

## Testing

Mock test script: `~/.local/share/opencode-research/telegram-voice-test/voice-test.mjs`
- Local HTTP mock servers via a mocked `globalThis.fetch`; no real provider calls, no Telegram messages.
- Validates multipart fields/headers, response parsing, error paths, provider auto-selection via env/config, markdown stripping/truncation, and `sendVoice` multipart shape.
- Result: `~/.local/share/opencode-research/telegram-voice-test/report.txt` — 78/78 pass (66 original + 12 Kokoro assertions).
- Run: `node ~/.local/share/opencode-research/telegram-voice-test/voice-test.mjs`
- Also: `node --check ~/.local/bin/opencode-telegram-bot.mjs` passes.

## Troubleshooting

- Bot won't start / no `bot connected`: check `tail -n 30 ~/.local/share/opencode-telegram-bot/bot.log` (startup errors), config token/allowedChats, and that no other process holds the webhook/polling lock (409).
- Voice replies "not configured": set a STT/TTS API key in config or env.
- Voice file ">20 MB": rejected before download.
- STT/TTS failure: concise reply, bot stays alive; check `bot.log` for redacted provider errors (no keys/URLs).
- `/voice` unknown: ensure bot restarted after the update.

## Limits

- Inbound voice/audio: ≤20 MB (Telegram cloud download limit).
- Outbound voice note: ≤50 MB (MP3/M4A accepted).
- TTS input: `maxVoiceChars` default 1200; long answers also sent as full text (or always if `replyTextAlso`).
- No telephony; no phone calls.

## Privacy

- Bot token and `file.bot...` download URLs are never logged; token is redacted in all logs/errors (`redact()`).
- No secrets printed in tests or reports.

## Costs

- STT/TTS: paid provider APIs (OpenAI/Groq/ElevenLabs/Deepgram). Review each provider's pricing before enabling.
- Kokoro TTS: free (public Hugging Face Space, no API key). Subject to the Space's availability and rate limits.

## Host

- Runs on the Termux host (Node v26.15.1, stdlib only) — **not** Kaggle. Lightweight HTTP only.
