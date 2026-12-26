"""Kaggle voice STT+TTS service kernel (async job pattern).

Serveo caps any single HTTP response at ~5 s (empty-body 502 above that), and
Kokoro + ffmpeg / Whisper transcription exceed that. So POST /stt and POST /tts
only validate + enqueue a job (HTTP 202, <2 s) and run the blocking work in a
worker thread; the host polls GET /jobs/{id} and fetches audio via
GET /jobs/{id}/audio.

Copied/adapted patterns:
- thewh1teagle/kokoro-onnx (MIT) release model-files-v1.1 ONNX assets +
  kokoro-onnx usage (Kokoro(model_path, voices_path) -> create(...)).
- SYSTRAN/faster-whisper (WhisperModel, device='cpu', compute_type='int8').
- Local kaggle-browser kernel: apt/pip at startup, Serveo tunnel, KEY=value
  markers with flush=True, tunnel supervisor.

Prints markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING,
KOKORO_MODEL.

CPU-only, private, internet-enabled Kaggle kernel. Models persisted in
/kaggle/working/voice_models and reused across runs.
"""

import asyncio
import hashlib
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
os.environ.setdefault("MKL_NUM_THREADS", "2")
os.environ.setdefault("CTL2_NUM_THREADS", "2")

API_PORT = 8000
API_HOST = "127.0.0.1"
WORK = "/kaggle/working"
MODEL_DIR = os.path.join(WORK, "voice_models")
KOKORO_DIR = os.path.join(MODEL_DIR, "kokoro")
WHISPER_DIR = os.path.join(MODEL_DIR, "faster-whisper")
LOG_DIR = "/tmp/kaggle-voice-logs"
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(WORK, exist_ok=True)
os.makedirs(KOKORO_DIR, exist_ok=True)
os.makedirs(WHISPER_DIR, exist_ok=True)

TUNNEL_RE = re.compile(r"https://[a-z0-9-]+\.(?:serveousercontent\.com|serveo\.net)")

RELEASE_BASE = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/"
    "model-files-v1.1"
)
KOKORO_MODELS = [
    ("kokoro-v1.0.int8.onnx", "int8"),
    ("kokoro-v1.0.fp16.onnx", "fp16"),
    ("kokoro-v1.0.onnx", "fp32"),
]
VOICES_FILE = "voices-v1.0.bin"

MAX_TTS_CHARS = 5000
MAX_STT_MB = 25

DEFAULT_VOICE = "af_heart"
DEFAULT_LANG = "en-us"
DEFAULT_SPEED = 1.0
DEFAULT_FORMAT = "ogg"

JOB_TTL_SECONDS = 3600
MAX_JOBS = 200


def log(*args):
    print(*args, flush=True)


def run(cmd, timeout=None):
    if isinstance(cmd, list):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)


def timed_download(url, out, timeout=1100):
    import httpx

    start = time.time()
    with httpx.Client(timeout=timeout, headers={"User-Agent": "opencode-kaggle-voice/1.0"},
                      follow_redirects=True) as c:
        r = c.get(url)
    r.raise_for_status()
    with open(out, "wb") as f:
        f.write(r.content)
    return round(time.time() - start, 3), len(r.content)


def apt_install(packages):
    pkgs = " ".join(packages)
    log(f"[setup] apt install {pkgs}")
    r = run(
        f"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends {pkgs}",
        timeout=300,
    )
    if r.returncode != 0:
        log("[setup] apt lists stale; updating then retrying")
        r = run(
            "DEBIAN_FRONTEND=noninteractive apt-get update -qq && "
            f"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends {pkgs}",
            timeout=360,
        )
        if r.returncode != 0:
            log("[setup] apt install warning:", (r.stderr or r.stdout or "")[-800:])
    return r.returncode


def pip_install(packages, timeout=900):
    pkgs = " ".join(packages)
    log(f"[setup] pip install {pkgs}")
    r = run(f"{sys.executable} -m pip install -q --disable-pip-version-check {pkgs}",
            timeout=timeout)
    if r.returncode != 0:
        log("[setup] pip install warning:", (r.stderr or r.stdout or "")[-1000:])
    return r.returncode


