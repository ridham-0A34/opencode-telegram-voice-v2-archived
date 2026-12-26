---
name: kaggle-voice
description: "Kaggle CPU-hosted STT+TTS voice service: host helper, Telegram bot integration, and skill docs. Triggers: kaggle-voice, voice STT/TTS, /voice command, Kaggle kernel."
---

# kaggle-voice — Kaggle CPU-hosted STT+TTS voice service

## What it does

Runs a private, CPU-only Kaggle kernel serving STT (faster-whisper) and TTS (kokoro-onnx ONNX) over HTTP, cold-started lazily on first voice request from the Termux host. The OpenCode Telegram bot routes STT/TTS through it when no provider keys are configured, so voice notes work end-to-end with no paid API keys.

## Architecture

```
Telegram user voice note
        │
        ▼
opencode-telegram-bot.mjs (host, Node)
        │ resolveVoiceConfig -> kaggle (default, keyless)
        ▼
kaggle-voice.mjs (host helper, Node built-ins only)
        │ ensureVoiceSession -> lazy cold start (single-flight)
        │ POST /stt | /tts  (Authorization: Bearer <token>)
        ▼
Serveo SSH tunnel (public HTTPS -> 127.0.0.1:8000)
        ▼
kernel_service.py (Kaggle CPU kernel, Python 3.13)
   FastAPI + uvicorn on port 8000
   STT: faster-whisper base (int8, cpu), ffmpeg decode -> s16le PCM
          -> numpy float32 -> model.transcribe(array)  [bypasses PyAV decode_audio]
   TTS: kokoro-onnx (int8 ONNX, fp16/fp32 fallback) -> WAV -> ffmpeg OGG/MP3
   Auth: bearer token (constant-time compare), 401 otherwise
   Markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING
```

## Copied projects / model assets

- `thewh1teagle/kokoro-onnx` (MIT), release `model-files-v1.1`, assets downloaded into `/kaggle/working/voice_models/kokoro/`:
  - `kokoro-v1.0.int8.onnx` (114 MB, preferred), `kokoro-v1.0.fp16.onnx` (164 MB), `kokoro-v1.0.onnx` (326 MB) [fallback chain]
  - `voices-v1.0.bin` (28 MB, 54 voices incl. `af_heart`)
  - Download base: `https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/<asset>`
  - Usage copied from official example: `Kokoro(model_path, voices_path)` → `kokoro.create(text, voice="af_heart", speed=1.0, lang="en-us")`.
- `SYSTRAN/faster-whisper`: `WhisperModel("base", device="cpu", compute_type="int8", download_root=...)`. Default `base` (env `VOICE_STT_MODEL` override), fallback `tiny`.
- Local `~/.local/bin/kaggle-browser.mjs` + kernel: SaveKernel/poll/log-SSE/tunnel-marker/session-persistence pattern; Serveo tunnel via `ssh -R 80:127.0.0.1:8000 serveo.net`; `KEY=value` markers with `flush=True`; supervisor auto-restarts tunnel and re-emits URL.

## Storage / caching

- Service code lives on host: helper `~/.local/bin/kaggle-voice*` and kernel source `~/.local/share/opencode-kaggle-voice/kernel_service.py`, pushed to Kaggle as a private CPU kernel on demand.
- Inside a running kernel, models are cached in `/kaggle/working/voice_models/{kokoro,faster-whisper}` and reused for every request while the kernel stays alive.
- Kaggle `/kaggle/working` does **not** survive a fresh kernel session (observed `MODELS_PREEXISTING=0`). Each cold start re-downloads Kokoro int8 ONNX (~114 MB) + voices (~28 MB) in ~2s from the GitHub release and faster-whisper base from HF; setup is ~30–40s, dominated by Kaggle scheduling (~3–5 min). Keeping the kernel running avoids cold starts until the Kaggle session timeout (~12h).
- Host session: `~/.local/share/opencode-kaggle-voice/session.json` (mode 600): `{slug, apiUrl, token, startedAt, updatedAt}`. Token never printed.
- Kernel logs: `/tmp/kaggle-voice-logs` inside the kernel.

## Lazy cold start

