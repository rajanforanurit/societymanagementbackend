import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { transcribe } from '../src/modules/guard-assistant/providers';

async function main() {
  const missing = (
    process.env.GUARD_STT_PROVIDER === 'elevenlabs'
      ? ['ELEVENLABS_API_KEY']
      : ['HLGAI_MODEL_URL', 'HLGAI_MODEL_API', 'HLGAI_MODEL']
  ).filter((k) => !process.env[k]);
  if (missing.length) throw new Error('Missing ' + missing.join(', '));
  const transcript = await transcribe(readFileSync(process.argv[2]));
  if (!transcript) throw new Error('No clear single-speaker transcript');
  console.log('Speech test succeeded. Characters:', transcript.length);
}
main().catch((e) => {
  console.error(e.code || e.message);
  process.exitCode = 1;
});