def download_asset(url, out, label):
    if os.path.exists(out) and os.path.getsize(out) > 1_000_000:
        log(f"[setup] {label} reused ({os.path.getsize(out)} bytes)")
        return True, 0.0
    try:
        ds, nbytes = timed_download(url, out)
        log(f"[setup] {label} downloaded {nbytes} bytes in {ds}s")
        return True, ds
    except Exception as e:
        log(f"[setup] {label} download failed: {e}")
        return False, None


class Tunnel:
    def __init__(self, local_port):
        self.local_port = local_port
        self.url = None
        self.proc = None
        self.logf = None
        self.last_lines = []
        self.lock = threading.Lock()
        self._ready = threading.Event()
        self._reader = None

    def alive(self):
        return self.proc is not None and self.proc.poll() is None and bool(self.url)

    def stop(self):
        self.url = None
        self._ready.clear()
        old = self.proc
        self.proc = None
        if old is not None:
            try:
                if old.poll() is None:
                    old.terminate()
                    try:
                        old.wait(timeout=3)
                    except Exception:
                        old.kill()
            except Exception:
                pass
        try:
            if self.logf:
                self.logf.close()
        except Exception:
            pass
        self.logf = None

    def start(self, timeout=60):
        self.stop()
        logf = open(os.path.join(LOG_DIR, f"tunnel-{self.local_port}.log"), "a")
        self.logf = logf
        logf.write(f"\n--- start {time.strftime('%Y-%m-%d %H:%M:%S')} ---\n")
        logf.flush()
        cmd = [
            "ssh", "-T",
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "LogLevel=ERROR",
            "-o", "ConnectTimeout=15",
            "-o", "TCPKeepAlive=yes",
            "-o", "ServerAliveInterval=10",
            "-o", "ServerAliveCountMax=2",
            "-o", "ExitOnForwardFailure=yes",
            "-R", f"80:127.0.0.1:{self.local_port}",
            "serveo.net",
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, bufsize=1)
        self.proc = proc
        self.url = None
        self._ready.clear()

        def reader():
            try:
                for line in proc.stdout:
                    clean = re.sub(r"\x1b\[[0-9;]*m", "", line).strip()
                    if clean:
                        with self.lock:
                            self.last_lines.append(clean)
                            self.last_lines = self.last_lines[-60:]
                        try:
                            logf.write(clean + "\n")
                            logf.flush()
                        except Exception:
                            pass
                        m = TUNNEL_RE.search(clean)
                        if m and self.proc is proc and not self._ready.is_set():
                            if m.group(0).rstrip("/") != "https://serveo.net":
                                self.url = m.group(0)
                                self._ready.set()
            except Exception:
                pass

        self._reader = threading.Thread(target=reader, daemon=True)
        self._reader.start()
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self._ready.wait(0.5):
                return self.url
            if proc.poll() is not None:
                time.sleep(0.3)
                break
        with self.lock:
            tail = "\n".join(self.last_lines[-15:])
        self.stop()
        raise RuntimeError(f"serveo tunnel port {self.local_port} did not produce URL\n{tail}")


TOKEN = secrets.token_hex(32)


def constant_time_compare(a, b):
    return hashlib.sha256(str(a or "").encode()).digest() == hashlib.sha256(str(b or "").encode()).digest()


# ---------- Jobs (async) ----------

jobs = {}
jobs_lock = threading.Lock()
executor = ThreadPoolExecutor(max_workers=2)


def _job_create():
    with jobs_lock:
        if len(jobs) >= MAX_JOBS:
            # drop oldest
            oldest = min(jobs, key=lambda k: jobs[k]["created_at"])
            del jobs[oldest]
        jid = uuid.uuid4().hex
        jobs[jid] = {"status": "queued", "created_at": time.time(),
                     "result": None, "error": None, "media_type": None}
        return jid


def _job_set(jid, status, result=None, error=None, media_type=None):
    with jobs_lock:
        j = jobs.get(jid)
        if not j:
            return
        j["status"] = status
        j["result"] = result
        j["error"] = error
        j["media_type"] = media_type


