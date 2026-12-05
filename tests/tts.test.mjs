import test from 'node:test';
import assert from 'node:assert/strict';
import { TTSProvider, sanitizeSpeechForSynthesis } from '../apps/agent/tts.mjs';
import { validateProposal } from '../apps/agent/engine.mjs';
import { guardOutboundText } from '../apps/agent/outbound-guard.mjs';
import { DEFAULT_SETTINGS, validateSettings } from '../apps/server/lib/settings.mjs';

function rawPcmSilence(sampleRate = 44100) {
  return Buffer.alloc(Math.floor(sampleRate * 0.25) * 2);
}

function wavSilence(sampleRate = 44100) {
  const samples = rawPcmSilence(sampleRate);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

test('TTS removes stage directions and reaction tags from spoken text', () => {
  assert.equal(
    sanitizeSpeechForSynthesis('*snorts, waving a hand* Fair. Same bones. [laughs]'),
    'Fair. Same bones.'
  );
});

const common = { ...DEFAULT_SETTINGS, voiceEnabled: true, ttsEndpoint: 'https://tts.example/v1', requestTimeoutMs: 5000 };

test('TTS settings validate NVIDIA NVCF multipart fields and reject endpoint credentials', () => {
  const nv = validateSettings({ ...common, ttsProvider: 'nvidia-nim', ttsVoice: '' });
  assert.equal(nv.ttsProvider, 'nvidia-nim');
  assert.equal(nv.ttsVoice, '');
  assert.equal(nv.ttsLanguage, 'en-US');
  assert.equal(nv.ttsEncoding, 'LINEAR_PCM');
  assert.equal(nv.ttsSampleRateHz, 44100);
  assert.throws(() => validateSettings({ ...common, ttsEndpoint: 'https://user:pass@tts.example/v1' }), /no credentials/);
  assert.throws(() => validateSettings({ ...common, ttsProvider: 'unsupported' }), /NVIDIA NIM TTS/);
  assert.throws(() => validateSettings({ ...common, ttsEncoding: 'BAD_CODEC' }), /LINEAR_PCM/);
  assert.throws(() => validateSettings({ ...common, ttsSampleRateHz: 100 }), /sample rate/i);
});

test('OpenAI-compatible speech adapter sends JSON and returns converted Opus voice audio', async () => {
  let captured;
  const provider = new TTSProvider({
    settings: { ...common, ttsProvider: 'openai-compatible', ttsModel: 'speech-model', ttsVoice: 'alloy' },
    env: { TTS_API_KEY: 'secret-test' },
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return new Response(wavSilence(), { status: 200, headers: { 'content-type': 'audio/wav' } });
    }
  });
  const result = await provider.synthesize({ text: 'A clean spoken line.', emotion: 'Happy' });
  assert.equal(captured.url, 'https://tts.example/v1/audio/speech');
  assert.equal(captured.options.headers.authorization, 'Bearer secret-test');
  assert.deepEqual(JSON.parse(captured.options.body), { model: 'speech-model', input: 'A clean spoken line.', voice: 'alloy', response_format: 'wav' });
  assert.equal(result.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(result.audio.subarray(0, 4).toString(), 'OggS');
});

test('NVIDIA NIM posts directly to /v1/audio/synthesize matching exact NVCF multipart contract without list_voices', async () => {
  const calls = [];
  const provider = new TTSProvider({
    settings: {
      ...common,
      ttsProvider: 'nvidia-nim',
      ttsEndpoint: 'https://Id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize',
      ttsVoice: '',
      ttsLanguage: 'en-US',
      ttsEncoding: 'LINEAR_PCM',
      ttsSampleRateHz: 44100
    },
    env: { TTS_API_KEY: 'nvidia-test-key' },
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response(wavSilence(44100), { status: 200 });
    }
  });
  const result = await provider.synthesize({ text: '[happy]this audio is generated from nvidias text to speech model[/happy]' });
  assert.equal(calls.length, 1, 'must post directly to /v1/audio/synthesize without calling list_voices');
  assert.equal(calls[0].url, 'https://id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, 'Bearer nvidia-test-key');
  assert.equal(calls[0].options.body.get('text'), 'this audio is generated from nvidias text to speech model');
  assert.equal(calls[0].options.body.get('language'), 'en-US');
  assert.equal(calls[0].options.body.get('voice'), '');
  assert.equal(calls[0].options.body.get('encoding'), 'LINEAR_PCM');
  assert.equal(calls[0].options.body.get('sample_rate_hz'), '44100');
  assert.equal(result.audio.subarray(0, 4).toString(), 'OggS');
});

test('NVIDIA NIM completes host-only NVCF endpoint, preserves explicit voice, and converts headerless LINEAR_PCM audio', async () => {
  const calls = [];
  const provider = new TTSProvider({
    settings: {
      ...common,
      ttsProvider: 'nvidia-nim',
      ttsEndpoint: 'https://example-id.invocation.api.nvcf.nvidia.com',
      ttsVoice: 'Magpie-Multilingual.EN-US.Aria',
      ttsLanguage: 'en-US',
      ttsEncoding: 'LINEAR_PCM',
      ttsSampleRateHz: 44100
    },
    env: { TTS_API_KEY: 'nvapi-secret' },
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response(rawPcmSilence(44100), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
  });
  const result = await provider.synthesize({ text: 'Hello from raw PCM.', emotion: 'Happy' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example-id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize');
  assert.equal(calls[0].options.body.get('voice'), 'Magpie-Multilingual.EN-US.Aria');
  assert.equal(calls[0].options.body.get('encoding'), 'LINEAR_PCM');
  assert.equal(calls[0].options.body.get('sample_rate_hz'), '44100');
  assert.equal(result.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(result.audio.subarray(0, 4).toString(), 'OggS');
});

test('final proposal keeps speech-only text/emotion separate and outbound text strips speech markers', () => {
  const proposal = validateProposal({ type: 'final', text: 'Hello there.', delivery: 'voice', speechText: '[happy]Hello there.[/happy]', voice: { emotion: 'Happy' } }, 'task', 'step', []);
  assert.equal(proposal.text, 'Hello there.');
  assert.equal(proposal.speechText, '[happy]Hello there.[/happy]');
  assert.equal(proposal.emotion, 'Happy');
  assert.equal(proposal.delivery, 'voice');
  const guarded = guardOutboundText('Hello [happy]there[/happy]. <emotion value="sad">');
  assert.equal(guarded.ok, true);
  assert.equal(guarded.text, 'Hello there.');
  assert.doesNotMatch(guarded.text, /happy|emotion|sad/i);
});

test('outbound guard removes standalone roleplay action lines without deleting the actual reply', () => {
  const guarded = guardOutboundText(`@FEX *snorts, rolling eyes with a grin*

**I know what GOAT means, you menace.**

*waves hand dismissively*

Greatest Of All Time.`);
  assert.equal(guarded.ok, true);
  assert.equal(guarded.text, '@FEX\n**I know what GOAT means, you menace.**\nGreatest Of All Time.');
  assert.doesNotMatch(guarded.text, /snorts|rolling eyes|waves hand/i);
});

test('NVIDIA NIM clears OpenAI alloy default, auto-detects NVCF URLs, polls 202 Accepted, and surfaces HTTP/network error details', async () => {
  const defaulted = validateSettings({ ...DEFAULT_SETTINGS, ttsProvider: 'nvidia-nim', ttsEndpoint: 'https://abc.invocation.api.nvcf.nvidia.com/v1/audio/synthesize' });
  assert.equal(defaulted.ttsVoice, '');

  // 1. Even if ttsProvider was left as openai-compatible, an NVCF /v1/audio/synthesize URL uses multipart NVCF format without 'alloy' voice bleed.
  const autoCalls = [];
  const autoProvider = new TTSProvider({
    settings: { ...DEFAULT_SETTINGS, ttsProvider: 'openai-compatible', ttsEndpoint: 'https://abc.invocation.api.nvcf.nvidia.com/v1/audio/synthesize', ttsVoice: 'alloy' },
    env: { TTS_API_KEY: 'nvapi-auto' },
    fetchImpl: async (url, options) => {
      autoCalls.push({ url: String(url), options });
      if (autoCalls.length === 1) {
        return new Response(JSON.stringify({ status: 'IN_PROGRESS' }), { status: 202, headers: { 'nvcf-reqid': 'req-123' } });
      }
      return new Response(wavSilence(44100), { status: 200 });
    }
  });
  const ok = await autoProvider.synthesize({ text: 'Testing auto NVCF.' });
  assert.equal(autoCalls.length, 2);
  assert.equal(autoCalls[0].url, 'https://abc.invocation.api.nvcf.nvidia.com/v1/audio/synthesize');
  assert.equal(autoCalls[0].options.body.get('voice'), '');
  assert.equal(autoCalls[1].url, 'https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/req-123');
  assert.equal(ok.provider, 'nvidia-nim');

  // 2. Non-2xx response preserves HTTP status, provider detail, and endpoint while redacting secrets.
  const failingProvider = new TTSProvider({
    settings: { ...DEFAULT_SETTINGS, ttsProvider: 'nvidia-nim', ttsEndpoint: 'https://abc.invocation.api.nvcf.nvidia.com/v1/audio/synthesize' },
    env: { TTS_API_KEY: 'nvapi-secret-xyz' },
    fetchImpl: async () => new Response(JSON.stringify({ detail: 'Unsupported sample_rate_hz 99999' }), { status: 422 })
  });
  await assert.rejects(
    () => failingProvider.synthesize({ text: 'Hello' }),
    err => err.code === 'TTS_PROVIDER_FAILED' && err.status === 422 && /Unsupported sample_rate_hz 99999/.test(err.message) && err.endpoint === 'https://abc.invocation.api.nvcf.nvidia.com/v1/audio/synthesize'
  );

  // 3. Network failure rejects with TTS_PROVIDER_FAILED and cause detail.
  const offlineProvider = new TTSProvider({
    settings: { ...DEFAULT_SETTINGS, ttsProvider: 'nvidia-nim', ttsEndpoint: 'https://abc.invocation.api.nvcf.nvidia.com/v1/audio/synthesize' },
    fetchImpl: async () => { throw new TypeError('fetch failed', { cause: new Error('ENOTFOUND') }); }
  });
  await assert.rejects(
    () => offlineProvider.synthesize({ text: 'Hello' }),
    err => err.code === 'TTS_PROVIDER_FAILED' && /ENOTFOUND/.test(err.message)
  );

  // 4. Strips emojis/markdown, supports NVIDIA_API_KEY + Bearer prefix trimming, and recovers from empty-voice 422 via list_voices.
  const recoveryCalls = [];
  const recoverProvider = new TTSProvider({
    settings: { ...DEFAULT_SETTINGS, ttsProvider: 'nvidia-nim', ttsEndpoint: 'https://877104f7-e885-42b9-8de8-f6e4c6303969.invocation.api.nvcf.nvidia.com/v1/audio/synthesize', ttsVoice: '' },
    env: { NVIDIA_API_KEY: 'Bearer nvapi-clean-key' },
    fetchImpl: async (url, options) => {
      recoveryCalls.push({ url: String(url), method: options.method, headers: options.headers, voice: options.body?.get?.('voice'), text: options.body?.get?.('text') });
      if (String(url).endsWith('/v1/audio/list_voices')) {
        return new Response(JSON.stringify({ 'en-US': { voices: ['Magpie-Multilingual.EN-US.Aria'] } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (options.body.get('voice') === '') {
        return new Response(JSON.stringify({ detail: 'voice must not be empty' }), { status: 422 });
      }
      return new Response(wavSilence(44100), { status: 200 });
    }
  });
  const recovered = await recoverProvider.synthesize({ text: 'Stop teasing me~ **seriously** 😏' });
  assert.equal(recovered.audio.subarray(0, 4).toString(), 'OggS');
  assert.equal(recoveryCalls.length, 3);
  assert.equal(recoveryCalls[0].headers.authorization, 'Bearer nvapi-clean-key');
  assert.equal(recoveryCalls[0].text, 'Stop teasing me seriously');
  assert.equal(recoveryCalls[2].voice, 'Magpie-Multilingual.EN-US.Aria');
});

test('TTSProvider emits structured TTS console logs and parses NVIDIA list_voices catalogs', async () => {
  const { formatPrettyLog } = await import('../apps/server/lib/logger.mjs');
  const prettyLine = formatPrettyLog({
    tag: 'TTS',
    title: 'Synthesized WhatsApp voice note audio',
    fields: { provider: 'nvidia-nim', voice: 'Magpie-Multilingual.EN-US.Aria' },
    color: false
  });
  assert.match(prettyLine, /\[TTS\s+\] Synthesized WhatsApp voice note audio/);

  const events = [];
  const fakeLogger = {
    info: (tag, title, fields) => events.push({ level: 'info', tag, title, fields }),
    warn: (tag, title, fields) => events.push({ level: 'warn', tag, title, fields })
  };

  let fetchCalls = 0;
  const provider = new TTSProvider({
    settings: {
      ...common,
      ttsProvider: 'nvidia-nim',
      ttsEndpoint: 'https://tts-log-test.invocation.api.nvcf.nvidia.com/v1/audio/synthesize',
      ttsVoice: ''
    },
    env: { NVIDIA_API_KEY: 'nvapi-logger-test' },
    logger: fakeLogger,
    fetchImpl: async url => {
      fetchCalls += 1;
      if (String(url).endsWith('/v1/audio/list_voices')) {
        return new Response(JSON.stringify({ 'es-ES': { voices: ['Magpie-Multilingual.ES-ES.Daria'] }, 'en-US': { voices: ['Magpie-Multilingual.EN-US.Aria'] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(wavSilence(44100), { status: 200 });
    }
  });

  const voices = await provider.listVoices();
  assert.equal(voices[0], 'Magpie-Multilingual.EN-US.Aria');
  assert.equal(voices.includes('Magpie-Multilingual.ES-ES.Daria'), true);
  // Cached second call should not hit fetch again.
  const cachedVoices = await provider.listVoices();
  assert.deepEqual(cachedVoices, voices);
  assert.equal(fetchCalls, 1);

  await provider.synthesize({ text: 'Testing console TTS logs.', emotion: 'Happy' });
  assert.equal(events.some(e => e.tag === 'TTS' && e.title === 'Sending TTS synthesis request' && e.fields.provider === 'nvidia-nim'), true);
  assert.equal(events.some(e => e.tag === 'TTS' && e.title === 'Synthesized WhatsApp voice note audio' && e.fields.sourceFormat === 'wav'), true);
});
