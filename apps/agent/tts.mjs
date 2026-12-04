import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function endpointFor(settings) {
  const raw = String(settings.ttsEndpoint || '').trim();
  if (!raw) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });
  const url = new URL(raw);
  const suffix = settings.ttsProvider === 'nvidia-nim' ? '/v1/audio/synthesize' : '/audio/speech';
  if (url.pathname.endsWith(suffix)) return url.toString();
  if (settings.ttsProvider === 'nvidia-nim' && url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}${suffix.slice(3)}`;
  if (settings.ttsProvider === 'openai-compatible' && url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}${suffix}`;
  return `${url.toString().replace(/\/$/, '')}${suffix}`;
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

  async synthesize({ text, emotion = 'Neutral' } = {}) {
    const guarded = guardOutboundText(String(text || ''));
    if (!guarded.ok) throw Object.assign(new Error('Speech text was empty or contained blocked internal content.'), { code: 'TTS_TEXT_INVALID' });
    const clean = guarded.text;
    const settings = this.settings;
    if (!settings?.ttsEndpoint) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.requestTimeoutMs || 30_000);
    timer.unref?.();
    try {
      let response;
      let outputFormat = 'wav';
      const headers = {};
      if (this.env.TTS_API_KEY) headers.authorization = `Bearer ${this.env.TTS_API_KEY}`;
      if (settings.ttsProvider === 'nvidia-nim') {
        const voicesResponse = await this.fetch(new URL('/v1/audio/list_voices', new URL(settings.ttsEndpoint)), { headers, signal: controller.signal });
        if (!voicesResponse.ok) throw Object.assign(new Error(`NVIDIA voice catalog request failed (HTTP ${voicesResponse.status}).`), { code: 'TTS_PROVIDER_FAILED' });
        const catalog = await voicesResponse.json();
        const available = Object.values(catalog || {}).flatMap(item => Array.isArray(item?.voices) ? item.voices : []);
        const requestedVoice = settings.ttsVoice;
        const emotionName = String(emotion || 'Neutral').replace(/[^A-Za-z]/g, '');
        const styledVoice = emotionName && emotionName !== 'Neutral' ? `${requestedVoice}.${emotionName}` : requestedVoice;
        const voice = available.includes(styledVoice) ? styledVoice : available.includes(requestedVoice) ? requestedVoice : null;
        if (!voice) throw Object.assign(new Error('Configured voice is not listed by this NVIDIA TTS service.'), { code: 'TTS_VOICE_UNAVAILABLE' });
        const form = new FormData();
        form.set('text', clean.slice(0, 2000));
        form.set('language', settings.ttsLanguage || 'en-US');
        form.set('voice', voice);
        form.set('sample_rate_hz', '22050');
        form.set('encoding', 'LINEAR_PCM');
        response = await this.fetch(endpointFor(settings), { method: 'POST', headers, body: form, signal: controller.signal });
      } else {
        const url = endpointFor(settings);
        headers['content-type'] = 'application/json';
        response = await this.fetch(url, {
          method: 'POST', headers, signal: controller.signal,
          body: JSON.stringify({ model: settings.ttsModel, input: clean, voice: settings.ttsVoice, response_format: 'wav' })
        });
        outputFormat = 'wav';
      }
      if (!response.ok) throw Object.assign(new Error(`TTS provider request failed (HTTP ${response.status}).`), { code: response.status === 401 || response.status === 403 ? 'TTS_AUTH_FAILED' : 'TTS_PROVIDER_FAILED' });
      const audio = Buffer.from(await response.arrayBuffer());
      if (!audio.length) throw Object.assign(new Error('TTS provider returned empty audio.'), { code: 'TTS_EMPTY_AUDIO' });
      return { audio: await convertToVoiceNote(audio, outputFormat), mimetype: 'audio/ogg; codecs=opus', extension: 'ogg' };
    } catch (error) {
      if (error?.name === 'AbortError') throw Object.assign(new Error('TTS request timed out.'), { code: 'TTS_TIMEOUT' });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
import { guardOutboundText } from './outbound-guard.mjs';