def decode_audio_to_pcm(in_path):
    out_path = in_path + ".pcm"
    r = run(["ffmpeg", "-y", "-i", in_path, "-ar", "16000", "-ac", "1",
             "-f", "s16le", out_path, "-loglevel", "error"], timeout=120)
    if r.returncode != 0 or not os.path.exists(out_path):
        raise RuntimeError("audio decode failed")
    try:
        with open(out_path, "rb") as f:
            pcm = f.read()
    finally:
        try:
            if os.path.exists(out_path):
                os.remove(out_path)
        except Exception:
            pass
    return pcm


def _run_stt_job(jid, in_path, language):
    try:
        import numpy as np
        pcm = decode_audio_to_pcm(in_path)
        audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        import time as _t
        t0 = _t.time()
        whisper_model = G_STATE["whisper"]
        segments, info = whisper_model.transcribe(
            audio, beam_size=1, vad_filter=False, language=language or None)
        text = " ".join(seg.text for seg in segments).strip()
        dur = round(_t.time() - t0, 3)
        _job_set(jid, "done",
                 result={"text": text,
                         "language": getattr(info, "language", None) or "",
                         "duration": round(getattr(info, "duration", 0) or 0, 3),
                         "transcribe_seconds": dur})
    except Exception as e:
        _job_set(jid, "error", error=str(e)[:300])
    finally:
        try:
            if os.path.exists(in_path):
                os.remove(in_path)
        except Exception:
            pass


