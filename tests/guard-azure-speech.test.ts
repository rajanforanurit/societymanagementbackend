import assert from 'node:assert/strict';
import test from 'node:test';
import { PropertyId, ResultReason, SpeechSynthesizer } from 'microsoft-cognitiveservices-speech-sdk';
import { speech } from '../src/modules/guard-assistant/providers';

test('Azure uses the configured resource and MAI voice, returning MP3 to Flutter without writing files', async (t) => {
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  delete process.env.GUARD_TTS_PROVIDER;
  Object.assign(process.env, {
    HLGAI_TTS_MODEL_URL: 'https://example.invalid/',
    HLGAI_TTS_MODEL_API: 'mock-key',
    HLGAI_TTS_MODEL: 'MAI-Voice-2',
    ELEVENLABS_API_KEY: 'unused',
  });
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected provider');
  });
  const close = t.mock.method(SpeechSynthesizer.prototype, 'close');
  const bytes = Uint8Array.from([255, 243, 20, 1]);
  const calls: string[][] = [];
  t.mock.method(
    SpeechSynthesizer.prototype,
    'speakTextAsync',
    function (this: SpeechSynthesizer, text: string, complete: Function, fail: Function) {
      const get = (id: PropertyId) => this.properties.getProperty(id);
      calls.push([
        get(PropertyId.SpeechServiceConnection_Endpoint),
        get(PropertyId.SpeechServiceConnection_SynthVoice),
        get(PropertyId.SpeechServiceConnection_SynthOutputFormat),
        text,
      ]);
      if (text === 'cancel') return complete({ reason: ResultReason.Canceled });
      if (text === 'error') return fail('private error');
      if (text === 'throw') throw Error('private error');
      complete({ reason: ResultReason.SynthesizingAudioCompleted, audioData: bytes.buffer });
    },
  );
  const expected = Buffer.from(bytes).toString('base64');
  assert.equal(await speech('कौन सा टावर है?'), expected);
  assert.deepEqual(calls[0], [
    'https://example.invalid/',
    'en-US-Ethan:MAI-Voice-2',
    'Audio24Khz48KBitRateMonoMp3',
    'कौन सा टावर है?',
  ]);
  process.env.HLGAI_TTS_MODEL = 'en-US-Other:MAI-Voice-2';
  assert.equal(await speech('Which tower?'), expected);
  assert.equal(calls[1][1], process.env.HLGAI_TTS_MODEL);
  for (const input of ['cancel', 'error', 'throw']) assert.equal(await speech(input), null);
  assert.equal(close.mock.callCount(), 5);
  process.env.HLGAI_TTS_MODEL_URL = 'http://example.invalid/';
  assert.equal(await speech('invalid endpoint'), null);
  assert.equal(network.mock.callCount(), 0);
});
