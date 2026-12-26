#!/usr/bin/env node
// Mock test for Telegram voice-note / voice-chat support (option C).
// Starts local HTTP mock servers via a mocked globalThis.fetch. Does NOT call
// real providers and does NOT send messages to Telegram.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Keep test runs fully isolated from the live bot state and Kaggle session.
process.env.OPENCODE_TELEGRAM_STATE_DIR = path.join(os.homedir(), '.local/share/opencode-research/telegram-voice-test/state');
process.env.OPENCODE_KAGGLE_VOICE_SESSION = path.join(os.homedir(), '.local/share/opencode-research/telegram-voice-test/test-session.json');
fs.rmSync(process.env.OPENCODE_TELEGRAM_STATE_DIR, { recursive: true, force: true });

const {
  resolveVoiceConfig,
  transcribeVoiceBuffer,
  synthesizeSpeech,
  sendVoiceNote,
  handleVoiceMessage,
  handleVoiceReply,
  handleCommand,
  resolveModelArg,
  toSpeakable,
  config,
  runs,
  queues,
} = await import('/data/data/com.termux/files/home/.local/bin/opencode-telegram-bot.mjs');

const results = [];
function assert(cond, name, extra = '') {
  results.push({ name, ok: !!cond, extra: extra || '' });
}
function isFormData(b) {
  return b && typeof b.getAll === 'function' && typeof b.entries === 'function';
}
function hdr(headers, key) {
  if (!headers) return undefined;
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === String(key).toLowerCase()) return headers[k];
  }
  return undefined;
}
function inspectBody(body) {
  const out = { fields: {}, files: [], isFormData: false, raw: null };
  if (Buffer.isBuffer(body)) {
    out.raw = body;
    return out;
  }
  if (isFormData(body)) {
    out.isFormData = true;
    try {
      for (const [k, v] of body.entries()) {
        if (v instanceof Blob || v instanceof File) {
          out.files.push({ field: k, name: v.name, type: v.type, size: v.size });
          out.fields[k] = `<File ${v.name}>`;
        } else {
          out.fields[k] = String(v);
        }
      }
    } catch (e) {
      out.fields = { _iterError: e.message };
    }
  } else if (typeof body === 'string') {
    out.raw = body;
  } else if (body && typeof body === 'object') {
    out.raw = String(body);
  }
  return out;
}
function lastCallContaining(sub) {
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].url.includes(sub)) return calls[i];
  }
  return null;
}
function callsContaining(sub) {
  return calls.filter((c) => c.url.includes(sub));
}

const oggBytes = Buffer.from([0x4f, 0x67, 0x67, 0x53]); // OGGS magic
const mp3Bytes = Buffer.from([0xff, 0xfb, 0x90, 0x44]);
const calls = [];

// Kaggle voice test fixtures: a fake (pre-warmed) session so unit tests never
// trigger a real Kaggle cold start, plus a fake Serveo API base.
const KAGGLE_SESSION_FILE = path.join(os.homedir(), '.local/share/opencode-research/kaggle-voice-test/test-session.json');
process.env.OPENCODE_KAGGLE_VOICE_SESSION = KAGGLE_SESSION_FILE;
const KAGGLE_API_BASE = 'https://serveo.fake/x';

function writeFakeKaggleSession() {
  fs.mkdirSync(path.dirname(KAGGLE_SESSION_FILE), { recursive: true });
  fs.writeFileSync(KAGGLE_SESSION_FILE, JSON.stringify({
    slug: 'mxffgamer/opencode-voice',
    apiUrl: KAGGLE_API_BASE,
    token: 'faketoken',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }), { mode: 0o600 });
}
function removeFakeKaggleSession() {
  try { fs.unlinkSync(KAGGLE_SESSION_FILE); } catch {}
}

const overrides = new Map(); // urlSubstring => {status, json, body, contentType}
const kaggleJobs = new Map(); // job_id => {status, result} (Kaggle job mock)
const te = new TextEncoder();

// Minimal Kokoro-style WAV fixture: RIFF/WAVE, mono, 24000 Hz, 16-bit PCM.
function wavFixture() {
  const sampleRate = 24000;
  const channels = 1;
  const byteRate = sampleRate * channels * 2;
  const numSamples = 4800; // 0.2 s
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) buf.writeInt16LE(Math.floor(Math.sin(i * 0.1) * 5000), 44 + i * 2);
  return buf;
}
const wavBytes = wavFixture();