def _run_tts_job(jid, text, voice, speed, lang, fmt):
    try:
        import numpy as np
        kokoro = G_STATE["kokoro"]
        samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()

        wav_path = os.path.join(LOG_DIR, f"tts_job_{jid}.wav")
        import wave
        with wave.open(wav_path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(int(sample_rate))
            w.writeframes(pcm)

        out_path = wav_path
        media_type = "audio/wav"
        if fmt == "ogg":
            out_path = wav_path + ".ogg"
            r = run(["ffmpeg", "-y", "-i", wav_path, "-c:a", "libopus", "-b:a", "32k",
                     "-ac", "1", "-ar", "48000", out_path, "-loglevel", "error"], timeout=120)
            if r.returncode != 0 or not os.path.exists(out_path):
                raise RuntimeError("ogg encode failed")
            media_type = "audio/ogg"
        elif fmt == "mp3":
            out_path = wav_path + ".mp3"
            r = run(["ffmpeg", "-y", "-i", wav_path, "-c:a", "libmp3lame", "-b:a", "64k",
                     out_path, "-loglevel", "error"], timeout=120)
            if r.returncode != 0 or not os.path.exists(out_path):
                raise RuntimeError("mp3 encode failed")
            media_type = "audio/mpeg"

        with open(out_path, "rb") as f:
            audio = f.read()
        _job_set(jid, "done", result={"audio": audio, "media_type": media_type,
                                      "format": fmt}, media_type=media_type)
    except Exception as e:
        _job_set(jid, "error", error=str(e)[:300])
    finally:
        for p in (os.path.join(LOG_DIR, f"tts_job_{jid}.wav"),
                  os.path.join(LOG_DIR, f"tts_job_{jid}.wav.ogg"),
                  os.path.join(LOG_DIR, f"tts_job_{jid}.wav.mp3")):
            try:
                if os.path.exists(p):
                    os.remove(p)
            except Exception:
                pass


G_STATE = {}


def build_app(state):
    from fastapi import FastAPI, Request, UploadFile, File, Form
    from fastapi.responses import JSONResponse, Response

    app = FastAPI()

    @app.middleware("http")
    async def auth_middleware(request: Request, call_next):
        auth = request.headers.get("authorization", "")
        expected = f"Bearer {TOKEN}"
        if not constant_time_compare(auth, expected):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        return await call_next(request)

    @app.get("/health")
    async def health():
        return {
            "ok": True,
            "tts_provider": "kokoro-onnx",
            "tts_model": state["kokoro_model"],
            "stt_model": "faster-whisper-base",
            "models_dir": MODEL_DIR,
            "voices_count": len(state["voices"]),
            "kokoro_loaded": state["kokoro"] is not None,
            "whisper_loaded": state["whisper"] is not None,
            "jobs_queued": sum(1 for j in jobs.values() if j["status"] in ("queued", "running")),
        }

    @app.post("/stt")
    async def stt(file: UploadFile = File(...), language: str | None = Form(None)):
        contents = await file.read()
        if len(contents) > MAX_STT_MB * 1024 * 1024:
            return JSONResponse({"error": f"file exceeds {MAX_STT_MB} MB cap"},
                                status_code=400)
        if not contents:
            return JSONResponse({"error": "empty file"}, status_code=400)
        jid = _job_create()
        in_path = os.path.join(LOG_DIR, f"stt_in_{jid}")
        with open(in_path, "wb") as f:
            f.write(contents)
        # mark running
        with jobs_lock:
            j = jobs.get(jid)
            if j:
                j["status"] = "running"
        loop = asyncio.get_event_loop()
        loop.run_in_executor(executor, _run_stt_job, jid, in_path, language)
        return JSONResponse({"job_id": jid, "status": "queued"}, status_code=202)

    @app.post("/tts")
    async def tts(request: Request):
        try:
            data = await request.json()
        except Exception:
            return JSONResponse({"error": "invalid JSON body"}, status_code=400)
        text = str(data.get("text", "")).strip()
        if not text:
            return JSONResponse({"error": "text is required"}, status_code=400)
        if len(text) > MAX_TTS_CHARS:
            return JSONResponse({"error": f"text exceeds {MAX_TTS_CHARS} char cap"},
                                status_code=400)
        voice = str(data.get("voice") or DEFAULT_VOICE).strip() or DEFAULT_VOICE
        try:
            speed = float(data.get("speed") or DEFAULT_SPEED)
        except Exception:
            speed = DEFAULT_SPEED
        lang = str(data.get("lang") or DEFAULT_LANG).strip() or DEFAULT_LANG
        fmt = str(data.get("format") or DEFAULT_FORMAT).strip().lower()
        if fmt not in ("wav", "ogg", "mp3"):
            return JSONResponse({"error": f"unsupported format: {fmt}"}, status_code=400)

        kokoro = state["kokoro"]
        if kokoro is None:
            return JSONResponse({"error": "TTS model not loaded"}, status_code=500)
        available = state["voices"] or []
        if voice not in available:
            voice = DEFAULT_VOICE if DEFAULT_VOICE in available else (available[0] if available else voice)

        jid = _job_create()
        with jobs_lock:
            j = jobs.get(jid)
            if j:
                j["status"] = "running"
        loop = asyncio.get_event_loop()
        loop.run_in_executor(executor, _run_tts_job, jid, text, voice, speed, lang, fmt)
        return JSONResponse({"job_id": jid, "status": "queued", "format": fmt}, status_code=202)

    @app.get("/jobs/{job_id}")
    async def job_status(job_id: str):
        with jobs_lock:
            j = jobs.get(job_id)
        if not j:
            return JSONResponse({"error": "unknown job"}, status_code=404)
        out = {"status": j["status"]}
        if j["status"] == "done":
            r = j["result"] or {}
            out["result"] = {k: v for k, v in r.items() if k != "audio"}
        if j["status"] == "error":
            out["error"] = j["error"]
        return out

    @app.get("/jobs/{job_id}/audio")
    async def job_audio(job_id: str):
        with jobs_lock:
            j = jobs.get(job_id)
        if not j:
            return JSONResponse({"error": "unknown job"}, status_code=404)
        if j["status"] != "done" or not j["result"]:
            return JSONResponse({"error": "audio not ready"}, status_code=409)
        res = j["result"]
        headers = {"X-Audio-Format": res.get("format", "ogg"),
                   "Content-Length": str(len(res["audio"]))}
        return Response(content=res["audio"], media_type=res["media_type"], headers=headers)

    return app


async def supervise_tunnel(tunnel):
    last_url = None
    while True:
        await asyncio.sleep(8)
        if not tunnel.alive():
            log(f"[tunnel] port {tunnel.local_port} process exited; reconnecting")
            for attempt in range(1, 4):
                try:
                    url = await asyncio.to_thread(tunnel.start, 45)
                    log(f"[tunnel] port {tunnel.local_port} reconnected: {url}")
                    if url != last_url:
                        last_url = url
                        log(f"VOICE_API_URL={url}")
                    break
                except Exception as e:
                    log(f"[tunnel] reconnect attempt {attempt} failed: {str(e)[:200]}")
                    await asyncio.sleep(min(5 * attempt, 15))


async def main():
    log("[setup] installing system packages (espeak-ng ffmpeg)")
    apt_install(["espeak-ng", "ffmpeg"])

    log("[setup] installing pip packages")
    pip_install(["kokoro-onnx", "onnxruntime", "faster-whisper",
                 "fastapi", "uvicorn", "python-multipart", "numpy"])

    models_preexisting = 0
    chosen_model = None
    for model_name, precision in KOKORO_MODELS:
        out = os.path.join(KOKORO_DIR, model_name)
        if os.path.exists(out) and os.path.getsize(out) > 1_000_000:
            models_preexisting += 1
            if chosen_model is None:
                chosen_model = model_name
            log(f"[setup] {model_name} reused ({os.path.getsize(out)} bytes)")
            continue
        ok, _ = download_asset(f"{RELEASE_BASE}/{model_name}", out, model_name)
        if ok:
            chosen_model = model_name
            break
    if chosen_model is None:
        raise RuntimeError("failed to download any kokoro model")

    vout = os.path.join(KOKORO_DIR, VOICES_FILE)
    if os.path.exists(vout) and os.path.getsize(vout) > 100_000:
        models_preexisting += 1
        log(f"[setup] {VOICES_FILE} reused ({os.path.getsize(vout)} bytes)")
    else:
        download_asset(f"{RELEASE_BASE}/{VOICES_FILE}", vout, VOICES_FILE)

    log("[setup] loading kokoro-onnx + faster-whisper")
    from kokoro_onnx import Kokoro
    kokoro = Kokoro(os.path.join(KOKORO_DIR, chosen_model),
                    os.path.join(KOKORO_DIR, VOICES_FILE))
    try:
        voices = kokoro.get_voices() or []
    except Exception:
        voices = [DEFAULT_VOICE]

    from faster_whisper import WhisperModel
    whisper = WhisperModel("base", device="cpu", compute_type="int8",
                           download_root=WHISPER_DIR, cpu_threads=2,
                           num_workers=1)

    G_STATE["kokoro"] = kokoro
    G_STATE["whisper"] = whisper

    state = {"kokoro": kokoro, "whisper": whisper,
             "kokoro_model": chosen_model, "voices": voices}
    app = build_app(state)

    import uvicorn
    config = uvicorn.Config(app, host=API_HOST, port=API_PORT,
                            log_level="warning", access_log=False)
    server = uvicorn.Server(config)
    api_task = asyncio.create_task(server.serve())
    deadline = time.time() + 30
    while time.time() < deadline:
        s = socket.socket()
        s.settimeout(0.5)
        try:
            s.connect((API_HOST, API_PORT))
            s.close()
            break
        except Exception:
            s.close()
            await asyncio.sleep(0.2)

    log("[setup] starting serveo tunnel")
    tunnel = Tunnel(API_PORT)
    url = await asyncio.to_thread(tunnel.start, 60)
    log(f"VOICE_API_URL={url}")
    log(f"VOICE_API_TOKEN={TOKEN}")
    log(f"READY=1")
    log(f"MODELS_PREEXISTING={models_preexisting}")
    log(f"KOKORO_MODEL={chosen_model}")

    asyncio.create_task(supervise_tunnel(tunnel))

    while True:
        await asyncio.sleep(300)
        if api_task.done():
            try:
                api_task.result()
            except Exception as e:
                log("[server] uvicorn crashed:", str(e)[:300])
                api_task = asyncio.create_task(server.serve())


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        import traceback
        traceback.print_exc()
        log("FATAL:", str(exc)[:1000])
        sys.exit(1)
