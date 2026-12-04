import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardOutboundText } from './outbound-guard.mjs';
import { redact } from '../server/lib/security.mjs';

export function resolveEffectiveTtsProvider(settings = {}) {
  const raw = String(settings?.ttsEndpoint || '').trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.pathname.endsWith('/v1/audio/synthesize') || url.hostname.toLowerCase().endsWith('.nvcf.nvidia.com')) {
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
  const value = String(raw || '').trim();
  if (!value) return '';
  return value.replace(/^Bearer\s+/i, '').trim();
}

function sanitizeSpeechForSynthesis(text) {
  const base = String(text || '').trim();
  if (!base) return '';
  const cleaned = base
    .replace(/[\uFE0F\u200D]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || base;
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

function endpointFor(settings, effectiveProvider = resolveEffectiveTtsProvider(settings)) {
  const raw = String(settings.ttsEndpoint || '').trim();
  if (!raw) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });
  const url = new URL(raw);
  const suffix = effectiveProvider === 'nvidia-nim' ? '/v1/audio/synthesize' : '/audio/speech';
  if (url.pathname.endsWith(suffix)) return url.toString();
  if (effectiveProvider === 'nvidia-nim' && url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}${suffix.slice(3)}`;
  if (effectiveProvider === 'openai-compatible' && url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}${suffix}`;
  return `${url.toString().replace(/\/$/, '')}${suffix}`;
}

function listVoicesEndpointFor(synthesizeUrl) {
  const url = new URL(synthesizeUrl);
  url.pathname = url.pathname.replace(/\/v1\/audio\/synthesize$/, '/v1/audio/list_voices');
  return url.toString();
}

