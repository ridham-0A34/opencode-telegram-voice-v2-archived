#!/usr/bin/env node
// OpenCode <-> Telegram bridge.
// Long-polls Telegram for messages from allowed chats and runs `opencode run`
// in an ongoing session, sending the answer back to the chat.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const HOME = os.homedir();
const USR_BIN = '/data/data/com.termux/files/usr/bin';
const CONFIG_PATH = process.env.OPENCODE_TELEGRAM_CONFIG || path.join(HOME, '.config/opencode/telegram-bot.json');
const STATE_DIR = process.env.OPENCODE_TELEGRAM_STATE_DIR || path.join(HOME, '.local/share/opencode-telegram-bot');
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const PID_PATH = path.join(STATE_DIR, 'bot.pid');

function loadConfig() {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    console.error(`Cannot read config ${CONFIG_PATH}: ${e.message}`);
    process.exit(1);
  }
  if (!cfg.token || typeof cfg.token !== 'string') {
    console.error('Config is missing "token"');
    process.exit(1);
  }
  if (!Array.isArray(cfg.allowedChats) || cfg.allowedChats.length === 0) {
    console.error('Config is missing "allowedChats"');
    process.exit(1);
  }
  return cfg;
}

const config = loadConfig();
const TOKEN = config.token.trim();
const API_BASE = `https://api.telegram.org/bot${TOKEN}`;
const ALLOWED = new Set(config.allowedChats.map(String));
const OPENCODE_BIN = config.opencodeBin || (fs.existsSync(path.join(USR_BIN, 'opencode')) ? path.join(USR_BIN, 'opencode') : 'opencode');
const DEFAULT_CWD = config.workdir || HOME;
const MAX_CHUNK = 3500;

const HELP_TEXT = `🤖 OpenCode Telegram Bot

Send any text message and OpenCode will reply in an ongoing session.

Commands:
/help — show this help
/new — start a fresh session
/session — show current session ID
/status — show directory, model, session and state
/stop — interrupt the running request (cancels queued messages too)
/model [provider/model | reset] — show or set the model
/cd [path] — show or change the working directory (starts a new session)

Everything runs on this device through OpenCode.`;

function redact(value) {
  return String(value).split(TOKEN).join('[REDACTED]');
}

function log(...args) {
  console.log(`[${new Date().toISOString()}] ${args.map((a) => redact(typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
}

function logErr(...args) {
  console.error(`[${new Date().toISOString()}] ERROR ${args.map((a) => redact(typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a))).join(' ')}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let state = { offset: 0, chats: {} };

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (raw && typeof raw === 'object') {
      state.offset = Number.isFinite(raw.offset) ? raw.offset : 0;
      state.chats = raw.chats && typeof raw.chats === 'object' ? raw.chats : {};
    }
  } catch {
    // No state yet.
  }
}

function saveState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH);
  } catch (e) {
    logErr('saveState failed:', e.message);
  }
}

function chatState(chatId) {
  const key = String(chatId);
  if (!state.chats[key] || typeof state.chats[key] !== 'object') {
    state.chats[key] = {};
  }
  const cs = state.chats[key];
  if (!cs.cwd) cs.cwd = DEFAULT_CWD;
  if (cs.sessionId === undefined) cs.sessionId = null;
  if (cs.model === undefined) cs.model = null;
  if (cs.agent === undefined) cs.agent = config.agent || null;
  return cs;
}

// ---------------------------------------------------------------------------
// Telegram API
// ---------------------------------------------------------------------------

