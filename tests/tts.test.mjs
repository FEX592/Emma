import test from 'node:test';
import assert from 'node:assert/strict';
import { TTSProvider } from '../apps/agent/tts.mjs';
import { validateProposal } from '../apps/agent/engine.mjs';
import { guardOutboundText } from '../apps/agent/outbound-guard.mjs';
import { DEFAULT_SETTINGS, validateSettings } from '../apps/server/lib/settings.mjs';

function wavSilence() {
  const samples = Buffer.alloc(22050 * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(22050, 24); header.writeUInt32LE(44100, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

const common = { ...DEFAULT_SETTINGS, voiceEnabled: true, ttsEndpoint: 'https://tts.example/v1', requestTimeoutMs: 5000 };

test('TTS settings validate both adapters and reject endpoint credentials', () => {
  assert.equal(validateSettings({ ...common, ttsProvider: 'nvidia-nim' }).ttsProvider, 'nvidia-nim');
  assert.throws(() => validateSettings({ ...common, ttsEndpoint: 'https://user:pass@tts.example/v1' }), /no credentials/);
  assert.throws(() => validateSettings({ ...common, ttsProvider: 'unsupported' }), /NVIDIA NIM TTS/);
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

test('NVIDIA NIM uses native multipart API and only requests an emotion voice exposed by list_voices', async () => {
  const calls = [];
  const provider = new TTSProvider({
    settings: { ...common, ttsProvider: 'nvidia-nim', ttsEndpoint: 'https://example-function-id.invocation.api.nvcf.nvidia.com', ttsVoice: 'Magpie-Multilingual.EN-US.Aria', ttsLanguage: 'en-US' },
    env: { TTS_API_KEY: 'nvidia-test-key' },
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith('/v1/audio/list_voices')) return Response.json({ 'en-US': { voices: ['Magpie-Multilingual.EN-US.Aria', 'Magpie-Multilingual.EN-US.Aria.Happy'] } });
      return new Response(wavSilence(), { status: 200 });
    }
  });
  const result = await provider.synthesize({ text: '[happy]Glad to help.[/happy]', emotion: 'Happy' });
  assert.equal(calls[0].url, 'https://example-function-id.invocation.api.nvcf.nvidia.com/v1/audio/list_voices');
  assert.equal(calls[0].options.headers.authorization, 'Bearer nvidia-test-key');
  assert.equal(calls[1].url, 'https://example-function-id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize');
  assert.equal(calls[1].options.headers.authorization, 'Bearer nvidia-test-key');
  assert.equal(calls[1].options.body.get('voice'), 'Magpie-Multilingual.EN-US.Aria.Happy');
  assert.equal(calls[1].options.body.get('text'), 'Glad to help.');
  assert.equal(result.audio.subarray(0, 4).toString(), 'OggS');
});

test('NVIDIA emotion falls back to neutral when the configured service does not advertise a style', async () => {
  let posted;
  const provider = new TTSProvider({
    settings: { ...common, ttsProvider: 'nvidia-nim', ttsEndpoint: 'http://nim.example:9000', ttsVoice: 'Magpie-Multilingual.EN-US.Aria' },
    env: {},
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('list_voices')) return Response.json({ 'en-US': { voices: ['Magpie-Multilingual.EN-US.Aria'] } });
      posted = options.body;
      return new Response(wavSilence(), { status: 200 });
    }
  });
  await provider.synthesize({ text: 'Hello.', emotion: 'Fearful' });
  assert.equal(posted.get('voice'), 'Magpie-Multilingual.EN-US.Aria');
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
