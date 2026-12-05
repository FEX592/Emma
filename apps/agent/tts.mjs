import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardOutboundText } from './outbound-guard.mjs';
import { redact } from '../server/lib/security.mjs';

const VOICE_CATALOG_CACHE = new Map();
const MAX_SPEECH_CHARS = 2000;
const NVCF_STATUS_BASE = 'https://api.nvcf.nvidia.com/v2/nvcf/pexec/status';

export function resolveEffectiveTtsProvider(settings = {}) {
  const raw = String(settings?.ttsEndpoint || '').trim();
  if (raw) {
    try {
      const url = new URL(raw);
      const path = url.pathname.toLowerCase();
      if (
        path.endsWith('/v1/audio/synthesize')
        || path.endsWith('/v1/audio/synthesize_online')
        || url.hostname.toLowerCase().endsWith('.nvcf.nvidia.com')
      ) {
        return 'nvidia-nim';
      }
    } catch {}
  }
  return settings?.ttsProvider === 'nvidia-nim' ? 'nvidia-nim' : 'openai-compatible';
}

function safeEndpointForLog(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function normalizeBearerToken(raw) {
  const value = String(raw || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!value) return '';
  return value.replace(/^Bearer\s+/i, '').trim();
}

export function sanitizeSpeechForSynthesis(text) {
  const base = String(text || '').trim();
  if (!base) return '';
  const cleaned = base
    .replace(/(?:^|\s)\*[^*\r\n]{1,240}\*(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)[[(](?:laughs?|snorts?|scoffs?|sighs?|chuckles?|giggles?|winks?|waves?|shrugs?|whispers?|gasps?|cries?)[\])](?=\s|$)/gi, ' ')
    .replace(/[\uFE0F\u200D]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || base).slice(0, MAX_SPEECH_CHARS);
}

function extractProviderErrorDetail(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return '';
  let extracted = raw;
  try {
    const parsed = JSON.parse(raw);
    extracted = parsed?.detail
      || parsed?.message
      || parsed?.error?.message
      || (typeof parsed?.error === 'string' ? parsed.error : '')
      || parsed?.title
      || parsed?.description
      || raw;
  } catch {}
  return redact(String(extracted)).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 280);
}

export function buildSynthesizeUrl(settings, effectiveProvider = resolveEffectiveTtsProvider(settings)) {
  const raw = String(settings?.ttsEndpoint || '').trim();
  if (!raw) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });
  const url = new URL(raw);
  const suffix = effectiveProvider === 'nvidia-nim' ? '/v1/audio/synthesize' : '/audio/speech';
  if (url.pathname.endsWith(suffix)) return url.toString();
  if (effectiveProvider === 'nvidia-nim' && url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}${suffix.slice(3)}`;
  if (effectiveProvider === 'openai-compatible' && url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}${suffix}`;
  return `${url.toString().replace(/\/$/, '')}${suffix}`;
}