async function tg(method, payload = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(`${API_BASE}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (e) {
      if (e.name === 'AbortError') {
        const err = new Error(`${method} timed out`);
        err.abort = true;
        throw err;
      }
      throw new Error(`${method} network error: ${e.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const err = new Error(`${method} failed: ${data.description || `HTTP ${res.status}`}`);
      err.code = data.error_code;
      err.description = data.description || '';
      err.retryAfter = data.parameters && data.parameters.retry_after;
      throw err;
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

async function sendMessageWithRetry(chatId, text, extra = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await tg('sendMessage', {
        chat_id: chatId,
        text: String(text).slice(0, 4000),
        ...extra,
      });
    } catch (e) {
      lastErr = e;
      if (e.code === 429) {
        await sleep(((e.retryAfter || 1) * 1000) + 200);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function safeSend(chatId, text) {
  try {
    return await sendMessageWithRetry(chatId, text);
  } catch (e) {
    logErr(`send to ${chatId} failed:`, e.message);
    return null;
  }
}

function splitText(text, max = MAX_CHUNK) {
  const str = String(text ?? '');
  if (str.length <= max) return [str];
  const chunks = [];
  let rest = str;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Minimal safe Markdown -> Telegram HTML. Falls back to plain text on any error.
function mdToHtml(md) {
  const blocks = [];
  let s = md.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, _lang, code) => {
    const i = blocks.push(`<pre>${escapeHtml(code.replace(/\n$/, ''))}</pre>`) - 1;
    return `\u0000B${i}\u0000`;
  });

  const inline = [];
  s = s.replace(/`([^`\n]+)`/g, (_, code) => {
    const i = inline.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return `\u0000I${i}\u0000`;
  });

  s = escapeHtml(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url.replace(/"/g, '%22')}">${label}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  s = s.replace(/\u0000B(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
  s = s.replace(/\u0000I(\d+)\u0000/g, (_, i) => inline[Number(i)]);
  return s;
}

async function sendOne(chatId, chunk) {
  const html = mdToHtml(chunk);
  try {
    return await sendMessageWithRetry(chatId, html, { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (e) {
    if (e.code === 400) {
      return await sendMessageWithRetry(chatId, chunk, { disable_web_page_preview: true });
    }
    throw e;
  }
}

async function editOne(chatId, messageId, chunk) {
  if (!messageId) {
    await sendOne(chatId, chunk);
    return false;
  }
  const payloads = [
    { text: mdToHtml(chunk), parse_mode: 'HTML', disable_web_page_preview: true },
    { text: chunk, disable_web_page_preview: true },
  ];
  for (const payload of payloads) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await tg('editMessageText', { chat_id: chatId, message_id: messageId, ...payload });
        return true;
      } catch (e) {
        if (e.code === 429) {
          await sleep(((e.retryAfter || 1) * 1000) + 200);
          continue;
        }
        if (/message is not modified/i.test(e.description || '')) return true;
        break;
      }
    }
  }
  await sendOne(chatId, chunk);
  return false;
}

async function editStatus(chatId, messageId, text) {
  if (!messageId) {
    await safeSend(chatId, text);
    return;
  }
  try {
    await tg('editMessageText', { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true });
  } catch (e) {
    if (!/message is not modified/i.test(e.description || '')) {
      await safeSend(chatId, text);
    }
  }
}

async function deliverResponse(chatId, placeholderId, text) {
  const chunks = splitText(text, MAX_CHUNK);
  if (!chunks.length) return;
  if (placeholderId) {
    const ok = await editOne(chatId, placeholderId, chunks[0]);
    if (!ok) {
      try { await tg('deleteMessage', { chat_id: chatId, message_id: placeholderId }); } catch {}
    }
    for (let i = 1; i < chunks.length; i++) {
      await sendOne(chatId, chunks[i]);
    }
  } else {
    for (const chunk of chunks) {
      await sendOne(chatId, chunk);
    }
  }
}

// ---------------------------------------------------------------------------
// Voice notes / STT + TTS (option C, no telephony)
// ---------------------------------------------------------------------------

const STT_ORDER = ['openai', 'groq', 'elevenlabs', 'deepgram', 'kaggle'];
const TTS_KEYED_ORDER = ['openai', 'elevenlabs', 'deepgram'];
const TTS_ORDER = ['openai', 'elevenlabs', 'deepgram', 'kaggle', 'kokoro'];
const KAGGLE_COLD_START_MSG = '⏳ Cold-starting the Kaggle voice engine (first voice request, may take a few minutes)…';
const PROVIDER_KEY_ENV = {
  openai: 'OPENAI_API_KEY',
  groq: 'GROQ_API_KEY',
  elevenlabs: 'ELEVENLABS_API_KEY',
  deepgram: 'DEEPGRAM_API_KEY',
};
const DEFAULT_KOKORO_API_URL = 'https://pendrokar-kokoro-tts.hf.space';
const KOKORO_CHAR_LIMIT = 5000;
const KOKORO_DEFAULT_VOICE = 'af_heart';
const KOKORO_DEFAULT_LANG = 'en-us';
const KOKORO_DEFAULT_SPEED = 1;
// LAME MP3 sample rates (Hz) supported by the vendored lamejs encoder.
const MP3_SUPPORTED_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const MAX_VOICE_BYTES = 20 * 1024 * 1024; // Telegram cloud download limit

// Lazy load of the Kaggle voice host helper (kept out of the critical import
// path so importing the bot never touches Kaggle or the network).
const VOICE_HELPER_PATH = path.join(HOME, '.local/bin/kaggle-voice.mjs');
let voiceHelperModule = null;
async function loadVoiceHelper() {
  if (!voiceHelperModule) {
    voiceHelperModule = await import(pathToFileURL(VOICE_HELPER_PATH).href);
  }
  return voiceHelperModule;
}

async function voiceStt(buffer, filename, opts = {}) {
  const h = await loadVoiceHelper();
  return h.voiceStt(buffer, filename, opts);
}

async function voiceTts(text, opts = {}) {
  const h = await loadVoiceHelper();
  return h.voiceTts(text, opts);
}

function envStr(key) {
  const v = process.env[key];
  return typeof v === 'string' ? v.trim() : '';
}

function sectionApiKey(sec, kind) {
  if (sec && sec.apiKey && String(sec.apiKey).trim()) return String(sec.apiKey).trim();
  const gen = kind === 'stt' ? envStr('STT_API_KEY') : envStr('TTS_API_KEY');
  if (gen) return gen;
  return '';
}

function providerKey(provider, fallback) {
  const v = envStr(PROVIDER_KEY_ENV[provider]);
  return v || fallback;
}

function defaultSttModel(provider) {
  const m = { openai: 'gpt-4o-transcribe', groq: 'whisper-large-v3-turbo', elevenlabs: 'scribe_v2' };
  return m[provider] || '';
}
function defaultTtsVoice(provider) {
  return { elevenlabs: '21m00Tcm4TlvDq8ikWAM' }[provider] || '';
}

function resolveStt(sec) {
  if (!sec || typeof sec !== 'object') return null;
  const envProvider = envStr('STT_PROVIDER');
  const cfgProvider = sec.provider && String(sec.provider).toLowerCase() !== 'auto' ? String(sec.provider).toLowerCase() : '';
  const explicit = cfgProvider || envProvider.toLowerCase();
  const order = (explicit && explicit !== 'auto' && STT_ORDER.includes(explicit)) ? [explicit] : STT_ORDER;
  const baseKey = sectionApiKey(sec, 'stt');
  const apiUrl = envStr('STT_API_URL') || String(sec.apiUrl || '').trim();
  const model = envStr('STT_MODEL') || String(sec.model || '').trim();
  const language = envStr('STT_LANGUAGE') || String(sec.language || '').trim();
  for (const p of order) {
    if (p === 'kaggle') {
      return { provider: 'kaggle', apiKey: '', apiUrl, model, language };
    }
    const key = baseKey || providerKey(p, '');
    if (key) {
      return { provider: p, apiKey: key, apiUrl, model: model || defaultSttModel(p), language };
    }
  }
  return null;
}

function resolveTts(sec) {
  if (!sec || typeof sec !== 'object') return null;
  const envProvider = envStr('TTS_PROVIDER');
  const cfgProvider = sec.provider && String(sec.provider).toLowerCase() !== 'auto' ? String(sec.provider).toLowerCase() : '';
  const explicit = cfgProvider || envProvider.toLowerCase();
  const apiUrl = envStr('TTS_API_URL') || String(sec.apiUrl || '').trim();
  const model = envStr('TTS_MODEL') || String(sec.model || '').trim();
  const voice = envStr('TTS_VOICE') || String(sec.voice || '').trim();

  // Kokoro-specific knobs (config voice.tts.kokoro + KOKORO_TTS_* env).
  const kokoroSec = sec.kokoro && typeof sec.kokoro === 'object' ? sec.kokoro : {};
  const kokoroApiUrl = envStr('KOKORO_TTS_API_URL') || String(kokoroSec.apiUrl || '').trim() || DEFAULT_KOKORO_API_URL;
  const kokoroLang = envStr('KOKORO_TTS_LANG') || String(kokoroSec.lang || KOKORO_DEFAULT_LANG).trim();
  let kokoroSpeed = Number(envStr('KOKORO_TTS_SPEED') !== '' ? envStr('KOKORO_TTS_SPEED') : kokoroSec.speed);
  if (!Number.isFinite(kokoroSpeed)) kokoroSpeed = KOKORO_DEFAULT_SPEED;
  if (kokoroSpeed < 0.5) kokoroSpeed = 0.5;
  if (kokoroSpeed > 2) kokoroSpeed = 2;
  const kokoroVoice = voice || String(kokoroSec.voice || KOKORO_DEFAULT_VOICE).trim();

  function kokoroResult() {
    return {
      provider: 'kokoro',
      apiKey: '',
      apiUrl: kokoroApiUrl,
      model: '',
      voice: kokoroVoice,
      kokoro: { apiUrl: kokoroApiUrl, lang: kokoroLang, speed: kokoroSpeed },
    };
  }

  function kaggleTtsResult() {
    return {
      provider: 'kaggle',
      apiKey: '',
      apiUrl: '',
      model: '',
      voice: kokoroVoice,
      kokoro: { apiUrl: kokoroApiUrl, lang: kokoroLang, speed: kokoroSpeed },
    };
  }

  // Explicit provider wins (kokoro allowed and keyless).
  if (explicit && explicit !== 'auto') {
    if (explicit === 'kokoro') return kokoroResult();
    if (explicit === 'kaggle') return kaggleTtsResult();
    if (TTS_KEYED_ORDER.includes(explicit)) {
      const baseKey = sectionApiKey(sec, 'tts');
      const key = baseKey || providerKey(explicit, '');
      if (key) return { provider: explicit, apiKey: key, apiUrl, model, voice: voice || defaultTtsVoice(explicit) };
      return null; // explicit keyed provider but no key configured
    }
    return null; // unknown provider
  }

  // Auto: iterate keyed providers by resolved key, fall back to keyless kaggle
  // (and then kokoro as an explicit choice). No keys here -> auto resolves to kaggle.
  const baseKey = sectionApiKey(sec, 'tts');
  for (const p of TTS_KEYED_ORDER) {
    const key = baseKey || providerKey(p, '');
    if (key) return { provider: p, apiKey: key, apiUrl, model, voice: voice || defaultTtsVoice(p) };
  }
  return kaggleTtsResult();
}

function resolveVoiceConfig() {
  const vc = (config.voice && typeof config.voice === 'object') ? config.voice : {};
  const maxVoiceChars = (() => {
    const n = Number(vc.maxVoiceChars);
    return Number.isFinite(n) && n > 0 ? n : 1200;
  })();
  return {
    enabled: vc.enabled !== false,
    replyWithVoice: vc.replyWithVoice !== false,
    maxVoiceChars,
    replyTextAlso: vc.replyTextAlso === true,
    stt: resolveStt(vc.stt),
    tts: resolveTts(vc.tts),
  };
}

async function fetchWithTimeout(url, opts, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`request timed out after ${timeoutMs}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---- STT providers ----

async function sttOpenai(buffer, mimeType, stt) {
  const url = (stt.apiUrl || 'https://api.openai.com/v1') + '/audio/transcriptions';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), 'voice.ogg');
  form.append('model', stt.model || 'gpt-4o-transcribe');
  if (stt.language) form.append('language', stt.language);
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Bearer ${stt.apiKey}` }, body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenAI STT failed: ${data.error && data.error.message ? data.error.message : `HTTP ${res.status}`}`);
  return String(data.text || '').trim();
}

async function sttGroq(buffer, mimeType, stt) {
  const url = (stt.apiUrl || 'https://api.groq.com/openai/v1') + '/audio/transcriptions';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), 'voice.ogg');
  form.append('model', stt.model || 'whisper-large-v3-turbo');
  if (stt.language) form.append('language', stt.language);
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Bearer ${stt.apiKey}` }, body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Groq STT failed: HTTP ${res.status}`);
  return String(data.text || '').trim();
}