- `ensureVoiceSession()` loads the saved session, does a quick `/health` check (short timeout). If healthy, reuses it (warm path, no Kaggle call).
- If unhealthy and kernel RUNNING: resyncs `apiUrl`/`token` from kernel log SSE markers (like `kaggle-browser sync`); if still unhealthy, stops and relaunches.
- If absent/stopped: saves kernel source, starts session via SaveKernel, polls status + SSE logs until `VOICE_API_URL`/`VOICE_API_TOKEN`/`READY=1`, health-checks with Bearer, saves session.
- Single-flight lock: concurrent calls share one launch. `onColdStart` (async) fires once when a launch/resync/cold path begins — not on warm calls.
- Cold start wall time is several minutes (Kaggle scheduling dominates; setup itself ~40s). Helper start timeout defaults to 900s (`--start-timeout`).

## Endpoints (kernel, bearer auth)

- `GET /health` → `{ok, tts_provider, tts_model, stt_model, models_dir, voices_count, kokoro_loaded, whisper_loaded, jobs_queued}`
- `POST /stt` multipart `file` (+ optional `language`), 25 MB cap → HTTP 202 `{job_id, status}`; transcription runs in a worker thread.
- `POST /tts` JSON `{text, voice?, speed?, lang?, format?}`, 5000 char cap, default `ogg` → HTTP 202 `{job_id, status, format}`; synthesis runs in a worker thread. Formats: `ogg` (libopus 32k), `wav`, `mp3` (libmp3lame 64k). Voice validated against available voices (fallback `af_heart`).
- `GET /jobs/{job_id}` → `{status: queued|running|done|error, result?}`; STT done result: `{text, language, duration, transcribe_seconds}`; TTS result metadata (format, media_type).
- `GET /jobs/{job_id}/audio` → TTS audio body; headers `X-Audio-Format`, `Content-Length`.
- Async job + polling is required because Serveo returns an empty 502 for any single HTTP response taking ~5s or longer; host helper polls every 0.75s (STT deadline 300s, TTS 240s).

## Host helper CLI (`~/.local/bin/kaggle-voice`)

Commands: `start|ensure|stop|status|sync|logs [n]|stt <file> [--language xx]|tts <text> [--out file] [--format ogg|wav|mp3]`. Node built-ins only (fetch, FormData), Node v26. CPU-only (`enableGpu:false, enableTpu:false`, no machineShape), private, internet enabled.

Exports (for the bot): `ensureVoiceSession`, `voiceStt`, `voiceTts`, `voiceHealth`, `voiceStop`, `isVoiceWarm`.

## Bot integration (`opencode-telegram-bot.mjs`)

- `kaggle` added to end of `STT_ORDER`; explicit `kaggle` supported.
- `kaggle` added to TTS auto order after keyed providers and BEFORE `kokoro` → with no TTS keys, auto resolves to `kaggle` (OGG directly).
- `transcribeVoiceBuffer` routes `kaggle` to `voiceStt`; on error throws so the existing "Voice transcription failed" path runs.
- `ttsKaggle` calls `voiceTts(format:'ogg')` → returns `{buffer, mime:'audio/ogg', format:'ogg'}`.
- `sendVoiceNote(chatId, audioBuffer, opts)` default `{filename:'reply.mp3', mime:'audio/mpeg'}`; kaggle sends `reply.ogg`/`audio/ogg`. Existing providers keep MP3.
- `/voice` status shows `kaggle` when it is the resolved provider. `/voice on|off` unchanged. Cold-start notice sent once on first voice request; not repeated on warm path.
- No config change required (auto resolves kaggle when no keys). Old providers/env overrides remain functional.

## Testing

- Mock suite: `~/.local/share/opencode-research/telegram-voice-test/voice-test.mjs` — 89/89 pass (89 total incl. kaggle provider selection, kaggle TTS OGG sendVoice metadata, kaggle STT call). No real Kaggle calls; uses a fake pre-warmed session + mocked Serveo base.
- `node --check` passes for bot + helper.
- Live: `kaggle-voice start` → cold start; `kaggle-voice tts` → verify OggS magic/size; `kaggle-voice stt` → verify transcript; timings recorded.

## Security / privacy / costs

- Kaggle token (from `~/.kaggle/access_token`, mode 600) and voice API token never logged or printed; errors redacted.
- Kernel is private, CPU-only, internet-enabled (Serveo needs outbound SSH).
- Costs: free public models (kokoro-onnx + faster-whisper), no provider API keys required. Kaggle session limits apply (kernel stops at session timeout).
- First cold start takes minutes; long TTS answers (>5000 chars) rejected; long voice files (>25 MB) rejected; long answers get text fallback per existing bot logic.
