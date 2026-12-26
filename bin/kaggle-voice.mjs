#!/usr/bin/env node
// Kaggle voice STT+TTS — host-side control CLI + library.
// Starts a private CPU Kaggle kernel running a FastAPI voice service exposed
// via a Serveo SSH tunnel. Lazy cold start: kernel launched on first voice
// request, models persisted in /kaggle/working/voice_models and reused.
//
// Adapted from ~/.local/bin/kaggle-browser.mjs (SaveKernel/poll/log SSE /
// tunnel-marker/session persistence) and kaggle-remote.mjs (call/auth).
// CPU-only (enableGpu=false, enableTpu=false), private, internet enabled.
// Never prints the Kaggle token or the voice API token.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const HOME = os.homedir();
const TOKEN_FILE = process.env.KAGGLE_ACCESS_TOKEN_FILE || path.join(HOME, '.kaggle/access_token');
const REMOTE_CONFIG = path.join(HOME, '.kaggle/remote.json');
const STATE_DIR = path.join(HOME, '.local/share/opencode-kaggle-voice');
const SESSION_FILE = process.env.OPENCODE_KAGGLE_VOICE_SESSION || path.join(STATE_DIR, 'session.json');
const KERNEL_SRC = path.join(HOME, '.local/share/opencode-kaggle-voice/kernel_service.py');
const API = 'https://api.kaggle.com/v1';
const SVC = 'kernels.KernelsApiService';
const DEFAULT_SLUG = 'mxffgamer/opencode-voice';
const HEALTH_TIMEOUT_MS = 8000;
const STT_TIMEOUT_MS = 300000;
const TTS_TIMEOUT_MS = 240000;

function readToken() {
  let raw;
  try { raw = fs.readFileSync(TOKEN_FILE, 'utf8'); } catch { raw = process.env.KAGGLE_API_TOKEN || ''; }
  const token = String(raw || '').trim();
  if (!token) { console.error(`No Kaggle token found at ${TOKEN_FILE}`); process.exit(1); }
  return token;
}
const TOKEN = readToken();
const redact = (s) => String(s).split(TOKEN).join('[REDACTED]');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Single-flight cold-start lock.
let launchLock = null;

function loadSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { return null; }
}
function saveSession(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(SESSION_FILE, 0o600); } catch {}
}
function loadRemoteConfig() {
  try { return JSON.parse(fs.readFileSync(REMOTE_CONFIG, 'utf8')); } catch { return {}; }
}

async function call(method, body = {}) {
  let res;
  try {
    res = await fetch(`${API}/${SVC}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'opencode-kaggle-voice/1.0',
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`${method} network error: ${e.message}`);
  }
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok || (data && data.code >= 400)) {
    const msg = data.message || data.error || `HTTP ${res.status}`;
    throw new Error(`${method} failed: ${redact(msg)}`);
  }
  return data;
}

function parseRef(ref) {
  const parts = String(ref || '').split('/').filter(Boolean);
  if (parts.length < 2) throw new Error(`Kernel ref must be owner/slug, got: ${ref}`);
  return { owner: parts[0], slug: parts.slice(1).join('/') };
}

async function getStatus(ref) {
  const { owner, slug } = parseRef(ref);
  return call('GetKernelSessionStatus', { userName: owner, kernelSlug: slug });
}

function parseSseOrLog(raw) {
  const t = String(raw || '').trim();
  if (t.startsWith('data:') || t.includes('\ndata:')) {
    let out = '';
    let err = '';
    for (const line of t.split('\n')) {
      const l = line.trim();
      if (!l.startsWith('data:')) continue;
      const payload = l.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const ev = JSON.parse(payload);
        if (typeof ev.data === 'string') {
          if (ev.stream_name === 'stderr') err += ev.data;
          else out += ev.data;
        }
      } catch {}
    }
    if (out || err) return out + (err.trim() ? `\n[stderr]\n${err}` : '');
  }
  return parseLog(t);
}

function parseLog(log) {
  if (!log) return '';
  const raw = String(log);
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      const stdout = arr.filter((e) => e && e.stream_name !== 'stderr' && typeof e.data === 'string').map((e) => e.data).join('');
      const stderr = arr.filter((e) => e && e.stream_name === 'stderr' && typeof e.data === 'string').map((e) => e.data).join('');
      const noise = /NbConvertApp|SyntaxWarning|mistune\.py|filter_links\.py/;
      const cleanStderr = stderr.split('\n').filter((l) => !noise.test(l)).join('\n');
      return stdout + (cleanStderr.trim() ? `\n[stderr]\n${cleanStderr}` : '');
    }
  } catch {}
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  let out = '';
  let parsedAny = false;
  for (const line of lines) {
    const cleaned = line.replace(/^[[,]/, '').replace(/[\],]$/, '');
    if (!cleaned.startsWith('{')) continue;
    try {
      const ev = JSON.parse(cleaned);
      if (typeof ev.data === 'string') { out += ev.data; parsedAny = true; }
    } catch {}
  }
  return parsedAny ? out : raw;
}

async function fetchSseSnapshot(url, timeoutMs = 8000) {
  const ac = new AbortController();
  let idleTimer = null;
  const totalTimer = setTimeout(() => ac.abort(), timeoutMs);
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), 3500);
  };
  bumpIdle();
  let out = '';
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${TOKEN}`, 'User-Agent': 'opencode-kaggle-voice/1.0' },
      signal: ac.signal,
    });
    if (!res.ok || !res.body) return out;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out += dec.decode(value, { stream: true });
      bumpIdle();
    }
  } catch {
    // SSE streams stay open while the kernel runs; aborting after idle is expected.
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
  return out;
}