async function sttElevenlabs(buffer, mimeType, stt) {
  const url = 'https://api.elevenlabs.io/v1/speech-to-text';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), 'voice.ogg');
  form.append('model_id', stt.model || 'scribe_v2');
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { 'xi-api-key': stt.apiKey }, body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ElevenLabs STT failed: HTTP ${res.status}`);
  return String(data.text || '').trim();
}

async function sttDeepgram(buffer, mimeType, stt) {
  const url = 'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true';
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { Authorization: `Token ${stt.apiKey}`, 'Content-Type': mimeType || 'audio/ogg' },
    body: buffer,
  }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Deepgram STT failed: HTTP ${res.status}`);
  const alt = (data.results && data.results.channels && data.results.channels[0] && data.results.channels[0].alternatives && data.results.channels[0].alternatives[0]) || {};
  return String(alt.transcript || '').trim();
}

async function transcribeVoiceBuffer(buffer, mimeType, vcfg, onColdStart) {
  const stt = (vcfg && vcfg.stt) ? vcfg.stt : resolveVoiceConfig().stt;
  if (!stt) throw new Error('STT provider not configured');
  switch (stt.provider) {
    case 'openai': return sttOpenai(buffer, mimeType, stt);
    case 'groq': return sttGroq(buffer, mimeType, stt);
    case 'elevenlabs': return sttElevenlabs(buffer, mimeType, stt);
    case 'deepgram': return sttDeepgram(buffer, mimeType, stt);
    case 'kaggle': return (await voiceStt(buffer, 'voice.ogg', { mime: mimeType, language: stt.language, onColdStart })).text;
    default: throw new Error(`Unknown STT provider: ${stt.provider}`);
  }
}