export function buildListVoicesUrl(synthesizeUrl) {
  const url = new URL(synthesizeUrl);
  if (url.pathname.endsWith('/v1/audio/synthesize_online')) {
    url.pathname = url.pathname.replace(/\/v1\/audio\/synthesize_online$/, '/v1/audio/list_voices');
  } else if (url.pathname.endsWith('/v1/audio/synthesize')) {
    url.pathname = url.pathname.replace(/\/v1\/audio\/synthesize$/, '/v1/audio/list_voices');
  } else {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/audio/list_voices`;
  }
  return url.toString();
}

function collectVoicesFromCatalog(catalog, language = 'en-US') {
  if (!catalog || typeof catalog !== 'object') return [];
  const langNorm = String(language || 'en-US').trim().toLowerCase();
  const langShort = langNorm.split('-')[0];
  const prioritized = [];
  const rest = [];
  const walk = node => {
    if (Array.isArray(node)) {
      for (const item of node) if (typeof item === 'string' && item.trim()) rest.push(item.trim());
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      const kl = k.toLowerCase();
      if (kl === langNorm || kl.startsWith(`${langShort}-`)) {
        if (Array.isArray(v)) prioritized.push(...v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()));
        else if (v && typeof v === 'object' && Array.isArray(v.voices)) prioritized.push(...v.voices.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()));
        else walk(v);
      } else {
        walk(v);
      }
    }
  };
  walk(catalog.voices || catalog);
  return [...new Set([...prioritized, ...rest])];
}

function pickVoiceFromCatalog(catalog, language = 'en-US') {
  const voices = collectVoicesFromCatalog(catalog, language);
  const langNorm = String(language || 'en-US').trim().toLowerCase();
  const langShort = langNorm.split('-')[0];
  return voices.find(v => v.toLowerCase().includes(langNorm))
    || voices.find(v => v.toLowerCase().includes(langShort))
    || voices[0]
    || '';
}

function wrapRawPcmAsWav(pcm, sampleRateHz = 44_100, channels = 1, bitsPerSample = 16) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRateHz * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function prepareAudioForConversion(audio, contentType = '', encoding = 'LINEAR_PCM', sampleRateHz = 44_100) {
  if (audio.length >= 4 && audio.subarray(0, 4).toString('ascii') === 'RIFF') return { buffer: audio, extension: 'wav' };
  if (audio.length >= 4 && audio.subarray(0, 4).toString('ascii') === 'OggS') return { buffer: audio, extension: 'ogg' };
  if (audio.length >= 4 && audio.subarray(0, 4).toString('ascii') === 'fLaC') return { buffer: audio, extension: 'flac' };
  if (audio.length >= 8 && audio.subarray(4, 8).toString('ascii') === 'ftyp') return { buffer: audio, extension: 'mp4' };

  const mime = String(contentType || '').toLowerCase();
  if (mime.includes('mp4') || mime.includes('m4a')) return { buffer: audio, extension: 'mp4' };
  if (mime.includes('ogg') || mime.includes('opus')) return { buffer: audio, extension: 'ogg' };
  if (mime.includes('mpeg') || mime.includes('mp3')) return { buffer: audio, extension: 'mp3' };
  if (mime.includes('wav')) return { buffer: audio, extension: 'wav' };

  if (encoding === 'LINEAR_PCM') {
    return { buffer: wrapRawPcmAsWav(audio, sampleRateHz), extension: 'wav' };
  }
  return { buffer: audio, extension: 'wav' };
}

function runFfmpeg(input, output) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', output]);
    let error = '';
    proc.stderr.on('data', chunk => { error += chunk.toString(); });
    proc.once('error', reject);
    proc.once('close', code => code === 0 ? resolve() : reject(new Error(`Audio conversion failed${error ? `: ${error.slice(0, 300)}` : '.'}`)));
  });
}

export async function convertToVoiceNote(audio, extension = 'wav') {
  const dir = await mkdtemp(join(tmpdir(), 'emma-tts-'));
  const input = join(dir, `input.${extension}`);
  const output = join(dir, 'voice.ogg');
  try {
    await writeFile(input, audio);
    await runFfmpeg(input, output);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class TTSProvider {
  constructor({ settings, env = process.env, fetchImpl = globalThis.fetch, logger = null } = {}) {
    this.settings = settings;
    this.env = env;
    this.fetch = fetchImpl;
    this.logger = logger;
  }

  _authHeaders(effectiveProvider) {
    const apiKey = normalizeBearerToken(this.env.TTS_API_KEY)
      || (effectiveProvider === 'nvidia-nim' ? normalizeBearerToken(this.env.NVIDIA_API_KEY) : '');
    return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  }

  async listVoices({ signal } = {}) {
    const settings = this.settings || {};
    const effectiveProvider = resolveEffectiveTtsProvider(settings);
    if (effectiveProvider !== 'nvidia-nim') return [];
    const synthesizeUrl = buildSynthesizeUrl(settings, effectiveProvider);
    const listUrl = buildListVoicesUrl(synthesizeUrl);
    const cached = VOICE_CATALOG_CACHE.get(listUrl);
    if (cached && cached.expiresAt > Date.now()) return cached.voices;
    const response = await this.fetch(listUrl, {
      method: 'GET',
      headers: this._authHeaders(effectiveProvider),
      signal
    });
    if (!response?.ok) return [];
    const catalog = await response.json().catch(() => null);
    const voices = collectVoicesFromCatalog(catalog, settings.ttsLanguage || 'en-US');
    if (voices.length) {
      VOICE_CATALOG_CACHE.set(listUrl, { voices, raw: catalog, expiresAt: Date.now() + 5 * 60_000 });
    }
    return voices;
  }

  async synthesize({ text, emotion = 'Neutral' } = {}) {
    const guarded = guardOutboundText(String(text || ''));
    if (!guarded.ok) throw Object.assign(new Error('Speech text was empty or contained blocked internal content.'), { code: 'TTS_TEXT_INVALID' });
    const clean = sanitizeSpeechForSynthesis(guarded.text);
    const settings = this.settings;
    if (!settings?.ttsEndpoint) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });

    const effectiveProvider = resolveEffectiveTtsProvider(settings);
    const url = buildSynthesizeUrl(settings, effectiveProvider);
    const endpoint = safeEndpointForLog(url);
    const encoding = settings.ttsEncoding || 'LINEAR_PCM';
    const sampleRateHz = Number(settings.ttsSampleRateHz) || 44_100;
    const language = settings.ttsLanguage || 'en-US';
    const rawVoice = typeof settings.ttsVoice === 'string' ? settings.ttsVoice.trim() : '';
    const baseVoice = effectiveProvider === 'nvidia-nim' && rawVoice === 'alloy' ? '' : rawVoice;
    const authHeaders = this._authHeaders(effectiveProvider);
    const startedAt = Date.now();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.requestTimeoutMs || 30_000);
    timer.unref?.();

    const buildError = async (resp, fallbackDetail = '') => {
      const rawErr = fallbackDetail ? '' : await resp.text?.().catch(() => '');
      const detail = fallbackDetail || extractProviderErrorDetail(rawErr);
      const code = resp.status === 401 || resp.status === 403 ? 'TTS_AUTH_FAILED' : 'TTS_PROVIDER_FAILED';
      return Object.assign(
        new Error(`TTS provider request failed (HTTP ${resp.status})${detail ? `: ${detail}` : '.'}`),
        { code, status: resp.status, detail: detail || `HTTP ${resp.status}`, endpoint, provider: effectiveProvider }
      );
    };

    const postSynthesize = async voiceValue => {
      this.logger?.info?.('TTS', 'Sending TTS synthesis request', {
        provider: effectiveProvider,
        endpoint,
        language,
        voice: effectiveProvider === 'nvidia-nim' ? (voiceValue || '(service default)') : (rawVoice || 'alloy'),
        encoding: effectiveProvider === 'nvidia-nim' ? encoding : 'wav',
        sampleRateHz: effectiveProvider === 'nvidia-nim' ? sampleRateHz : undefined,
        emotion: emotion || 'Neutral',
        chars: clean.length
      });
      try {
        if (effectiveProvider === 'nvidia-nim') {
          // Matches NVIDIA Speech NIM /v1/audio/synthesize multipart/form-data contract.
          const form = new FormData();
          form.set('text', clean);
          form.set('language', language);
          form.set('voice', voiceValue);
          form.set('encoding', encoding);
          form.set('sample_rate_hz', String(sampleRateHz));
          return await this.fetch(url, { method: 'POST', headers: { ...authHeaders }, body: form, signal: controller.signal });
        }
        return await this.fetch(url, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({ model: settings.ttsModel, input: clean, voice: rawVoice || 'alloy', response_format: 'wav' })
        });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        const detail = redact(String(err?.cause?.message || err?.message || 'Network request failed')).slice(0, 240);
        throw Object.assign(new Error(`TTS request failed: ${detail}`), {
          code: 'TTS_PROVIDER_FAILED',
          detail,
          endpoint,
          provider: effectiveProvider
        });
      }
    };

    try {
      let activeVoice = baseVoice;
      let response = await postSynthesize(activeVoice);

      // NVIDIA Magpie Multilingual NIMs may require a concrete voice from /v1/audio/list_voices when voice="" returns 400/422.
      if (effectiveProvider === 'nvidia-nim' && !activeVoice && (response.status === 400 || response.status === 422)) {
        const firstErrText = await response.text?.().catch(() => '');
        const firstDetail = extractProviderErrorDetail(firstErrText);
        this.logger?.warn?.('TTS', 'NVIDIA TTS rejected empty voice; resolving voice from /v1/audio/list_voices', {
          status: response.status,
          endpoint,
          detail: firstDetail
        });
        let discoveredVoice = '';
        try {
          const listRes = await this.fetch(buildListVoicesUrl(url), { method: 'GET', headers: { ...authHeaders }, signal: controller.signal });
          if (listRes?.ok) {
            const catalog = await listRes.json().catch(() => null);
            discoveredVoice = pickVoiceFromCatalog(catalog, language);
          }
        } catch {}
        if (!discoveredVoice && /voice/i.test(firstDetail)) {
          discoveredVoice = 'Magpie-Multilingual.EN-US.Aria';
        }
        if (discoveredVoice) {
          activeVoice = discoveredVoice;
          response = await postSynthesize(activeVoice);
          if (!response.ok && response.status !== 202) {
            throw await buildError(response);
          }
        } else {
          throw await buildError(response, firstDetail || `HTTP ${response.status}`);
        }
      }

      // NVIDIA Cloud Functions (NVCF) returns 202 Accepted with nvcf-reqid / location when cold-starting.
      let pollCount = 0;
      while (response.status === 202 && pollCount < 10) {
        pollCount += 1;
        const reqId = response.headers?.get?.('nvcf-reqid') || response.headers?.get?.('NVCF-REQID');
        const pollUrl = response.headers?.get?.('location') || (reqId ? `${NVCF_STATUS_BASE}/${encodeURIComponent(reqId)}` : '');
        if (!pollUrl) break;
        this.logger?.info?.('TTS', 'Polling NVIDIA NVCF synthesis status', { pollCount, endpoint });
        await new Promise(resolve => setTimeout(resolve, 600));
        response = await this.fetch(pollUrl, { method: 'GET', headers: { ...authHeaders }, signal: controller.signal });
      }

      if (!response.ok) {
        throw await buildError(response);
      }

      const rawAudio = Buffer.from(await response.arrayBuffer());
      if (!rawAudio.length) {
        throw Object.assign(new Error('TTS provider returned empty audio.'), { code: 'TTS_EMPTY_AUDIO', endpoint, provider: effectiveProvider });
      }

      const contentType = response.headers?.get?.('content-type') || '';
      const prepared = prepareAudioForConversion(rawAudio, contentType, encoding, sampleRateHz);
      const opusAudio = await convertToVoiceNote(prepared.buffer, prepared.extension);
      const latencyMs = Date.now() - startedAt;

      this.logger?.info?.('TTS', 'Synthesized WhatsApp voice note audio', {
        provider: effectiveProvider,
        voice: activeVoice || rawVoice || undefined,
        sourceFormat: prepared.extension,
        rawBytes: rawAudio.length,
        opusBytes: opusAudio.length,
        latencyMs
      });

      return {
        audio: opusAudio,
        mimetype: 'audio/ogg; codecs=opus',
        extension: 'ogg',
        endpoint,
        provider: effectiveProvider,
        voice: activeVoice || rawVoice || undefined,
        rawBytes: rawAudio.length,
        latencyMs
      };
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw Object.assign(new Error('TTS request timed out.'), { code: 'TTS_TIMEOUT', endpoint, provider: effectiveProvider });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
