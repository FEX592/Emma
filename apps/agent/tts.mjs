import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardOutboundText } from './outbound-guard.mjs';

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
    const clean = guarded.text;
    const settings = this.settings;
    if (!settings?.ttsEndpoint) throw Object.assign(new Error('TTS endpoint is not configured.'), { code: 'TTS_ENDPOINT_NOT_CONFIGURED' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.requestTimeoutMs || 30_000);
    timer.unref?.();
    try {
      let response;
      const headers = {};
      if (this.env.TTS_API_KEY) headers.authorization = `Bearer ${this.env.TTS_API_KEY}`;
      const url = endpointFor(settings);
      const encoding = settings.ttsEncoding || 'LINEAR_PCM';
      const sampleRateHz = Number(settings.ttsSampleRateHz) || 44_100;
      if (settings.ttsProvider === 'nvidia-nim') {
        const form = new FormData();
        form.set('text', clean.slice(0, 2000));
        form.set('language', settings.ttsLanguage || 'en-US');
        form.set('voice', typeof settings.ttsVoice === 'string' ? settings.ttsVoice : '');
        form.set('encoding', encoding);
        form.set('sample_rate_hz', String(sampleRateHz));
        response = await this.fetch(url, { method: 'POST', headers, body: form, signal: controller.signal });
      } else {
        headers['content-type'] = 'application/json';
        response = await this.fetch(url, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({ model: settings.ttsModel, input: clean, voice: settings.ttsVoice, response_format: 'wav' })
        });
      }
      if (!response.ok) throw Object.assign(new Error(`TTS provider request failed (HTTP ${response.status}).`), { code: response.status === 401 || response.status === 403 ? 'TTS_AUTH_FAILED' : 'TTS_PROVIDER_FAILED' });
      const rawAudio = Buffer.from(await response.arrayBuffer());
      if (!rawAudio.length) throw Object.assign(new Error('TTS provider returned empty audio.'), { code: 'TTS_EMPTY_AUDIO' });
      const prepared = prepareAudioForConversion(
        rawAudio,
        response.headers?.get?.('content-type') || '',
        encoding,
        sampleRateHz
      );
      return { audio: await convertToVoiceNote(prepared.buffer, prepared.extension), mimetype: 'audio/ogg; codecs=opus', extension: 'ogg' };
    } catch (error) {
      if (error?.name === 'AbortError') throw Object.assign(new Error('TTS request timed out.'), { code: 'TTS_TIMEOUT' });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