async function downloadVoiceFile(fileId) {
  const file = await tg('getFile', { file_id: fileId });
  if (!file || !file.file_path) throw new Error('getFile returned no path');
  // The download URL embeds the bot token — never log it.
  const url = `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`;
  const res = await fetchWithTimeout(url, { method: 'GET' }, 60000);
  if (!res.ok) throw new Error(`voice download failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function handleVoiceMessage(chatId, msg) {
  const vcfg = resolveVoiceConfig();
  if (!vcfg.enabled) {
    await safeSend(chatId, '🎙 Voice messages are disabled.');
    return;
  }
  const voice = msg.voice || (msg.audio && /^audio\//i.test(String(msg.audio.mime_type || '')) ? msg.audio : null);
  if (!voice) {
    await safeSend(chatId, '🎙 I could not read that voice message.');
    return;
  }
  if (Number(voice.file_size || 0) > MAX_VOICE_BYTES) {
    await safeSend(chatId, '❌ Voice file too large (over 20 MB).');
    return;
  }
  if (!vcfg.stt) {
    await safeSend(chatId, '🎙 Voice transcription is not configured. Add a STT provider (openai/groq/elevenlabs/deepgram) and API key to config or env.');
    return;
  }
  try { await tg('sendChatAction', { chat_id: chatId, action: 'record_voice' }); } catch {}
  let buffer;
  try { buffer = await downloadVoiceFile(voice.file_id); } catch (e) {
    logErr('voice download failed:', e.message);
    await safeSend(chatId, '❌ Failed to download voice message.');
    return;
  }
  let transcript;
  try { transcript = await transcribeVoiceBuffer(buffer, voice.mime_type || 'audio/ogg', vcfg, async () => {
    await safeSend(chatId, KAGGLE_COLD_START_MSG);
  }); } catch (e) {
    logErr('voice transcription failed:', e.message);
    await safeSend(chatId, '❌ Voice transcription failed. Please try again later.');
    return;
  }
  if (!transcript) {
    await safeSend(chatId, '🎙 I could not transcribe anything from that voice message.');
    return;
  }
  await enqueueMessage(chatId, transcript, { voiceOriginated: true });
}

// ---- TTS providers ----

function toSpeakable(text) {
  let s = String(text);
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`[^`\n]+`/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  s = s.replace(/\*\*|__/g, '');
  s = s.replace(/\*|_/g, '');
  s = s.replace(/#{1,6}\s+/g, '');
  s = s.replace(/>\s+/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

async function ttsOpenai(input, tts) {
  const url = (tts.apiUrl || 'https://api.openai.com/v1') + '/audio/speech';
  const body = { model: tts.model || 'gpt-4o-mini-tts', input, voice: tts.voice || 'alloy', response_format: 'mp3' };
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Bearer ${tts.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  if (!res.ok) throw new Error(`OpenAI TTS failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function ttsElevenlabs(input, tts) {
  const voiceId = tts.voice || '21m00Tcm4TlvDq8ikWAM';
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`;
  const body = { text: input };
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { 'xi-api-key': tts.apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  if (!res.ok) throw new Error(`ElevenLabs TTS failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function ttsDeepgram(input, tts) {
  const url = `https://api.deepgram.com/v1/speak?model=${tts.model || 'aura-asteria-en'}`;
  const body = { text: input };
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Token ${tts.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  if (!res.ok) throw new Error(`Deepgram TTS failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function ttsKaggle(input, tts, onColdStart) {
  const res = await voiceTts(input, {
    voice: tts.voice || '',
    speed: (tts.kokoro && tts.kokoro.speed) !== undefined ? tts.kokoro.speed : 1,
    lang: (tts.kokoro && tts.kokoro.lang) || 'en-us',
    format: 'ogg',
    onColdStart,
  });
  return { buffer: res.buffer, mime: res.mime, format: res.format };
}

// ---- Kokoro TTS (keyless, public HF Space) + WAV -> MP3 ----

let lameModule = null;
async function loadLame() {
  if (lameModule) return lameModule;
  const lamePath = path.join(HOME, '.config/opencode/skills/telegram-voice/scripts/lamejs.js');
  lameModule = await import(pathToFileURL(lamePath).href);
  return lameModule;
}

function parseWav(buffer) {
  const len = buffer.length;
  if (len < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Kokoro WAV parse: not a RIFF/WAVE file');
  }
  let channels = 0, sampleRate = 0, bitsPerSample = 0, dataOffset = -1, dataSize = 0;
  let off = 12;
  while (off + 8 <= len) {
    const id = buffer.toString('ascii', off, off + 4);
    const size = buffer.readUInt32LE(off + 4);
    const bodyStart = off + 8;
    if (id === 'fmt ' && bodyStart + size <= len) {
      const dv = new DataView(buffer.buffer, buffer.byteOffset + bodyStart, size);
      channels = dv.getUint16(2, true);
      sampleRate = dv.getUint32(4, true);
      bitsPerSample = dv.getUint16(14, true);
    } else if (id === 'data') {
      dataOffset = bodyStart;
      dataSize = size;
    }
    off = bodyStart + size + (size & 1); // chunk padding to even size
  }
  if (dataOffset < 0 || dataSize <= 0) throw new Error('Kokoro WAV parse: no data chunk');
  if (bitsPerSample !== 16) throw new Error(`Kokoro WAV parse: bitsPerSample ${bitsPerSample} not supported (need 16)`);
  return { channels, sampleRate, bitsPerSample, dataOffset, dataSize };
}

async function wavToMp3(wav) {
  const { channels, sampleRate, bitsPerSample, dataOffset, dataSize } = parseWav(wav);
  const Mp3Encoder = (await loadLame()).Mp3Encoder;
  // Use input sample rate if LAME supports it, else 44100 (no resample needed for Kokoro's 24000 Hz).
  let outRate = sampleRate;
  if (!MP3_SUPPORTED_RATES.includes(outRate)) outRate = 44100;
  const kbps = 64;
  const encoder = new Mp3Encoder(channels, outRate, kbps);
  const pcm = new Int16Array(dataSize / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = wav.readInt16LE(dataOffset + i * 2);
  const frameSize = 1152;
  const parts = [];
  if (channels === 1) {
    for (let i = 0; i < pcm.length; i += frameSize) {
      const enc = encoder.encodeBuffer(pcm.subarray(i, i + frameSize));
      if (enc && enc.length) parts.push(Buffer.from(enc));
    }
  } else {
    const half = pcm.length / 2;
    const left = new Int16Array(half);
    const right = new Int16Array(half);
    for (let i = 0; i < half; i++) { left[i] = pcm[2 * i]; right[i] = pcm[2 * i + 1]; }
    for (let i = 0; i < half; i += frameSize) {
      const enc = encoder.encodeBuffer(left.subarray(i, i + frameSize), right.subarray(i, i + frameSize));
      if (enc && enc.length) parts.push(Buffer.from(enc));
    }
  }
  const tail = encoder.flush();
  if (tail && tail.length) parts.push(Buffer.from(tail));
  const mp3 = Buffer.concat(parts);
  if (mp3.length === 0) throw new Error('Kokoro WAV->MP3: encoder produced empty output');
  return mp3;
}

async function readKokoroSse(url, timeoutMs) {
  const res = await fetchWithTimeout(url, { method: 'GET' }, timeoutMs);
  if (!res.ok) throw new Error(`Kokoro TTS SSE failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let curEvent = '';
  let curData = '';
  const release = () => { try { reader.releaseLock(); } catch {} };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith('event:')) curEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) curData = line.slice(5).trim();
        else if (line === '') {
          if (curEvent === 'complete') return extractKokoroAudioUrl(curData);
          if (curEvent === 'error') throw new Error(`Kokoro TTS error: ${curData}`);
          curEvent = ''; curData = '';
        }
      }
    }
  } finally {
    release();
  }
  throw new Error('Kokoro TTS: stream ended without complete event');
}

function extractKokoroAudioUrl(data) {
  let arr = data;
  try { arr = JSON.parse(String(data)); } catch { arr = data; }
  if (Array.isArray(arr)) {
    if (arr[0] && arr[0].url) return String(arr[0].url);
    if (arr[0] && typeof arr[0] === 'string') return String(arr[0]);
  }
  if (arr && typeof arr === 'object' && arr.url) return String(arr.url);
  if (typeof arr === 'string' && arr.startsWith('http')) return arr;
  throw new Error('Kokoro TTS: no audio url in complete event');
}

function resolveKokoroAudioUrl(base, url) {
  if (/^https?:\/\//i.test(url)) return url;
  const b = String(base).replace(/\/$/, '');
  const u = String(url);
  return b + (u.startsWith('/') ? u : '/' + u);
}

async function ttsKokoro(input, tts) {
  const k = (tts && tts.kokoro) || {};
  const base = String(tts.apiUrl || k.apiUrl || DEFAULT_KOKORO_API_URL).replace(/\/$/, '');
  const voice = String(tts.voice || k.voice || KOKORO_DEFAULT_VOICE).trim();
  const lang = String(k.lang || KOKORO_DEFAULT_LANG).trim();
  let speed = Number(k.speed || KOKORO_DEFAULT_SPEED);
  if (!Number.isFinite(speed) || speed < 0.5) speed = 0.5;
  if (speed > 2) speed = 2;

  const text = String(input).trim();
  if (!text) throw new Error('Kokoro TTS: empty text');
  if (text.length > KOKORO_CHAR_LIMIT) throw new Error(`Kokoro TTS: text exceeds ${KOKORO_CHAR_LIMIT} char limit`);

  // 1. submit -> event_id
  const postRes = await fetchWithTimeout(`${base}/gradio_api/call/generate_first`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [text, voice, speed, false, lang] }),
  }, 30000);
  if (!postRes.ok) throw new Error(`Kokoro TTS submit failed: HTTP ${postRes.status}`);
  const postData = await postRes.json().catch(() => ({}));
  const eventId = postData && postData.event_id;
  if (!eventId) throw new Error('Kokoro TTS: no event_id returned');

  // 2. SSE stream until complete -> audio url
  const audioUrl = resolveKokoroAudioUrl(base, await readKokoroSse(`${base}/gradio_api/call/generate_first/${eventId}`, 120000));

  // 3. download WAV
  const wavRes = await fetchWithTimeout(audioUrl, { method: 'GET' }, 60000);
  if (!wavRes.ok) throw new Error(`Kokoro TTS download failed: HTTP ${wavRes.status}`);
  const wav = Buffer.from(await wavRes.arrayBuffer());

  // 4. WAV -> MP3
  return wavToMp3(wav);
}

async function synthesizeSpeech(input, tts) {
  if (!tts) throw new Error('TTS provider not configured');
  switch (tts.provider) {
    case 'openai': return ttsOpenai(input, tts);
    case 'elevenlabs': return ttsElevenlabs(input, tts);
    case 'deepgram': return ttsDeepgram(input, tts);
    case 'kaggle': return (await ttsKaggle(input, tts)).buffer;
    case 'kokoro': return ttsKokoro(input, tts);
    default: throw new Error(`Unknown TTS provider: ${tts.provider}`);
  }
}

async function sendVoiceNote(chatId, audioBuffer, opts = {}) {
  const filename = opts.filename || 'reply.mp3';
  const mime = opts.mime || 'audio/mpeg';
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('voice', new Blob([audioBuffer], { type: mime }), filename);
  const res = await fetchWithTimeout(`${API_BASE}/sendVoice`, { method: 'POST', body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(`sendVoice failed: ${data.description || `HTTP ${res.status}`}`);
  return data.result;
}

async function handleVoiceReply(chatId, placeholderId, finalText) {
  const vcfg = resolveVoiceConfig();
  const cs = chatState(chatId);
  const chatOn = cs.voiceReplies !== undefined ? cs.voiceReplies : vcfg.replyWithVoice;
  const voiceOn = vcfg.enabled && chatOn && !!vcfg.tts;
  let speakable = toSpeakable(finalText);
  const truncated = speakable.length > vcfg.maxVoiceChars;
  if (truncated) speakable = speakable.slice(0, vcfg.maxVoiceChars);
  let voiceSent = false;
  if (voiceOn) {
    try {
      const audio = await synthesizeSpeech(speakable, vcfg.tts);
      const isKaggle = vcfg.tts && vcfg.tts.provider === 'kaggle';
      await sendVoiceNote(chatId, audio, isKaggle ? { filename: 'reply.ogg', mime: 'audio/ogg' } : undefined);
      voiceSent = true;
      if (placeholderId) {
        try { await tg('deleteMessage', { chat_id: chatId, message_id: placeholderId }); } catch {}
      }
    } catch (e) {
      logErr('voice reply failed:', e.message);
    }
  }
  if (!voiceSent || truncated || vcfg.replyTextAlso) {
    await deliverResponse(chatId, placeholderId, finalText);
  }
}

// ---------------------------------------------------------------------------
// OpenCode process handling
// ---------------------------------------------------------------------------

const runs = new Map(); // chatId string -> run object
const queues = new Map(); // chatId string -> string[]

function getQueue(chatId) {
  const key = String(chatId);
  let q = queues.get(key);
  if (!q) {
    q = [];
    queues.set(key, q);
  }
  return q;
}

function enqueueMessage(chatId, text, opts) {
  const key = String(chatId);
  const q = getQueue(key);
  q.push({ text, opts: opts || {} });
  if (runs.has(key)) {
    safeSend(key, `⏳ Still working — message queued (#${q.length}). Send /stop to cancel.`);
    return;
  }
  processQueue(key);
}

async function processQueue(chatId) {
  const key = String(chatId);
  const q = getQueue(key);
  while (q.length) {
    const item = q.shift();
    const text = typeof item === 'string' ? item : (item && item.text);
    const opts = typeof item === 'object' && item ? item.opts : {};
    try {
      await runPrompt(key, text, opts);
    } catch (e) {
      logErr('runPrompt failed:', e);
      await safeSend(key, `❌ Error: ${e.message}`);
    }
  }
}

function cleanAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function truncate(s, n) {
  const str = String(s);
  return str.length > n ? `${str.slice(0, n)}…` : str;
}

function handleEventLine(run, line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    run.raw = (run.raw + line + '\n').slice(-8000);
    return;
  }
  if (ev && typeof ev.sessionID === 'string' && ev.sessionID !== run.sessionId) {
    run.sessionId = ev.sessionID;
    const cs = chatState(run.chatId);
    cs.sessionId = ev.sessionID;
    saveState();
  }
  if (!ev || !ev.part) return;
  if (ev.type === 'text' && typeof ev.part.text === 'string') {
    const id = ev.part.id || `text-${run.parts.size}`;
    run.parts.set(id, ev.part.text);
  } else if (ev.type === 'tool_use') {
    run.currentTool = ev.part.tool || 'tool';
  }
}

function runOpencodeApi(args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(OPENCODE_BIN, args, {
        cwd: HOME,
        env: { ...process.env, PATH: `${USR_BIN}:${process.env.PATH || ''}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ code: -1, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function stopChat(chatId) {
  const key = String(chatId);
  const q = getQueue(key);
  q.length = 0;
  const run = runs.get(key);
  if (!run) return false;
  run.stopped = true;
  const sid = run.sessionId || chatState(key).sessionId;
  if (sid) {
    runOpencodeApi(['api', 'post', `/api/session/${sid}/interrupt`]).catch(() => {});
  }
  if (run.proc && run.proc.pid) {
    try { process.kill(-run.proc.pid, 'SIGTERM'); } catch {
      try { run.proc.kill('SIGTERM'); } catch {}
    }
    setTimeout(() => {
      if (run.proc && run.proc.exitCode === null) {
        try { process.kill(-run.proc.pid, 'SIGKILL'); } catch {}
      }
    }, 3000).unref?.();
  }
  return true;
}

async function runPrompt(chatId, text, opts = {}) {
  const key = String(chatId);
  const cs = chatState(key);
  const voiceOriginated = opts.voiceOriginated === true;

  let cwd = cs.cwd || DEFAULT_CWD;
  try {
    if (!fs.statSync(cwd).isDirectory()) cwd = HOME;
  } catch {
    cwd = HOME;
  }

  const run = {
    chatId: key,
    proc: null,
    stopped: false,
    spawnError: null,
    placeholderId: null,
    sessionId: cs.sessionId || null,
    parts: new Map(),
    raw: '',
    stderr: '',
    currentTool: null,
    startedAt: Date.now(),
    ticker: null,
    tickPromise: Promise.resolve(),
    finished: false,
    exitCode: null,
    voiceOriginated,
  };
  runs.set(key, run);

  try {
    try {
      const ph = await sendMessageWithRetry(key, '⏳ Working…');
      run.placeholderId = ph.message_id;
    } catch (e) {
      logErr('placeholder send failed:', e.message);
    }

    const tick = async () => {
      if (run.finished) return;
      try { await tg('sendChatAction', { chat_id: key, action: 'typing' }); } catch {}
      if (run.placeholderId) {
        const elapsed = Math.round((Date.now() - run.startedAt) / 1000);
        const label = run.currentTool ? ` · ${run.currentTool}` : '';
        try {
          await tg('editMessageText', {
            chat_id: key,
            message_id: run.placeholderId,
            text: `⏳ Working… ${elapsed}s${label}`,
            disable_web_page_preview: true,
          });
        } catch {}
      }
    };
    run.tickPromise = tick();
    run.ticker = setInterval(() => {
      if (run.finished) return;
      run.tickPromise = run.tickPromise.then(() => (run.finished ? null : tick())).catch(() => {});
    }, 4500);

    const args = ['run', '--format', 'json'];
    if (config.autoApprove !== false) args.push('--auto');
    if (cs.sessionId) {
      args.push('--session', cs.sessionId);
    } else {
      args.push('--title', 'Telegram');
    }
    const model = cs.model || config.model;
    if (model) args.push('--model', model);
    const agent = cs.agent || config.agent;
    if (agent) args.push('--agent', agent);
    args.push('--', text);

    let child;
    try {
      child = spawn(OPENCODE_BIN, args, {
        cwd,
        env: { ...process.env, PATH: `${USR_BIN}:${process.env.PATH || ''}` },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      run.spawnError = e;
      child = null;
    }

    if (child) {
      run.proc = child;
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) handleEventLine(run, line);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => {
        run.stderr = (run.stderr + d).slice(-8000);
      });

      const exitInfo = await new Promise((resolve) => {
        let done = false;
        const finish = (info) => {
          if (done) return;
          done = true;
          resolve(info);
        };
        child.on('error', (err) => {
          run.spawnError = err;
          finish({ code: -1 });
        });
        child.on('close', (code) => finish({ code: code ?? -1 }));
      });
      run.exitCode = exitInfo.code;
      if (buf.trim()) handleEventLine(run, buf.trim());
    }

    run.finished = true;
    if (run.ticker) clearInterval(run.ticker);
    try { await run.tickPromise; } catch {}

    const finalText = Array.from(run.parts.values()).join('\n\n').trim();

    if (run.stopped) {
      await editStatus(key, run.placeholderId, '⏹ Stopped.');
      return;
    }

    if (finalText) {
      if (run.voiceOriginated) {
        await handleVoiceReply(key, run.placeholderId, finalText);
      } else {
        await deliverResponse(key, run.placeholderId, finalText);
      }
      return;
    }

    if (run.spawnError) {
      await editStatus(key, run.placeholderId, `❌ Failed to start OpenCode: ${run.spawnError.message}`);
      return;
    }

    if (run.exitCode !== 0) {
      const errText = cleanAnsi((run.stderr || run.raw || '').trim());
      await editStatus(
        key,
        run.placeholderId,
        `❌ ${truncate(redact(errText || `OpenCode exited with code ${run.exitCode}`), 3000)}`
      );
      return;
    }

    await editStatus(key, run.placeholderId, '✅ Done (no text output).');
  } finally {
    run.finished = true;
    if (run.ticker) clearInterval(run.ticker);
    runs.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Commands and updates
// ---------------------------------------------------------------------------

let modelListCache = null; // { at: number, models: string[] }
function listAvailableModels({ maxAgeMs = 300000 } = {}) {
  if (modelListCache && Date.now() - modelListCache.at < maxAgeMs) {
    return Promise.resolve(modelListCache.models);
  }
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (models) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (models) modelListCache = { at: Date.now(), models };
      resolve(models);
    };
    let child;
    try {
      child = spawn(OPENCODE_BIN, ['models'], {
        env: { ...process.env, PATH: `${USR_BIN}:${process.env.PATH || ''}` },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(null);
    }, 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const models = out.split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^[^\s/]+\/\S+$/.test(l));
      finish(models.length ? models : null);
    });
  });
}

function resolveModelArg(arg, models) {
  const raw = String(arg || '').trim();
  if (!raw) return { ok: false, error: 'Model reference is empty. Use /model provider/model (or /model reset).' };
  const list = Array.isArray(models) ? models.filter(Boolean) : [];
  const lower = raw.toLowerCase();
  if (list.length) {
    const exact = list.find((m) => m.toLowerCase() === lower);
    if (exact) return { ok: true, model: exact };
    if (!raw.includes('/')) {
      const byId = list.filter((m) => m.slice(m.indexOf('/') + 1).toLowerCase() === lower);
      if (byId.length === 1) return { ok: true, model: byId[0] };
      if (byId.length > 1) return { ok: false, error: `Ambiguous model "${raw}". Matches: ${byId.join(', ')}` };
      const partial = list.filter((m) => m.toLowerCase().includes(lower));
      if (partial.length === 1) return { ok: true, model: partial[0] };
      if (partial.length > 1) return { ok: false, error: `Ambiguous model "${raw}". Matches: ${partial.slice(0, 8).join(', ')}` };
    }
    return { ok: false, error: `Unknown model "${raw}". Use /model provider/model (or /model reset).` };
  }
  if (/^[^\s/]+\/\S+$/.test(raw)) return { ok: true, model: raw };
  return { ok: false, error: `Invalid model reference "${raw}". Use /model provider/model (or /model reset).` };
}

async function handleCommand(chatId, command, arg) {
  const key = String(chatId);
  const cs = chatState(key);

  switch (command) {
    case 'start':
    case 'help':
      await safeSend(key, HELP_TEXT);
      return true;

    case 'new':
      if (runs.has(key)) {
        await safeSend(key, '⏳ A request is still running. Send /stop first, then /new.');
        return true;
      }
      cs.sessionId = null;
      saveState();
      await safeSend(key, '🆕 New session will start with your next message.');
      return true;

    case 'session':
      await safeSend(key, cs.sessionId ? `🆔 Session: ${cs.sessionId}` : '🆔 No session yet — send a message to start one.');
      return true;

    case 'status': {
      const busy = runs.has(key);
      const queued = getQueue(key).length;
      const model = cs.model || config.model || '(default)';
      const agent = cs.agent || config.agent || '(default)';
      const lines = [
        `📁 Directory: ${cs.cwd}`,
        `🤖 Model: ${model}`,
        `🧠 Agent: ${agent}`,
        `🆔 Session: ${cs.sessionId || '(none)'}`,
        `⚙️ Status: ${busy ? 'working' : 'idle'}${queued ? `, ${queued} queued` : ''}`,
      ];
      await safeSend(key, lines.join('\n'));
      return true;
    }

    case 'stop':
    case 'cancel': {
      const had = await stopChat(key);
      await safeSend(key, had ? '⏹ Stopping current request.' : 'Nothing is running.');
      return true;
    }

    case 'cd': {
      if (!arg) {
        await safeSend(key, `📁 Current directory: ${cs.cwd}`);
        return true;
      }
      if (runs.has(key)) {
        await safeSend(key, '⏳ A request is still running. Send /stop first, then /cd.');
        return true;
      }
      const expanded = arg.replace(/^~(?=$|\/)/, HOME);
      const target = path.resolve(cs.cwd || HOME, expanded);
      let st = null;
      try { st = fs.statSync(target); } catch {}
      if (!st || !st.isDirectory()) {
        await safeSend(key, `❌ Not a directory: ${target}`);
        return true;
      }
      cs.cwd = target;
      cs.sessionId = null;
      saveState();
      await safeSend(key, `📁 Directory set to:\n${target}\n🆕 A new session will start on your next message.`);
      return true;
    }

    case 'model': {
      if (!arg) {
        const current = cs.model || config.model || '(default)';
        await safeSend(key, `🤖 Model: ${current}\nUsage: /model provider/model\nReset: /model reset`);
        return true;
      }
      if (arg === 'reset' || arg === 'default') {
        cs.model = null;
        saveState();
        await safeSend(key, '🤖 Model reset to default.');
        return true;
      }
      const models = await listAvailableModels();
      const resolved = resolveModelArg(arg, models);
      if (!resolved.ok) {
        await safeSend(key, `❌ ${resolved.error}`);
        return true;
      }
      cs.model = resolved.model;
      saveState();
      const note = resolved.model !== arg ? ` (from "${arg}")` : '';
      await safeSend(key, `🤖 Model set to: ${resolved.model}${note}`);
      return true;
    }

    case 'voice': {
      const vcfg = resolveVoiceConfig();
      const sub = (arg || '').toLowerCase();
      const cs = chatState(key);
      if (sub === 'on') {
        cs.voiceReplies = true;
        saveState();
        await safeSend(key, '🎙 Voice replies enabled.');
        return true;
      }
      if (sub === 'off') {
        cs.voiceReplies = false;
        saveState();
        await safeSend(key, '🎙 Voice replies disabled.');
        return true;
      }
      const stt = vcfg.stt;
      const tts = vcfg.tts;
      const chatOn = cs.voiceReplies !== undefined ? cs.voiceReplies : vcfg.replyWithVoice;
      const voiceOn = vcfg.enabled && chatOn && !!tts;
      const lines = [
        `🎙 Voice replies: ${voiceOn ? 'on' : 'off'}`,
        `STT: ${stt ? stt.provider + ' (configured)' : 'not configured'}`,
        `TTS: ${tts ? tts.provider + ' (configured)' : 'not configured'}`,
        `Max voice chars: ${vcfg.maxVoiceChars}`,
        `Send text too: ${vcfg.replyTextAlso ? 'yes' : 'no'}`,
      ];
      await safeSend(key, lines.join('\n'));
      return true;
    }

    default:
      return false;
  }
}

async function handleUpdate(update) {
  const msg = update && update.message;
  if (!msg) return;
  const chatId = msg.chat && msg.chat.id;
  if (chatId === undefined || chatId === null) return;
  if (!ALLOWED.has(String(chatId))) {
    log(`ignored message from unauthorized chat ${chatId}`);
    return;
  }
  if (msg.from && msg.from.is_bot) return;

  const text = (msg.text || '').trim();
  if (!text) {
    if (msg.voice || (msg.audio && /^audio\//i.test(String(msg.audio.mime_type || '')))) {
      await handleVoiceMessage(chatId, msg);
      return;
    }
    if (msg.document || msg.photo || msg.video || msg.sticker) {
      await safeSend(chatId, 'Only text messages are supported right now.');
    }
    return;
  }

  if (text.startsWith('/')) {
    const m = text.match(/^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
    if (m) {
      const command = m[1].toLowerCase();
      const arg = (m[2] || '').trim();
      if (await handleCommand(chatId, command, arg)) return;
      await safeSend(chatId, `Unknown command /${command}. Send /help for available commands.`);
      return;
    }
  }

  enqueueMessage(chatId, text);
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function pollLoop() {
  let backoff = 1000;
  while (true) {
    try {
      const updates = await tg(
        'getUpdates',
        { offset: state.offset || undefined, timeout: 30, allowed_updates: ['message'] },
        { timeoutMs: 45000 }
      );
      backoff = 1000;
      if (Array.isArray(updates) && updates.length) {
        for (const update of updates) {
          if (update.update_id >= (state.offset || 0)) state.offset = update.update_id + 1;
          handleUpdate(update).catch((e) => logErr('handleUpdate:', e));
        }
        saveState();
      }
    } catch (e) {
      if (e.abort) continue;
      logErr('poll error:', e.message);
      if (e.code === 409) {
        logErr('409 conflict: another process or webhook is polling this bot token. Waiting...');
      }
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30000);
    }
  }
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, shutting down`);
  for (const run of runs.values()) {
    try {
      if (run.ticker) clearInterval(run.ticker);
      if (run.proc && run.proc.pid) process.kill(-run.proc.pid, 'SIGTERM');
    } catch {}
  }
  saveState();
  try {
    const pid = fs.readFileSync(PID_PATH, 'utf8').trim();
    if (pid === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch {}
  process.exit(0);
}

async function main() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  loadState();
  try { fs.writeFileSync(PID_PATH, String(process.pid), { mode: 0o600 }); } catch {}
  log(`starting opencode-telegram-bot (pid ${process.pid})`);

  let me;
  try {
    me = await tg('getMe');
    log(`bot connected: @${me.username}`);
  } catch (e) {
    logErr('getMe failed, exiting:', e.message);
    try {
      const pid = fs.readFileSync(PID_PATH, 'utf8').trim();
      if (pid === String(process.pid)) fs.unlinkSync(PID_PATH);
    } catch {}
    process.exit(1);
  }

  try { await tg('deleteWebhook', { drop_pending_updates: false }); } catch (e) { log('deleteWebhook:', e.message); }

  try {
    await tg('setMyCommands', {
      commands: [
        { command: 'help', description: 'Show help' },
        { command: 'new', description: 'Start a new session' },
        { command: 'stop', description: 'Stop the current request' },
        { command: 'status', description: 'Show current status' },
        { command: 'session', description: 'Show session ID' },
        { command: 'model', description: 'Show or set model' },
        { command: 'cd', description: 'Show or change working directory' },
        { command: 'voice', description: 'Voice replies status / toggle' },
      ],
    });
  } catch (e) {
    log('setMyCommands:', e.message);
  }

  for (const id of ALLOWED) {
    try {
      await tg('sendMessage', { chat_id: id, text: '✅ OpenCode Telegram bot is online.' });
    } catch (e) {
      log(`online notice to ${id} failed: ${e.message}`);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => logErr('unhandledRejection:', e));
  process.on('uncaughtException', (e) => logErr('uncaughtException:', e));

  await pollLoop();
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();

export {
  runPrompt,
  handleUpdate,
  handleCommand,
  chatState,
  state,
  saveState,
  loadState,
  stopChat,
  runs,
  queues,
  enqueueMessage,
  config,
  ALLOWED,
  resolveVoiceConfig,
  listAvailableModels,
  resolveModelArg,
  transcribeVoiceBuffer,
  synthesizeSpeech,
  sendVoiceNote,
  handleVoiceMessage,
  handleVoiceReply,
  downloadVoiceFile,
  toSpeakable,
};