async function getLogText(ref) {
  const { owner, slug } = parseRef(ref);
  try {
    const raw = await fetchSseSnapshot(`${API}/kernels/logs/stream/${owner}/${slug}`, 8000);
    const text = parseSseOrLog(raw);
    if (text.trim()) return { text, out: {} };
  } catch {}
  const out = await call('ListKernelSessionOutput', { userName: owner, kernelSlug: slug, pageSize: 20 });
  return { text: parseLog(out.log), out };
}

function parseMarkers(text) {
  const markers = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().match(/^(VOICE_API_URL|VOICE_API_TOKEN|READY|MODELS_PREEXISTING|KOKORO_MODEL)=(\S+)$/);
    if (m) markers[m[1]] = m[2];
  }
  return markers;
}

async function syncSession() {
  const existing = loadSession();
  const ref = existing?.slug;
  if (!ref) return existing;
  let text;
  try {
    text = (await getLogText(ref)).text;
  } catch {
    return existing;
  }
  const m = parseMarkers(text);
  if (!m.READY || !m.VOICE_API_URL || !m.VOICE_API_TOKEN) return existing;
  const next = {
    ...existing,
    slug: ref,
    apiUrl: m.VOICE_API_URL,
    token: m.VOICE_API_TOKEN,
    updatedAt: new Date().toISOString(),
  };
  const changed = ['apiUrl', 'token'].some((k) => existing[k] !== next[k]);
  if (changed) saveSession(next);
  return changed ? next : existing;
}