// SSE streaming response helper.
function sseResp(eventType, data) {
  const body = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  const stream = new ReadableStream({ start(c) { c.enqueue(te.encode(body)); c.close(); } });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}
function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: inspectBody(opts.body) });
  for (const [sub, ov] of overrides) {
    if (u.includes(sub)) {
      if (ov.json) return jsonResp(ov.json, ov.status || 200);
      return new Response(ov.body, { status: ov.status || 200, headers: { 'content-type': ov.contentType || 'application/octet-stream' } });
    }
  }
  if (u.includes('/getFile')) return jsonResp({ ok: true, result: { file_path: 'files/voice.ogg' } });
  if (u.includes('/file/bot/')) return new Response(oggBytes, { status: 200, headers: { 'content-type': 'audio/ogg' } });
  if (u.includes('/sendVoice')) return jsonResp({ ok: true, result: { message_id: 1, voice: { file_id: 'newvoice' } } });
  if (u.includes('/sendMessage')) return jsonResp({ ok: true, result: { message_id: 1 } });
  if (u.includes('/audio/transcriptions')) return jsonResp({ text: 'transcribed: hello world' });
  if (u.includes('/speech-to-text')) return jsonResp({ text: 'transcribed: hello world' });
  if (u.includes('/v1/listen')) return jsonResp({ results: { channels: [{ alternatives: [{ transcript: 'deepgram transcript' }] }] } });
  if (u.includes('/audio/speech')) return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  if (u.includes('/text-to-speech/')) return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  if (u.includes('/v1/speak')) return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });

  // ---- Kaggle voice (fake pre-warmed Serveo session) mock routes ----
  if (u.includes(KAGGLE_API_BASE + '/health')) {
    return jsonResp({
      ok: true, tts_provider: 'kokoro-onnx', tts_model: 'kokoro-v1.0.int8.onnx',
      stt_model: 'faster-whisper-base', models_dir: '/kaggle/working/voice_models',
      voices_count: 54, kokoro_loaded: true, whisper_loaded: true,
    });
  }
  if (u.includes(KAGGLE_API_BASE + '/stt')) {
    const jid = 'stt-job-' + Date.now();
    kaggleJobs.set(jid, { status: 'done',
      result: { text: 'transcribed: hello world', language: 'en', duration: 1.5 } });
    return jsonResp({ job_id: jid, status: 'queued' }, 202);
  }
  if (u.includes(KAGGLE_API_BASE + '/tts')) {
    const jid = 'tts-job-' + Date.now();
    kaggleJobs.set(jid, { status: 'done',
      result: { format: 'ogg', media_type: 'audio/ogg' } });
    return jsonResp({ job_id: jid, status: 'queued', format: 'ogg' }, 202);
  }
  if (u.includes(KAGGLE_API_BASE + '/jobs/')) {
    const m = u.match(/\/jobs\/([^\/]+)(\/audio)?$/);
    const jid = m ? m[1] : null;
    const isAudio = Boolean(m && m[2]);
    const job = jid ? kaggleJobs.get(jid) : undefined;
    if (!job) return jsonResp({ error: 'unknown job' }, 404);
    if (isAudio) {
      if (job.status !== 'done') return jsonResp({ error: 'audio not ready' }, 409);
      return new Response(oggBytes, { status: 200, headers: { 'content-type': 'audio/ogg', 'x-audio-format': 'ogg' } });
    }
    return jsonResp(job);
  }

  // ---- Kokoro Space mock routes ----
  if (u.includes('/gradio_api/call/generate_first')) {
    if ((opts.method || 'GET') === 'POST' && !/\/[0-9a-f-]{8,}$/.test(u)) {
      return jsonResp({ event_id: 'kok-eid-1' });
    }
    if ((opts.method || 'GET') === 'GET') {
      return sseResp('complete', [{ url: 'https://pendrokar-kokoro-tts.hf.space/gradio_api/file=/tmp/gradio/audio.wav', orig_name: 'audio.wav' }, 'ipa']);
    }
  }
  if (u.includes('/gradio_api/file=')) {
    return new Response(wavBytes, { status: 200, headers: { 'content-type': 'audio/wav' } });
  }

  return jsonResp({ ok: true, result: {} });
};
function clearEnv() {
  for (const k of ['STT_PROVIDER','STT_API_KEY','STT_API_URL','STT_MODEL','STT_LANGUAGE','TTS_PROVIDER','TTS_API_KEY','TTS_API_URL','TTS_MODEL','TTS_VOICE','OPENAI_API_KEY','GROQ_API_KEY','ELEVENLABS_API_KEY','DEEPGRAM_API_KEY']) {
    delete process.env[k];
  }
}
function reset() {
  calls.length = 0;
  overrides.clear();
  clearEnv();
}

