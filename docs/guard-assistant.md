# Guard voice assistant

The Guard home microphone opens a Hindi or English conversation. The app records up to 30 seconds per turn. The server accepts WAV, sends the clip to the configured speech provider, routes the transcript with Azure OpenAI by default, and requests only the selected action's fields. Neither model can invoke services directly.

## Provider configuration

Keep provider credentials in the backend environment. Restart the server after changing configuration.

| Variable | Behaviour |
| --- | --- |
| GUARD_STT_PROVIDER | Use `elevenlabs` for ElevenLabs Scribe v1. Unset for the deployed Habito model. |
| HLGAI_MODEL_URL, HLGAI_MODEL_API, HLGAI_MODEL | HTTPS multipart endpoint, subscription key and model name for Habito STT |
| HLGAI_TTS_MODEL_URL | HTTPS Azure Speech resource endpoint supplied by Rajan |
| HLGAI_TTS_MODEL_API | Speech subscription key. Also accepts AZURE_SPEECH_KEY when the HLGAI key is absent. |
| HLGAI_TTS_MODEL | Full voice name, default `en-US-Ethan:MAI-Voice-2`. The short model name `MAI-Voice-2` selects this voice too. |
| GUARD_TTS_PROVIDER | Leave unset for Azure. Set to `elevenlabs` only for the alternate provider. |
| HLGAI_LLM_URL | HTTPS Azure OpenAI resource root, /openai/v1 base or full chat/completions URL. Include the api-version query for legacy deployment URLs. |
| HLGAI_LLM_API_KEY | Azure OpenAI key sent as api-key |
| HLGAI_LLM_MODEL | Deployment name for a Chat Completions model supporting JSON mode and max_completion_tokens |
| GUARD_LLM_PROVIDER | Leave unset for Azure. Set to `groq` only for the alternate provider. |
| GROQ_API_KEY | Only for the Groq override. Groq chat completions using `openai/gpt-oss-120b` |
| ELEVENLABS_API_KEY | Only needed for explicit ElevenLabs overrides |
| ELEVENLABS_VOICE_ID | Optional voice override |

Leave all three provider overrides unset for Azure. The separate USB demo can still use ElevenLabs and Groq. Failed synthesis returns null so the client can use device speech. No automatic cross-provider retry occurs.

Run `node --import tsx scripts/test-guard-azure.ts /path/to/sample.wav` in an environment with the Azure settings. Use a short single-speaker synthetic recording. This checks delivery routing and field extraction, English and Hindi MP3 responses and STT without logging audio or transcripts. Verify pronunciation on a device before rollout. For the currently selected STT provider alone use `node --import tsx scripts/test-guard-speech.ts /path/to/sample.wav`.

## HTTP contract

All routes are under `/api/v1/guard/assistant` and require an authenticated guard. Scope includes the current society, user and assigned gate.

- POST /turn accepts multipart with audio, language (hi or en), and the id and revision returned by the previous turn. Omit id and revision for the first turn. For keyboard input send JSON with command answer and value. For a field correction use edit, field and value. Use confirm only after reviewing a confirm response.
- POST /speech accepts language and, after the greeting, id and revision. It speaks only the server's current prompt. Audio is returned as base64 MP3 or null.
- GET /:id retrieves a draft or checks the result of an interrupted submission.
- DELETE /:id discards an unsubmitted conversation.

An atomic revision check claims each confirmed draft. Registration uses the same MongoDB ID as the session, so replays cannot create another record for that session. An uncertain submission should be checked in gate activity before starting a separate registration. A saved record alone cannot guarantee that a notification reached a resident.

## Testing

Run `npm run typecheck` and `npm test`. For manual testing use fictional names and numbers. Check a duplicate flat number, an incorrect phone, a returning courier, changing the destination after a summary, cancellation, permission denial and loss of connectivity. Verify that QR requests open the scanner flow. Say a six-digit visitor pass or worker code one digit at a time. Check the preview and confirm by voice or button. Use changeCode to discard the preview. Pass use creates an approved visitor, with physical entry still separate. Verified workers with entry codes use check-in and check-out. Attendance by voice is for an exact unique roster match today. Other cases use the roster. Visitor registration requires a camera photo. Registration does not record entry.

Delivery supports Blinkit, Zepto, Swiggy, Zomato, Amazon, Flipkart, Myntra, Meesho, Blue Dart, DTDC and India Post. Other requires the actual company name. The registry in companies.ts mirrors the default categories on the Guard form.

Run `node --import tsx --import ./tests/test-env.ts --test tests/guard-assistant.local.ts` against a local mongod for isolated registration, invitation and attendance tests. The tests create and dispose of a unique local database.

Spoken codes go to the speech provider. The verification flow parses digits on the server, keeps only a record reference and keyed proof in the temporary session, and revalidates on confirmation. Use manual entry if speaking a code would disclose it to bystanders.

The backend holds uploaded audio in memory only. Transcripts and speech prompts can contain personal information and are processed by external providers. Check account retention and regional settings before live use. Drafts expire after five minutes of inactivity. Execution records in the assistant collection expire after thirty minutes. Ordinary registration records follow their normal lifecycle.