function pickVoiceFromCatalog(catalog, language = 'en-US') {
  if (!catalog || typeof catalog !== 'object') return '';
  const langNorm = String(language || 'en-US').trim().toLowerCase();
  const langShort = langNorm.split('-')[0];
  const collect = value => {
    if (Array.isArray(value)) return value.filter(v => typeof v === 'string' && v.trim());
    if (value && typeof value === 'object') {
      const candidates = [];
      for (const [k, v] of Object.entries(value)) {
        if (k.toLowerCase() === langNorm || k.toLowerCase().startsWith(`${langShort}-`)) {
          if (Array.isArray(v)) candidates.unshift(...v.filter(x => typeof x === 'string' && x.trim()));
          else if (v && typeof v === 'object' && Array.isArray(v.voices)) candidates.unshift(...v.voices.filter(x => typeof x === 'string' && x.trim()));
        } else {
          candidates.push(...collect(v));
        }
      }
      return candidates;
    }
    return [];
  };
  const candidates = collect(catalog.voices || catalog);
  return candidates.find(v => v.toLowerCase().includes(langNorm)) || candidates.find(v => v.toLowerCase().includes(langShort)) || candidates[0] || '';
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
  constructor({ settings, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    this.settings = settings;
    this.env = env;
    this.fetch = fetchImpl;
  }

  async synthesize({ text } = {}) {
    const guarded = guardOutboundText(String(text || ''));
    if (!guarded.ok) throw Object.assign(new Error('Speech text was empty or contained blocked internal content.'), { code: 'TTS_TEXT_INVALID' });
    const clean = sanitizeSpeechForSynthesis(guarded.text);
    const settings = this.settings;
    if (!settings?.ttsEndpoint) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });
    const effectiveProvider = resolveEffectiveTtsProvider(settings);
    const url = endpointFor(settings, effectiveProvider);
    const endpoint = safeEndpointForLog(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.requestTimeoutMs || 30_000);
    timer.unref?.();
    try {
      const apiKey = normalizeBearerToken(this.env.TTS_API_KEY)
        || (effectiveProvider === 'nvidia-nim' ? normalizeBearerToken(this.env.NVIDIA_API_KEY) : '');
      const authHeaders = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
      const encoding = settings.ttsEncoding || 'LINEAR_PCM';
      const sampleRateHz = Number(settings.ttsSampleRateHz) || 44_100;
      const rawVoice = typeof settings.ttsVoice === 'string' ? settings.ttsVoice.trim() : '';
      const nvidiaVoice = rawVoice === 'alloy' ? '' : rawVoice;

      const sendRequest = async voiceOverride => {
        try {
          if (effectiveProvider === 'nvidia-nim') {
            const form = new FormData();
            form.set('text', clean.slice(0, 2000));
            form.set('language', settings.ttsLanguage || 'en-US');
            form.set('voice', voiceOverride);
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

      let response = await sendRequest(nvidiaVoice);

      // Some NVIDIA NIM deployments (e.g. Magpie Multilingual) reject empty voice=""; recover via /v1/audio/list_voices once.
      if (effectiveProvider === 'nvidia-nim' && !nvidiaVoice && (response.status === 400 || response.status === 422)) {
        const firstErrText = await response.text?.().catch(() => '');
        const firstDetail = extractProviderErrorDetail(firstErrText);
        let fallbackVoice = '';
        try {
          const listRes = await this.fetch(listVoicesEndpointFor(url), { method: 'GET', headers: { ...authHeaders }, signal: controller.signal });
          if (listRes?.ok) {
            const catalog = await listRes.json().catch(() => null);
            fallbackVoice = pickVoiceFromCatalog(catalog, settings.ttsLanguage || 'en-US');
          }
        } catch {}
        if (!fallbackVoice && /voice/i.test(firstDetail)) {
          fallbackVoice = 'Magpie-Multilingual.EN-US.Aria';
        }
        if (fallbackVoice) {
          const retryResponse = await sendRequest(fallbackVoice);
          if (retryResponse.ok || retryResponse.status === 202) {
            response = retryResponse;
          } else {
            const retryErrText = await retryResponse.text?.().catch(() => '');
            const retryDetail = extractProviderErrorDetail(retryErrText) || firstDetail;
            const code = retryResponse.status === 401 || retryResponse.status === 403 ? 'TTS_AUTH_FAILED' : 'TTS_PROVIDER_FAILED';
            throw Object.assign(
              new Error(`TTS provider request failed (HTTP ${retryResponse.status})${retryDetail ? `: ${retryDetail}` : '.'}`),
              { code, status: retryResponse.status, detail: retryDetail || `HTTP ${retryResponse.status}`, endpoint, provider: effectiveProvider }
            );
          }
        } else {
          throw Object.assign(
            new Error(`TTS provider request failed (HTTP ${response.status})${firstDetail ? `: ${firstDetail}` : '.'}`),
            { code: 'TTS_PROVIDER_FAILED', status: response.status, detail: firstDetail || `HTTP ${response.status}`, endpoint, provider: effectiveProvider }
          );
        }
      }

      // NVIDIA NVCF may respond 202 Accepted when cold-starting; poll status URL briefly.
      let pollCount = 0;
      while (response.status === 202 && pollCount < 8) {
        pollCount += 1;
        const reqId = response.headers?.get?.('nvcf-reqid') || response.headers?.get?.('NVCF-REQID');
        const location = response.headers?.get?.('location') || (reqId ? `https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/${encodeURIComponent(reqId)}` : '');
        if (!location) break;
        await new Promise(resolve => setTimeout(resolve, 600));
        response = await this.fetch(location, { method: 'GET', headers: { ...authHeaders }, signal: controller.signal });
      }

      if (!response.ok) {
        const rawErr = await response.text?.().catch(() => '');
        const detail = extractProviderErrorDetail(rawErr);
        const code = response.status === 401 || response.status === 403 ? 'TTS_AUTH_FAILED' : 'TTS_PROVIDER_FAILED';
        throw Object.assign(
          new Error(`TTS provider request failed (HTTP ${response.status})${detail ? `: ${detail}` : '.'}`),
          { code, status: response.status, detail: detail || `HTTP ${response.status}`, endpoint, provider: effectiveProvider }
        );
      }
      const rawAudio = Buffer.from(await response.arrayBuffer());
      if (!rawAudio.length) throw Object.assign(new Error('TTS provider returned empty audio.'), { code: 'TTS_EMPTY_AUDIO', endpoint, provider: effectiveProvider });
      const prepared = prepareAudioForConversion(
        rawAudio,
        response.headers?.get?.('content-type') || '',
        encoding,
        sampleRateHz
      );
      return { audio: await convertToVoiceNote(prepared.buffer, prepared.extension), mimetype: 'audio/ogg; codecs=opus', extension: 'ogg', endpoint, provider: effectiveProvider };
    } catch (error) {
      if (error?.name === 'AbortError') throw Object.assign(new Error('TTS request timed out.'), { code: 'TTS_TIMEOUT', endpoint, provider: effectiveProvider });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
