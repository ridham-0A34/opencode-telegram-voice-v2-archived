# OpenCode Telegram Voice

A Telegram bridge for [OpenCode](https://opencode.ai) with end-to-end **voice notes**:

- **Speech-to-text (STT)** — send a Telegram voice note; it is transcribed and fed into the same OpenCode session as a text message.
- **Text-to-speech (TTS)** — answers to voice-originated prompts come back as Telegram voice notes (OGG/Opus).
- **Works with zero API keys** — uses a lazily cold-started, private **CPU-only Kaggle kernel** running `faster-whisper` (STT) and `kokoro-onnx` (TTS).
- Optional paid/self-hosted providers (OpenAI-compatible, Groq, Deepgram, ElevenLabs, Kokoro HTTP) can be configured instead.

Everything is Node.js built-ins only on the host (no npm dependencies, no local ffmpeg/sox/opusenc/python).

## Features

- Long-polls Telegram from allowed chat IDs and runs `opencode run` in a persistent session per chat.
- Text commands: `/help`, `/new`, `/session`, `/status`, `/stop`, `/model [provider/model | reset]`, `/cd [path]`, and voice: `/voice`, `/voice on`, `/voice off`.
- Inbound voice notes and audio messages (up to 20 MB) are transcribed and continue the same conversation context.
- Voice-originated prompts receive a spoken voice-note reply (capped at `maxVoiceChars`, default 1200 characters; answers over the cap also send the full text).
- Lazy Kaggle voice service: first voice request starts the private CPU kernel automatically (cold start ~3–5 min), then stays warm. Models are cached in the kernel's working storage.
- Serveo SSH tunnel with bearer-token auth; STT/TTS run as background jobs and the host polls for results, handling the tunnel's ~5 s response cut-off.
- Secrets are never logged: Telegram bot token is redacted, Kaggle token and voice API token stay local (files mode 600).

## Architecture

```
Telegram user (voice note / text)
        │
        ▼
opencode-telegram-bot.mjs  (host, Node.js, Termux/Android or Linux)
        │  text ──► opencode run --session <id> ──► reply text
        │  voice ─► STT ─► transcript ─► same opencode session
        │                        │
        │                        └─► TTS ─► sendVoice (OGG/Opus)
        │  resolveVoiceConfig: keyed provider (if configured)
        │                     else Kaggle voice (default, keyless)
        ▼
kaggle-voice.mjs  (host helper)
        │ lazy cold start (single-flight), poll logs
        │ POST /stt | /tts  (Authorization: Bearer <token>)
        ▼
Serveo HTTPS tunnel ─► 127.0.0.1:8000
        ▼
kernel_service.py  (private CPU-only Kaggle kernel, Python 3.13)
   FastAPI + uvicorn
   STT: faster-whisper base (int8, cpu), ffmpeg decode → s16le PCM → numpy
   TTS: kokoro-onnx int8 ONNX → WAV → ffmpeg OGG/Opus
   Auth: bearer token (constant-time compare)
```

## Repository layout

| Path | Purpose |
|---|---|
| `bin/opencode-telegram-bot.mjs` | Telegram bot + OpenCode runner + voice pipeline |
| `bin/opencode-telegram` | Bot service manager (`start\|stop\|restart\|status\|logs\|run`) |
| `bin/kaggle-voice.mjs` | Kaggle voice host helper (cold start, tunnel, session, STT/TTS client) |
| `bin/kaggle-voice` | Helper wrapper (`start\|ensure\|stop\|status\|sync\|logs\|stt\|tts`) |
| `kaggle/kernel_service.py` | Kaggle CPU kernel service (FastAPI; faster-whisper + kokoro-onnx) |
| `skills/telegram-voice/` | Skill docs + vendored `lamejs` MP3 encoder used for Telegram voice compatibility |
| `skills/kaggle-voice/` | Skill docs for the Kaggle voice service |
| `docs/kaggle-voice-verification.txt` | Live verification report (timings, artifacts, caveats) |
| `telegram-bot.example.json` | Example config (copy to `~/.config/opencode/telegram-bot.json`, fill in token/chat ID, mode 600) |
| `install.sh` | Copies everything into the standard Termux/OpenCode paths with backups |

## Requirements

- Termux on Android (the layout/paths above) or adapt paths for Linux.
- Node.js 22+ (tested on v26), `git`, `curl`, `bash`.
- [OpenCode](https://opencode.ai) CLI installed and configured (`opencode run` must work).
- A Telegram bot token (from @BotFather) and your chat ID in `allowedChats`.
- For keyless voice: a Kaggle account and an API access token stored at `~/.kaggle/access_token` (mode 600).
- Optional keyed providers: any supported STT/TTS API keys.

## Install

```bash
git clone <this-repo-url> ~/projects/opencode-telegram-voice
cd ~/projects/opencode-telegram-voice
bash install.sh
```

`install.sh` copies files into `~/.local/bin`, `~/.local/share/opencode-kaggle-voice`, and `~/.config/opencode/skills`, backing up any existing file. It creates `~/.config/opencode/telegram-bot.json` from the example only if missing (chmod 600).

Then edit `~/.config/opencode/telegram-bot.json` with your bot token and allowed chat IDs, and start the bot:

```bash
opencode-telegram start
opencode-telegram status
opencode-telegram logs
```

## Configuration

`~/.config/opencode/telegram-bot.json` (mode 600):

```json
{
  "token": "<telegram-bot-token>",
  "allowedChats": [123456789],
  "workdir": "/data/data/com.termux/files/home",
  "model": "",
  "agent": "",
  "autoApprove": true,
  "voice": {
    "enabled": true,
    "replyWithVoice": true,
    "maxVoiceChars": 1200,
    "replyTextAlso": false,
    "stt": { "provider": "auto", "apiKey": "", "apiUrl": "", "model": "", "language": "" },
    "tts": {
      "provider": "auto",
      "apiKey": "",
      "apiUrl": "",
      "model": "",
      "voice": "",
      "kokoro": { "apiUrl": "", "lang": "en-us", "speed": 1 }
    }
  }
}
```

- `voice` can be omitted entirely; the bot still works for text.
- `stt.provider` / `tts.provider`: `auto` (default) or a specific provider; with no keys configured, `auto` selects the keyless Kaggle service.
- Provider API keys can also come from environment variables (e.g. `STT_API_KEY`, `TTS_API_KEY`, plus provider-specific keys).
- Kaggle token file location can be overridden with `KAGGLE_ACCESS_TOKEN_FILE`; bot config/state paths can be overridden with `OPENCODE_TELEGRAM_CONFIG` and `OPENCODE_TELEGRAM_STATE_DIR`.

See `skills/telegram-voice/SKILL.md` and `skills/kaggle-voice/SKILL.md` for the full provider/env/config reference and the exact Kaggle service protocol.

## Usage

### Text

Send any message to your bot. Commands:

- `/help` — show help
- `/new` — start a fresh OpenCode session
- `/session` — show current session ID
- `/status` — show directory, model, session and state
- `/stop` — interrupt the running request (also cancels queued messages)
- `/model` / `/model <provider/model>` / `/model reset`
- `/cd [path]` — show or change working directory (starts a new session)
- `/voice` — voice reply status
- `/voice on` / `/voice off` — toggle spoken replies

### Voice

- Send a voice note (or audio message) → it is transcribed and handled like a text prompt in the same session.
- With `/voice on`, answers to voice-originated prompts are synthesized and sent back as a voice note (OGG/Opus).
- First voice request after idle may take ~3–5 minutes while the Kaggle kernel cold-starts; a notice is posted in chat. Subsequent requests are fast while the kernel is warm.

### Kaggle voice helper (manual control)

```bash
kaggle-voice status
kaggle-voice start
kaggle-voice logs
kaggle-voice stop
kaggle-voice stt <audio-file>
kaggle-voice tts "<text>" --out reply.ogg
```

## How the keyless voice service works

- Models: `thewh1teagle/kokoro-onnx` (MIT) `model-files-v1.1` — `kokoro-v1.0.int8.onnx` (114 MB) + `voices-v1.0.bin` (28 MB, 54 voices), and `SYSTRAN/faster-whisper` (`base`, int8, CPU).
- The helper creates/reuses a private CPU-only Kaggle kernel running `kernel_service.py`, which starts `uvicorn` on port 8000 behind a Serveo SSH tunnel.
- The kernel prints markers (`VOICE_API_URL`, `VOICE_API_TOKEN`, `READY=1`) in its logs; the helper parses them and stores the session locally in `~/.local/share/opencode-kaggle-voice/session.json` (mode 600).
- Because Serveo cuts responses after ~5 s, STT/TTS submissions return a job ID and the helper polls `/jobs` until the result is ready.
- Kaggle wipes working storage between fresh sessions, so a cold start reloads models automatically (Kokoro downloads in ~2 s; setup ~40 s). Kaggle session timeout is ~12 h.

## Verified live

From the live verification report (`docs/kaggle-voice-verification.txt`):

- Cold start + TTS produced a valid OGG/Opus file; STT of that file returned the expected transcript in 5.95 s.
- Warm TTS: 8.6 s for a short line; 45.5 s for a 278-character reply (66 KB OGG), confirming long requests succeed via job polling.
- Mock test suite: 89/89 passed; bot running and kernel healthy.

## Caveats

- First voice request after idle can take ~3–5 minutes (Kaggle scheduling). Keeping the kernel warm makes later requests fast.
- Kaggle session limits (~12 h) apply; the helper restarts the kernel when needed.
- Telegram inbound voice limit is 20 MB; spoken replies are capped at `maxVoiceChars` (default 1200) with full-text fallback.
- Only text, voice, and audio messages are handled; other media get a short "not supported" reply.
- This project depends on third-party free services (Kaggle, Serveo, Telegram) whose limits/policies may change.
- Built and verified on Termux (Android arm64); paths in wrappers assume Termux layout. Adapt for other systems.

## Licenses and credits

- Project code: MIT (see `LICENSE`).
- `skills/telegram-voice/scripts/lamejs.js`: vendored [lamejs](https://github.com/zhuker/lamejs), Apache-2.0.
- STT model: [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper) (MIT); Whisper models.
- TTS: [thewh1teagle/kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx) (MIT) and model files from its `model-files-v1.1` release.
- Tunnel: [Serveo](https://serveo.net). Compute: [Kaggle](https://www.kaggle.com) kernels.
