import 'dotenv/config';
import { route, extract } from '../src/modules/guard-assistant/language';
import { speech, transcribe } from '../src/modules/guard-assistant/providers';
import { readFileSync } from 'node:fs';

async function main() {
  // Never accidentally test the local demo providers.
  process.env.GUARD_STT_PROVIDER = 'azure';
  process.env.GUARD_TTS_PROVIDER = 'azure';
  process.env.GUARD_LLM_PROVIDER = 'azure';
  const required = [
    'HLGAI_LLM_API_KEY',
    'HLGAI_LLM_MODEL',
    'HLGAI_LLM_URL',
    'HLGAI_MODEL_URL',
    'HLGAI_MODEL_API',
    'HLGAI_MODEL',
    'HLGAI_TTS_MODEL_URL',
  ];
  if (!process.env.AZURE_SPEECH_KEY?.trim()) required.push('HLGAI_TTS_MODEL_API');
  const missing = required.filter((k) => !process.env[k]?.trim());
  if (missing.length) throw new Error('Missing ' + missing.join(', '));

  let failed = false;
  const sample = 'Zomato delivery for flat 302';
  const action = await route(sample);
  const fields = action === 'delivery' ? await extract(action, sample, '') : null;
  const ok = fields?.flat === '302' && fields.company === 'Zomato';
  console.log('LLM routing and extraction', ok ? 'passed' : 'failed');
  if (!ok) failed = true;
  for (const [language, text] of [
    ['English', 'Which tower?'],
    ['Hindi', 'कौन सा टावर है?'],
  ]) {
    const audio = await speech(text);
    const bytes = audio ? Buffer.from(audio, 'base64') : Buffer.alloc(0);
    const mp3 =
      bytes.length > 3 && (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 255 && (bytes[1] & 224) === 224));
    console.log(language, 'TTS', mp3 ? 'MP3 received' : 'failed');
    if (!mp3) failed = true;
  }
  if (process.argv[2]) {
    const transcript = await transcribe(readFileSync(process.argv[2]));
    console.log('STT', transcript ? 'Transcript received' : 'No clear speech');
    if (!transcript) failed = true;
  } else {
    console.log('STT skipped. Pass a synthetic WAV file as the first argument to test transcription.');
    failed = true;
  }
  if (failed) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error.message?.startsWith('Missing ') ? error.message : 'Azure speech test failed');
  process.exitCode = 1;
});