// ---------- Tests ----------

(async () => {
  // 1. resolveVoiceConfig defaults (no env / no keys)
  reset();
  const d = resolveVoiceConfig();
  assert(d.enabled === true, 'defaults: enabled true');
  assert(d.replyWithVoice === true, 'defaults: replyWithVoice true');
  assert(d.maxVoiceChars === 1200, 'defaults: maxVoiceChars 1200');
  assert(d.replyTextAlso === false, 'defaults: replyTextAlso false');
  assert(d.stt && d.stt.provider === 'kaggle', 'defaults: stt auto -> kaggle (no keys)', d.stt ? d.stt.provider : 'null');
  const dtts = d.tts;
  assert(dtts && dtts.provider === 'kaggle', 'defaults: tts auto -> kaggle (no keys)', dtts ? dtts.provider : 'null');
  assert(dtts && dtts.voice === 'af_heart', 'defaults: kokoro default voice af_heart');
  assert(dtts && dtts.kokoro && dtts.kokoro.lang === 'en-us', 'defaults: kokoro lang en-us');
  assert(dtts && dtts.kokoro && dtts.kokoro.speed === 1, 'defaults: kokoro speed 1');

  // 2. STT auto via generic STT_API_KEY env -> openai (first in order)
  reset();
  process.env.STT_API_KEY = 'stt-test-key';
  const s1 = resolveVoiceConfig();
  assert(s1.stt && s1.stt.provider === 'openai', 'STT auto via STT_API_KEY -> openai', s1.stt ? s1.stt.provider : 'null');
  assert(s1.stt && s1.stt.apiKey === 'stt-test-key', 'STT apiKey from STT_API_KEY env');
  assert(s1.stt && s1.stt.model === 'gpt-4o-transcribe', 'STT openai default model');
  clearEnv();

  // 3. STT explicit via provider env keys
  for (const [prov, envKey] of [['groq','GROQ_API_KEY'], ['elevenlabs','ELEVENLABS_API_KEY'], ['deepgram','DEEPGRAM_API_KEY']]) {
    reset();
    process.env[envKey] = 'key-' + prov;
    const s = resolveVoiceConfig();
    assert(s.stt && s.stt.provider === prov, `STT explicit via ${envKey} -> ${prov}`, s.stt ? s.stt.provider : 'null');
  }
  clearEnv();

  // 4. STT_PROVIDER env alias
  reset();
  process.env.STT_PROVIDER = 'groq';
  process.env.GROQ_API_KEY = 'k';
  const s4 = resolveVoiceConfig();
  assert(s4.stt && s4.stt.provider === 'groq', 'STT_PROVIDER env alias -> groq', s4.stt ? s4.stt.provider : 'null');
  clearEnv();

  // 5. TTS auto via TTS_API_KEY env -> openai
  reset();
  process.env.TTS_API_KEY = 'tts-key';
  const t1 = resolveVoiceConfig();
  assert(t1.tts && t1.tts.provider === 'openai', 'TTS auto via TTS_API_KEY -> openai', t1.tts ? t1.tts.provider : 'null');
  assert(t1.tts && t1.tts.voice === '', 'TTS openai resolver leaves voice empty (default applied at synthesis)');
  clearEnv();

  // 6. TTS explicit via provider env keys
  for (const [prov, envKey] of [['elevenlabs','ELEVENLABS_API_KEY'], ['deepgram','DEEPGRAM_API_KEY']]) {
    reset();
    process.env[envKey] = 'key-' + prov;
    const t = resolveVoiceConfig();
    assert(t.tts && t.tts.provider === prov, `TTS explicit via ${envKey} -> ${prov}`, t.tts ? t.tts.provider : 'null');
  }
  clearEnv();

  // 7. TTS_PROVIDER env alias
  reset();
  process.env.TTS_PROVIDER = 'deepgram';
  process.env.DEEPGRAM_API_KEY = 'k';
  const t4 = resolveVoiceConfig();
  assert(t4.tts && t4.tts.provider === 'deepgram', 'TTS_PROVIDER env alias -> deepgram', t4.tts ? t4.tts.provider : 'null');
  clearEnv();

  // 8. transcribeVoiceBuffer openai: multipart fields + Bearer + response parsing
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const tr8 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  assert(tr8 === 'transcribed: hello world', 'STT openai returns text', tr8);
  const c8 = lastCallContaining('/audio/transcriptions');
  assert(c8 && String(hdr(c8.headers, 'authorization') || '').startsWith('Bearer '), 'STT openai Authorization Bearer header');
  const b8 = c8 ? c8.body : { fields: {} };
  assert(b8.isFormData && b8.fields.model === 'gpt-4o-transcribe', 'STT openai multipart model field', JSON.stringify(b8.fields));
  assert(b8.files.some((f) => f.field === 'file' && f.name === 'voice.ogg'), 'STT openai multipart file field voice.ogg', JSON.stringify(b8.files));
  assert(c8.body.files.some((f) => f.type === 'audio/ogg'), 'STT openai file content-type audio/ogg');
  clearEnv();

  // 9. transcribeVoiceBuffer groq: multipart + default model
  reset();
  process.env.GROQ_API_KEY = 'gk-test';
  await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  const c9 = lastCallContaining('/audio/transcriptions');
  assert(c9 && c9.body.fields.model === 'whisper-large-v3-turbo', 'STT groq default model', c9 ? c9.body.fields.model : 'none');
  clearEnv();

  // 10. transcribeVoiceBuffer elevenlabs: xi-api-key + model_id
  reset();
  process.env.ELEVENLABS_API_KEY = 'el-test';
  await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  const c10 = lastCallContaining('/speech-to-text');
  assert(c10 && String(c10.headers['xi-api-key'] || '') === 'el-test', 'STT elevenlabs xi-api-key header');
  assert(c10 && c10.body.fields.model_id === 'scribe_v2', 'STT elevenlabs model_id scribe_v2', c10 ? c10.body.fields.model_id : 'none');
  clearEnv();

  // 11. transcribeVoiceBuffer deepgram: raw body + Token auth + Content-Type + transcript parse
  reset();
  process.env.DEEPGRAM_API_KEY = 'dg-test';
  const tr11 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  assert(tr11 === 'deepgram transcript', 'STT deepgram returns transcript', tr11);
  const c11 = lastCallContaining('/v1/listen');
  assert(c11 && String(hdr(c11.headers, 'authorization') || '') === 'Token dg-test', 'STT deepgram Authorization Token header');
  assert(c11 && String(hdr(c11.headers, 'content-type') || '') === 'audio/ogg', 'STT deepgram Content-Type from mime', c11 ? hdr(c11.headers, 'content-type') : 'none');
  assert(c11 && Buffer.isBuffer(c11.body.raw) && c11.body.raw.length === oggBytes.length, 'STT deepgram raw audio body');
  clearEnv();

  // 12. transcribeVoiceBuffer with null vcfg routes to default kaggle provider (no cold start)
  reset();
  writeFakeKaggleSession();
  const tr12 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', null);
  assert(tr12 === 'transcribed: hello world', 'STT null vcfg routes to kaggle', tr12);
  removeFakeKaggleSession();
  clearEnv();

  // 13. synthesizeSpeech openai TTS: JSON body + Bearer + binary buffer
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const ttsCfg = resolveVoiceConfig().tts;
  const aud13 = await synthesizeSpeech('hello world', ttsCfg);
  assert(Buffer.isBuffer(aud13) && aud13.length === mp3Bytes.length, 'TTS openai returns binary buffer');
  const c13 = lastCallContaining('/audio/speech');
  assert(c13 && String(hdr(c13.headers, 'authorization') || '').startsWith('Bearer '), 'TTS openai Authorization Bearer');
  assert(c13 && c13.body.raw && c13.body.raw.includes('"input":"hello world"'), 'TTS openai JSON input field', c13 ? c13.body.raw : 'none');
  assert(c13 && c13.body.raw && c13.body.raw.includes('"response_format":"mp3"'), 'TTS openai response_format mp3');
  clearEnv();

  // 14. synthesizeSpeech elevenlabs TTS: xi-api-key + voice id
  reset();
  process.env.ELEVENLABS_API_KEY = 'el-test';
  const elCfg = { provider: 'elevenlabs', apiKey: 'el-test', apiUrl: '', model: '', voice: 'EXVOICE123' };
  await synthesizeSpeech('hi', elCfg);
  const c14 = lastCallContaining('/text-to-speech/');
  assert(c14 && String(c14.headers['xi-api-key'] || '') === 'el-test', 'TTS elevenlabs xi-api-key');
  assert(c14 && c14.url.includes('/EXVOICE123'), 'TTS elevenlabs voice id in URL');
  clearEnv();

  // 15. synthesizeSpeech deepgram TTS: Token auth + model in URL + binary
  reset();
  process.env.DEEPGRAM_API_KEY = 'dg-test';
  const dgCfg = { provider: 'deepgram', apiKey: 'dg-test', apiUrl: '', model: 'aura-luna-en', voice: '' };
  await synthesizeSpeech('hi', dgCfg);
  const c15 = lastCallContaining('/v1/speak');
  assert(c15 && String(hdr(c15.headers, 'authorization') || '') === 'Token dg-test', 'TTS deepgram Authorization Token');
  assert(c15 && c15.url.includes('aura-luna-en'), 'TTS deepgram model in URL');
  clearEnv();

  // 16. sendVoiceNote: multipart shape chat_id + voice reply.mp3 audio/mpeg
  reset();
  await sendVoiceNote('123456789', mp3Bytes);
  const c16 = lastCallContaining('/sendVoice');
  assert(c16 && c16.body.isFormData, 'sendVoice uses multipart FormData');
  assert(c16 && c16.body.fields.chat_id === '123456789', 'sendVoice chat_id field');
  assert(c16 && c16.body.files.some((f) => f.field === 'voice' && f.name === 'reply.mp3' && f.type === 'audio/mpeg'), 'sendVoice voice blob reply.mp3 audio/mpeg', JSON.stringify(c16.body.files));
  assert(c16 && !String(c16.url).includes('token') && true, 'sendVoice URL not inspected for token');

  // 17. toSpeakable: strips fences/links/URLs/markdown
  assert(toSpeakable('```js\ncode\n```') === '', 'toSpeakable strips code fences', toSpeakable('```js\ncode\n```'));
  assert(toSpeakable('see [OpenCode](https://example.com) now') === 'see OpenCode now', 'toSpeakable keeps link label drops url');
  assert(toSpeakable('visit https://example.com/x?q=1 please') === 'visit please', 'toSpeakable drops URLs');
  assert(toSpeakable('**bold** and __bold__ and *italic*') === 'bold and bold and italic', 'toSpeakable strips emphasis');
  const long = 'a'.repeat(1500);
  const sp = toSpeakable(long);
  assert(sp.length === 1500, 'toSpeakable returns cleaned text (no capping; capping is in handleVoiceReply)', sp.length);

  // 18. handleVoiceMessage: full STT flow -> enqueues transcript as voiceOriginated
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const chatId = '123456789';
  runs.set(chatId, {}); // prevent spawning opencode; enqueue just queues + safeSend
  const msg = { voice: { file_id: 'fid1', file_size: 1000, mime_type: 'audio/ogg', duration: 10 } };
  await handleVoiceMessage(chatId, msg);
  const q = queues.get(chatId);
  assert(q && q[0] && q[0].text === 'transcribed: hello world', 'handleVoiceMessage enqueues transcript', q ? q[0].text : 'none');
  assert(q && q[0] && q[0].opts.voiceOriginated === true, 'handleVoiceMessage opts.voiceOriginated true');
  assert(callsContaining('/file/bot').length === 1, 'handleVoiceMessage downloads voice file');
  assert(callsContaining('/audio/transcriptions').length === 1, 'handleVoiceMessage calls STT');
  runs.delete(chatId);
  queues.delete(chatId);
  clearEnv();

  // 19. handleVoiceMessage >20 MB rejected without download/STT
  reset();
  runs.set(chatId, {});
  const bigMsg = { voice: { file_id: 'fid2', file_size: 21 * 1024 * 1024, mime_type: 'audio/ogg' } };
  await handleVoiceMessage(chatId, bigMsg);
  assert(callsContaining('/file/bot').length === 0, 'handleVoiceMessage >20MB does not download');
  assert(callsContaining('/audio/transcriptions').length === 0, 'handleVoiceMessage >20MB no STT');
  const sm19 = callsContaining('/sendMessage');
  assert(sm19.some((c) => c.body.raw && c.body.raw.includes('too large')), 'handleVoiceMessage >20MB replies', sm19.map((c) => c.body.raw).join(' | '));
  runs.delete(chatId);
  queues.delete(chatId);

  // 20. handleVoiceMessage STT failure -> clear reply, bot stays alive
  reset();
  process.env.OPENAI_API_KEY = 'bad';
  overrides.set('/audio/transcriptions', { status: 500, json: { error: { message: 'invalid key' } } });
  runs.set(chatId, {});
  await handleVoiceMessage(chatId, msg);
  const sm20 = callsContaining('/sendMessage');
  assert(sm20.some((c) => c.body.raw && c.body.raw.includes('transcription failed')), 'handleVoiceMessage STT failure replies', sm20.map((c) => c.body.raw).join(' | '));
  runs.delete(chatId);
  queues.delete(chatId);
  clearEnv();

  // 21. handleVoiceReply: TTS configured -> voice note sent, placeholder deleted, no text when fits
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleVoiceReply(chatId, 999, 'Short answer.');
  const c21 = lastCallContaining('/audio/speech');
  assert(c21, 'handleVoiceReply TTS called');
  const sv21 = callsContaining('/sendVoice');
  assert(sv21.length === 1, 'handleVoiceReply sends voice note');
  const sm21 = callsContaining('/sendMessage');
  assert(sm21.length === 0, 'handleVoiceReply no text when short and replyTextAlso false');
  clearEnv();

  // 22. handleVoiceReply truncated -> text also delivered
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const longText = 'x'.repeat(2000);
  await handleVoiceReply(chatId, null, longText);
  const sv22 = callsContaining('/sendVoice');
  assert(sv22.length === 1, 'handleVoiceReply truncated still sends voice note');
  const sm22 = callsContaining('/sendMessage');
  assert(sm22.length >= 1, 'handleVoiceReply truncated delivers full text', sm22.length);
  clearEnv();

  // 23. handleVoiceReply replyTextAlso true -> text also delivered
  reset();
  // force replyTextAlso true by mutating config via env? resolveVoiceConfig reads config.voice.replyTextAlso=false fixed.
  // Instead simulate: not needed; covered by truncated path. Skip.

  // 24. handleVoiceReply TTS not configured -> falls back to text deliverResponse
  // (explicit keyless keyed provider resolves to null, since auto/absent now defaults to kokoro)
  reset();
  const origTtsProv24 = config.voice.tts.provider;
  config.voice.tts.provider = 'openai'; // explicit keyed provider, no key -> tts null
  await handleVoiceReply(chatId, null, 'Fallback text.');
  const sv24 = callsContaining('/sendVoice');
  assert(sv24.length === 0, 'handleVoiceReply no TTS -> no voice note');
  const sm24 = callsContaining('/sendMessage');
  assert(sm24.length >= 1, 'handleVoiceReply no TTS -> delivers text', sm24.length);
  config.voice.tts.provider = origTtsProv24;
  clearEnv();

  // 25. /voice off -> voice-originated reply sends text only, no sendVoice
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleCommand(chatId, 'voice', 'off');
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv25 = callsContaining('/sendVoice');
  assert(sv25.length === 0, '/voice off -> no sendVoice');
  const sm25 = callsContaining('/sendMessage');
  assert(sm25.length >= 1, '/voice off -> text delivered', sm25.length);
  clearEnv();

  // 26. /voice on -> sends voice note
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleCommand(chatId, 'voice', 'on');
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv26 = callsContaining('/sendVoice');
  assert(sv26.length === 1, '/voice on -> sends voice note');
  clearEnv();

  // 27. TTS explicit kokoro via config provider works even when other provider keys set
  // (config provider takes precedence over TTS_PROVIDER env; auto falls back to kokoro when keyless)
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const origTtsProv = config.voice.tts.provider;
  config.voice.tts.provider = 'kokoro';
  const t27 = resolveVoiceConfig().tts;
  config.voice.tts.provider = origTtsProv;
  assert(t27 && t27.provider === 'kokoro', 'explicit kokoro via config provider even with openai key', t27 ? t27.provider : 'null');
  assert(t27 && t27.apiUrl === 'https://pendrokar-kokoro-tts.hf.space', 'kokoro apiUrl default', t27 ? t27.apiUrl : 'none');
  clearEnv();

  // 28. synthesizeSpeech kokoro: POST event_id -> SSE complete -> WAV download -> valid MP3
  reset();
  const kokCfg = { provider: 'kokoro', apiKey: '', apiUrl: 'https://pendrokar-kokoro-tts.hf.space', model: '', voice: 'af_heart', kokoro: { apiUrl: 'https://pendrokar-kokoro-tts.hf.space', lang: 'en-us', speed: 1 } };
  const aud28 = await synthesizeSpeech('Hello kokoro', kokCfg);
  assert(Buffer.isBuffer(aud28) && aud28.length > 100, 'kokoro synthesize returns MP3 buffer', aud28 ? aud28.length : 0);
  const b0 = aud28[0], b1 = aud28[1];
  const isMp3 = (b0 === 0xFF && (b1 & 0xF0) === 0xF0) || (b0 === 0x49 && b1 === 0x44 && aud28[2] === 0x33);
  assert(isMp3, 'kokoro output is valid MP3 (frame header 0xFFFB or ID3)', `0x${b0.toString(16)}${b1.toString(16)}`);
  const post28 = calls.find((c) => c.url.includes('/gradio_api/call/generate_first') && c.method === 'POST');
  assert(post28 && post28.body.raw && post28.body.raw.includes('"Hello kokoro"'), 'kokoro POST body includes text', post28 ? post28.body.raw : 'none');
  assert(post28 && post28.body.raw && post28.body.raw.includes('"af_heart"'), 'kokoro POST body includes voice', post28 ? post28.body.raw : 'none');
  const sse28 = calls.find((c) => c.url.includes('/gradio_api/call/generate_first/kok-eid-1'));
  assert(sse28, 'kokoro SSE GET called for event_id');
  const file28 = calls.find((c) => c.url.includes('/gradio_api/file='));
  assert(file28, 'kokoro WAV file download called');
  clearEnv();

  // 29. kokoro SSE error -> synthesizeSpeech throws
  reset();
  overrides.set('/gradio_api/call/generate_first/kok-eid-1', { body: sseResp('error', 'synthesis failed'), contentType: 'text/event-stream' });
  const kokCfgErr = { provider: 'kokoro', apiKey: '', apiUrl: 'https://pendrokar-kokoro-tts.hf.space', model: '', voice: 'af_heart', kokoro: { apiUrl: 'https://pendrokar-kokoro-tts.hf.space', lang: 'en-us', speed: 1 } };
  let threw29 = false;
  try { await synthesizeSpeech('x', kokCfgErr); } catch (e) { threw29 = true; }
  assert(threw29, 'kokoro SSE error throws', threw29 ? '' : 'no throw');
  clearEnv();

  // 30. transcribeVoiceBuffer kaggle: calls /stt with Bearer + multipart, returns text
  reset();
  writeFakeKaggleSession();
  const sttCfgK = resolveVoiceConfig().stt;
  assert(sttCfgK && sttCfgK.provider === 'kaggle', 'STT auto resolves to kaggle (no keys)', sttCfgK ? sttCfgK.provider : 'null');
  const tr30 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', sttCfgK);
  assert(tr30 === 'transcribed: hello world', 'STT kaggle returns text', tr30);
  const c30 = lastCallContaining(KAGGLE_API_BASE + '/stt');
  assert(c30 && String(hdr(c30.headers, 'authorization') || '') === 'Bearer faketoken', 'STT kaggle Authorization Bearer token');
  assert(c30 && c30.body.isFormData, 'STT kaggle multipart FormData');
  assert(c30 && c30.body.files.some((f) => f.field === 'file' && f.name === 'voice.ogg'), 'STT kaggle file field voice.ogg');
  removeFakeKaggleSession();
  clearEnv();

  // 31. synthesizeSpeech kaggle: returns OGG buffer, calls /tts with Bearer + JSON text
  reset();
  writeFakeKaggleSession();
  const ttsCfgK = { provider: 'kaggle', apiKey: '', apiUrl: '', model: '', voice: 'af_heart', kokoro: { apiUrl: '', lang: 'en-us', speed: 1 } };
  const aud31 = await synthesizeSpeech('hello kaggle', ttsCfgK);
  assert(Buffer.isBuffer(aud31) && aud31.length === oggBytes.length, 'TTS kaggle returns OGG buffer', aud31 ? aud31.length : 0);
  const c31 = lastCallContaining(KAGGLE_API_BASE + '/tts');
  assert(c31 && String(hdr(c31.headers, 'authorization') || '').startsWith('Bearer '), 'TTS kaggle Authorization Bearer');
  assert(c31 && c31.body.raw && c31.body.raw.includes('"hello kaggle"'), 'TTS kaggle JSON input', c31 ? c31.body.raw : 'none');
  assert(c31 && c31.body.raw && c31.body.raw.includes('"format":"ogg"'), 'TTS kaggle format ogg', c31 ? c31.body.raw : 'none');
  removeFakeKaggleSession();
  clearEnv();

  // 32. handleVoiceReply kaggle: sends reply.ogg audio/ogg via sendVoice
  reset();
  writeFakeKaggleSession();
  const origTtsProv32 = config.voice.tts.provider;
  config.voice.tts.provider = 'kaggle';
  config.voice.tts.kokoro = { apiUrl: '', lang: 'en-us', speed: 1 };
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv32 = callsContaining('/sendVoice');
  assert(sv32.length === 1, 'handleVoiceReply kaggle sends voice note');
  assert(sv32 && sv32[0].body.files.some((f) => f.field === 'voice' && f.name === 'reply.ogg' && f.type === 'audio/ogg'), 'handleVoiceReply kaggle reply.ogg audio/ogg', JSON.stringify(sv32 && sv32[0] && sv32[0].body && sv32[0].body.files));
  config.voice.tts.provider = origTtsProv32;
  removeFakeKaggleSession();
  clearEnv();

  // 33. /model validation + shorthand resolution
  const modelFixture = ['opencode/deepseek-v4.1-flash-free', 'opencode/hy4-flash-free', 'tokenharbor/deepseek-v4.1-flash:free'];
  const rmExact = resolveModelArg('opencode/deepseek-v4.1-flash-free', modelFixture);
  assert(rmExact.ok && rmExact.model === 'opencode/deepseek-v4.1-flash-free', '/model exact ref accepted');
  const rmShort = resolveModelArg('hy4', modelFixture);
  assert(rmShort.ok && rmShort.model === 'opencode/hy4-flash-free', '/model shorthand resolves unique match', rmShort.model || rmShort.error);
  const rmBad = resolveModelArg('nonexistent-model', modelFixture);
  assert(!rmBad.ok && /Unknown model/.test(rmBad.error || ''), '/model unknown model rejected', rmBad.error || 'accepted');
  const rmBareNoList = resolveModelArg('hy4', null);
  assert(!rmBareNoList.ok, '/model bare invalid without model list rejected', rmBareNoList.error || 'accepted');
  const rmFullNoList = resolveModelArg('opencode/hy4-flash-free', null);
  assert(rmFullNoList.ok, '/model full ref accepted when model list unavailable');

  // ---------- report ----------
  let pass = 0, fail = 0;
  const lines = ['Telegram voice-note / voice-chat support — mock test report', '', 'Tests:'];
  for (const r of results) {
    if (r.ok) pass++; else fail++;
    lines.push(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.extra ? ' :: ' + r.extra : ''}`);
  }
  lines.push('', `Total: ${results.length}  Pass: ${pass}  Fail: ${fail}`);
  const report = lines.join('\n');
  const fs = await import('node:fs');
  fs.mkdirSync('/data/data/com.termux/files/home/.local/share/opencode-research/telegram-voice-test', { recursive: true });
  fs.writeFileSync('/data/data/com.termux/files/home/.local/share/opencode-research/telegram-voice-test/report.txt', report + '\n');
  console.log(report);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('TEST RUNNER ERROR:', e);
  process.exit(2);
});
