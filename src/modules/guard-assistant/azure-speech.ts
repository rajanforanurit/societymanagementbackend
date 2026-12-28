import {
  ResultReason,
  SpeechConfig,
  SpeechSynthesisOutputFormat,
  SpeechSynthesizer,
} from 'microsoft-cognitiveservices-speech-sdk';

const defaultVoice = 'en-US-Ethan:MAI-Voice-2';

// The Guard app waits five seconds for a base64 MP3, then uses device speech.
export async function azureSpeech(text: string): Promise<string | null> {
  const url = process.env.HLGAI_TTS_MODEL_URL?.trim();
  const key = process.env.HLGAI_TTS_MODEL_API?.trim() || process.env.AZURE_SPEECH_KEY?.trim();
  if (!url || !key || !text.trim()) return null;

  let synthesizer: SpeechSynthesizer | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) return null;
    const model = process.env.HLGAI_TTS_MODEL?.trim();
    const config = SpeechConfig.fromEndpoint(endpoint, key);
    config.speechSynthesisVoiceName = !model || /^mai-voice-2$/i.test(model) ? defaultVoice : model;
    config.speechSynthesisOutputFormat = SpeechSynthesisOutputFormat.Audio24Khz48KBitRateMonoMp3;
    const client = new SpeechSynthesizer(config, null);
    synthesizer = client;
    return await new Promise<string | null>((resolve) => {
      timer = setTimeout(() => resolve(null), 4200);
      client.speakTextAsync(
        text,
        (result) => {
          if (result.reason !== ResultReason.SynthesizingAudioCompleted || !result.audioData?.byteLength) {
            resolve(null);
            return;
          }
          resolve(Buffer.from(result.audioData).toString('base64'));
        },
        () => resolve(null),
      );
    });
  } catch {
    // Never expose provider errors, keys or the spoken prompt to the client or logs.
    return null;
  } finally {
    clearTimeout(timer);
    synthesizer?.close(undefined, () => undefined);
  }
}