async function voiceFetch(session, method, apiPath, body, timeoutMs = 60000) {
  if (!session?.apiUrl || !session?.token) throw new Error('No active Kaggle voice session. Run: kaggle-voice start');
  let res;
  try {
    res = await fetch(session.apiUrl + apiPath, {
      method,
      headers: {
        Authorization: `Bearer ${session.token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Voice API unreachable (${e.message}). The Kaggle session may have timed out or stopped; run: kaggle-voice start`);
  }
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data.error || data.message || `HTTP ${res.status}`;
    throw new Error(`Voice API error: ${redact(msg)}`);
  }
  return { status: res.status, data, headers: res.headers };
}

async function healthCheck(session) {
  if (!session) return false;
  try {
    await voiceFetch(session, 'GET', '/health', undefined, HEALTH_TIMEOUT_MS);
    return true;
  } catch { return false; }
}

async function healthJson(session) {
  if (!session) return null;
  const r = await voiceFetch(session, 'GET', '/health', undefined, HEALTH_TIMEOUT_MS);
  return r.data;
}

function isTerminalOk(status) {
  return ['COMPLETE', 'COMPLETED', 'SUCCEEDED'].includes(String(status || '').toUpperCase());
}
function isTerminalFail(status) {
  return ['ERROR', 'FAILED', 'CANCELLED', 'CANCELED', 'CANCELING'].includes(String(status || '').toUpperCase());
}

async function waitForMarkers(ref, timeoutMs) {
  const start = Date.now();
  let lastStatus = '';
  while (Date.now() - start < timeoutMs) {
    let st = {};
    try { st = await getStatus(ref); } catch (e) { console.error('[kaggle-voice] status check:', redact(e.message)); }
    const status = String(st.status || '').toUpperCase();
    if (status && status !== lastStatus) {
      console.log(`[kaggle-voice] status=${status} (${Math.round((Date.now()-start)/1000)}s)`);
      lastStatus = status;
    }
    if (isTerminalFail(status)) {
      const tail = '';
      throw new Error(`Kernel ${status}${st.failureMessage ? `: ${st.failureMessage}` : ''}`);
    }
    if (isTerminalOk(status)) {
      throw new Error(`Kernel exited before READY (status=${status})`);
    }
    try {
      const { text } = await getLogText(ref);
      const m = parseMarkers(text);
      if (m.READY && m.VOICE_API_URL && m.VOICE_API_TOKEN) {
        return { url: m.VOICE_API_URL, token: m.VOICE_API_TOKEN,
                 modelsPreexisting: m.MODELS_PREEXISTING, kokoroModel: m.KOKORO_MODEL };
      }
    } catch {}
    await sleep(5000);
  }
  throw new Error(`Timed out waiting for voice READY markers after ${Math.round(timeoutMs/1000)}s`);
}

async function cmdStart(opts) {
  const source = fs.readFileSync(KERNEL_SRC, 'utf8');
  let ref = opts.flags.slug ? String(opts.flags.slug) : DEFAULT_SLUG;
  const { slug } = parseRef(ref);
  const timeoutSec = Number(opts.flags.timeout || 43200);
  const title = slug.split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');

  console.log(`[kaggle-voice] pushing private CPU kernel -> ${ref} (internet enabled)`);
  const body = {
    slug: ref,
    newTitle: title,
    text: source,
    language: 'python',
    kernelType: 'script',
    isPrivate: true,
    enableGpu: false,
    enableTpu: false,
    enableInternet: true,
    datasetDataSources: [],
    kernelDataSources: [],
    competitionDataSources: [],
    modelDataSources: [],
    categoryIds: [],
    sessionTimeoutSeconds: timeoutSec,
  };
  const res = await call('SaveKernel', body);
  if (res.error) throw new Error(`SaveKernel error: ${res.error}`);
  console.log(`[kaggle-voice] saved version ${res.versionNumber || '?'}: ${res.url || ref}`);

  const waitSec = Number(opts.flags['start-timeout'] || 900);
  const start = Date.now();
  let lastStatus = '';
  let text = '';
  let markers = {};

  while (true) {
    const elapsed = Math.round((Date.now() - start) / 1000);
    let st = {};
    try { st = await getStatus(ref); } catch (e) { console.error('[kaggle-voice] status check:', redact(e.message)); }
    const status = String(st.status || '').toUpperCase();
    if (status && status !== lastStatus) {
      console.log(`[kaggle-voice] status=${status} (${elapsed}s)`);
      lastStatus = status;
    }
    try {
      const log = await getLogText(ref);
      text = log.text || text;
      markers = parseMarkers(text);
    } catch {}
    if (markers.READY && markers.VOICE_API_URL && markers.VOICE_API_TOKEN) {
      const session = {
        slug: ref,
        apiUrl: markers.VOICE_API_URL,
        token: markers.VOICE_API_TOKEN,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      saveSession(session);
      // Verify API before declaring success.
      let healthy = false;
      for (let i = 0; i < 5 && !healthy; i++) {
        healthy = await healthCheck(session);
        if (!healthy) await sleep(2000);
      }
      if (!healthy) {
        throw new Error('Kernel reported READY but voice API is not reachable yet. Check: kaggle-voice logs');
      }
      console.log('[kaggle-voice] voice service ready');
      console.log(`API URL: ${session.apiUrl}`);
      console.log('Auth token: stored locally (hidden)');
      console.log(`Models preexisting: ${markers.MODELS_PREEXISTING || '0'}`);
      console.log(`Kokoro model: ${markers.KOKORO_MODEL || '-'}`);
      return;
    }
    if (isTerminalFail(status)) {
      const tail = text ? text.split('\n').slice(-40).join('\n') : '';
      throw new Error(`Kernel ${status}${st.failureMessage ? `: ${st.failureMessage}` : ''}\n--- kernel log tail ---\n${redact(tail)}`);
    }
    if (isTerminalOk(status)) {
      const tail = text ? text.split('\n').slice(-40).join('\n') : '';
      throw new Error(`Kernel exited before READY (status=${status})\n--- kernel log tail ---\n${redact(tail)}`);
    }
    if (Date.now() - start > waitSec * 1000) {
      const tail = text ? text.split('\n').slice(-30).join('\n') : '';
      throw new Error(`Timed out waiting for voice service after ${waitSec}s (status=${status || 'unknown'})\n--- kernel log tail ---\n${redact(tail)}`);
    }
    await sleep(5000);
  }
}

async function cmdStop(opts) {
  const s = loadSession();
  const ref = s?.slug || opts.flags.slug;
  if (!ref) throw new Error('No saved voice session/ref.');
  const { owner, slug } = parseRef(ref);
  let stopped = false;
  for (const method of ['StopKernel', 'StopKernelSession']) {
    try {
      const res = await call(method, { userName: owner, kernelSlug: slug });
      if (res && !res.error) { stopped = true; console.log(`[kaggle-voice] stop requested via ${method}`); break; }
    } catch (e) {
      // try next method name
    }
  }
  if (!stopped) console.log('[kaggle-voice] Could not confirm a stop API; the kernel will stop at its Kaggle timeout.');
  try { fs.unlinkSync(SESSION_FILE); } catch {}
  console.log('[kaggle-voice] local session cleared.');
}

async function cmdStatus() {
  const existing = loadSession();
  if (!existing) { console.log('No saved Kaggle voice session.'); return; }
  let s = existing;
  try { s = await syncSession(); } catch {}
  let kaggleStatus = 'unknown';
  try {
    const st = await getStatus(s.slug);
    kaggleStatus = String(st.status || 'unknown');
  } catch (e) {
    kaggleStatus = `error: ${redact(e.message)}`;
  }
  const healthy = await healthCheck(s);
  let health = null;
  if (healthy) {
    try { health = await healthJson(s); } catch {}
  }
  console.log(`Kernel: ${s.slug}`);
  console.log(`Kaggle status: ${kaggleStatus}`);
  console.log(`Voice API: ${healthy ? 'reachable' : 'NOT reachable'}`);
  if (health) {
    console.log(`TTS: ${health.tts_provider} / ${health.tts_model}`);
    console.log(`STT: ${health.stt_model}`);
    console.log(`Models dir: ${health.models_dir} (voices: ${health.voices_count})`);
    console.log(`Kokoro loaded: ${health.kokoro_loaded}  Whisper loaded: ${health.whisper_loaded}`);
  }
  console.log(`API URL: ${s.apiUrl}`);
  console.log(`Started: ${s.startedAt}`);
  if (s.updatedAt) console.log(`Tunnel refreshed: ${s.updatedAt}`);
}

async function cmdSync() {
  const existing = loadSession();
  if (!existing) throw new Error('No saved Kaggle voice session. Run: kaggle-voice start');
  const s = await syncSession();
  const changed = s.updatedAt && s.updatedAt !== existing.updatedAt;
  console.log(changed ? 'Session refreshed with the latest tunnel URL.' : 'Session is already current.');
  return s;
}

async function cmdLogs(opts) {
  const s = loadSession();
  const lines = Number(opts.flags.lines || 80);
  const ref = s?.slug || opts.flags.slug;
  if (!ref) throw new Error('No saved session/ref. Pass --slug owner/slug.');
  const { text } = await getLogText(ref);
  const arr = text.split('\n');
  console.log(redact(arr.slice(-lines).join('\n')));
}

// ---------- Library exports ----------

async function ensureVoiceSession(opts = {}) {
  const onColdStart = opts.onColdStart;
  const existing = loadSession();
  // Fast path: quick health check on saved session.
  if (existing && existing.apiUrl && existing.token) {
    try {
      if (await healthCheck(existing)) return existing;
    } catch {}
    // Unhealthy: if kernel still RUNNING, resync markers from logs.
    try {
      const st = await getStatus(existing.slug);
      if (String(st.status || '').toUpperCase() === 'RUNNING') {
        const synced = await syncSession();
        if (synced && synced.apiUrl && synced.token && await healthCheck(synced)) return synced;
      }
    } catch {}
    // Still unhealthy: stop & relaunch.
    try { await cmdStop({ flags: { slug: existing.slug } }); } catch {}
  }
  // Cold start path (single-flight).
  if (!launchLock) {
    launchLock = (async () => {
      let session = null;
      try {
        if (typeof onColdStart === 'function') {
          try { await onColdStart(); } catch {}
        }
        await cmdStart({ flags: {} });
        session = loadSession();
      } finally {
        launchLock = null;
      }
      if (!session || !session.apiUrl || !session.token) throw new Error('Voice session start failed: no session saved.');
      return session;
    })();
  }
  return await launchLock;
}

async function quickFetch(session, path, opts = {}, timeoutMs = 12000) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(session.apiUrl + path, {
        ...opts,
        headers: { ...(opts.headers || {}), Authorization: `Bearer ${session.token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res;
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await sleep(750);
    }
  }
  throw lastErr;
}

async function pollJob(session, jobId, deadlineMs, intervalMs = 750) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    const res = await quickFetch(session, `/jobs/${jobId}`, {}, 12000);
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
    if (!res.ok) {
      if (res.status === 404) throw new Error(`job ${jobId} not found`);
      throw new Error(`job poll failed: HTTP ${res.status}`);
    }
    if (data.status === 'done') return data;
    if (data.status === 'error') throw new Error(`job failed: ${redact(String(data.error || 'job error'))}`);
    await sleep(intervalMs);
  }
  throw new Error(`job ${jobId} did not complete before deadline`);
}

async function voiceStt(buffer, filename, { language, mime, onColdStart } = {}) {
  let session = await ensureVoiceSession({ onColdStart });
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: mime || 'application/octet-stream' }), filename || 'voice.ogg');
      if (language) form.append('language', language);
      const res = await quickFetch(session, '/stt', { method: 'POST', body: form }, STT_TIMEOUT_MS);
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
      if (!res.ok) {
        const msg = data.error || data.message || `HTTP ${res.status}`;
        if (res.status === 401 && attempt === 0) {
          session = await resyncOnce(session);
          continue;
        }
        throw new Error(`STT failed: ${redact(msg)}`);
      }
      const jobId = data.job_id;
      if (!jobId) throw new Error('STT job not accepted');
      const done = await pollJob(session, jobId, STT_TIMEOUT_MS);
      const r = done.result || {};
      return { text: String(r.text || ''), language: String(r.language || '') };
    } catch (e) {
      lastErr = e;
      if (attempt === 0) {
        try { session = await resyncOnce(session); } catch {}
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function voiceTts(text, { voice, speed, lang, format, onColdStart } = {}) {
  let session = await ensureVoiceSession({ onColdStart });
  const body = JSON.stringify({ text, voice, speed, lang, format: format || 'ogg' });
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await quickFetch(session, '/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }, TTS_TIMEOUT_MS);
      const text2 = await res.text();
      let data = {};
      try { data = text2 ? JSON.parse(text2) : {}; } catch { data = {}; }
      if (!res.ok) {
        const msg = data.error || data.message || `HTTP ${res.status}`;
        if (res.status === 401 && attempt === 0) {
          session = await resyncOnce(session);
          continue;
        }
        throw new Error(`TTS failed: ${redact(msg)}`);
      }
      const jobId = data.job_id;
      if (!jobId) throw new Error('TTS job not accepted');
      const done = await pollJob(session, jobId, TTS_TIMEOUT_MS);
      const r = done.result || {};
      const fmt = String(format || 'ogg').toLowerCase();
      const mime = fmt === 'wav' ? 'audio/wav' : (fmt === 'mp3' ? 'audio/mpeg' : 'audio/ogg');
      const audioRes = await quickFetch(session, `/jobs/${jobId}/audio`, {}, 60000);
      if (!audioRes.ok) throw new Error(`TTS audio fetch failed: HTTP ${audioRes.status}`);
      const buf = Buffer.from(await audioRes.arrayBuffer());
      const xaf = audioRes.headers.get && audioRes.headers.get('x-audio-format');
      return { buffer: buf, mime: xaf || mime, format: xaf || fmt };
    } catch (e) {
      lastErr = e;
      if (attempt === 0) {
        try { session = await resyncOnce(session); } catch {}
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function resyncOnce(session) {
  try {
    const s = await syncSession();
    if (s && s.apiUrl && s.token) return s;
  } catch {}
  // Force full restart of this session.
  try { await cmdStop({ flags: { slug: session.slug } }); } catch {}
  throw new Error('Voice session resync failed; session may be stale.');
}

async function voiceHealth() {
  const s = loadSession();
  if (!s) return { ok: false, reason: 'no session' };
  try {
    const healthy = await healthCheck(s);
    let health = null;
    if (healthy) health = await healthJson(s);
    return { ok: healthy, apiUrl: s.apiUrl, health };
  } catch (e) {
    return { ok: false, reason: redact(e.message) };
  }
}

async function voiceStop() {
  await cmdStop({ flags: {} });
}

function isVoiceWarm() {
  const s = loadSession();
  return Boolean(s && s.apiUrl && s.token);
}

// ---------- CLI ----------

function usage(exitCode = 0) {
  const msg = `Usage:
  kaggle-voice start [--slug <owner/slug>] [--timeout <seconds>] [--start-timeout <seconds>]
  kaggle-voice ensure
  kaggle-voice stop
  kaggle-voice status
  kaggle-voice sync
  kaggle-voice logs [--lines <n>]
  kaggle-voice stt <file> [--language xx]
  kaggle-voice tts <text> [--out file] [--format ogg|wav|mp3]
CPU-only private Kaggle kernel serving STT (faster-whisper) + TTS (kokoro-onnx) via Serveo.`;
  (exitCode ? console.error : console.log)(msg);
  process.exit(exitCode);
}

function parseArgs(argv) {
  const opts = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { opts.flags[key] = next; i++; }
      else opts.flags[key] = true;
    } else opts.positional.push(a);
  }
  return opts;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const opts = parseArgs(rest);
  switch (cmd) {
    case 'start': await cmdStart(opts); break;
    case 'ensure': await ensureVoiceSession({}); console.log('[kaggle-voice] session ensured.'); break;
    case 'stop': await cmdStop(opts); break;
    case 'status': await cmdStatus(); break;
    case 'sync': await cmdSync(); break;
    case 'logs': case 'log': await cmdLogs(opts); break;
    case 'stt': {
      const file = opts.positional[0];
      if (!file) usage(2);
      const buf = fs.readFileSync(path.resolve(file));
      const res = await voiceStt(buf, path.basename(file), { language: opts.flags.language });
      console.log(res.text);
      break;
    }
    case 'tts': {
      const text = opts.positional[0];
      if (!text) usage(2);
      const out = opts.flags.out;
      const res = await voiceTts(text, { format: opts.flags.format });
      if (out) {
        fs.writeFileSync(path.resolve(out), res.buffer);
        console.log(`TTS written: ${out} (${res.buffer.length} bytes, ${res.mime})`);
      } else {
        process.stdout.write(res.buffer);
      }
      break;
    }
    case 'help': case '--help': case '-h': case undefined: usage(cmd ? 2 : 0); break;
    default: console.error(`Unknown command: ${cmd}`); usage(2);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch((e) => {
  console.error(`kaggle-voice: ${redact(e.message || e)}`);
  process.exit(1);
});

export {
  ensureVoiceSession,
  voiceStt,
  voiceTts,
  voiceHealth,
  voiceStop,
  isVoiceWarm,
  loadSession,
  saveSession,
  TOKEN_FILE,
  STATE_DIR,
  SESSION_FILE,
  KERNEL_SRC,
  DEFAULT_SLUG,
};
