import assert from 'node:assert/strict';
import test from 'node:test';
import { cancel, extract, flatAnswer, numberWords, yes } from '../src/modules/guard-assistant/language';
import { merge, payload, Draft } from '../src/modules/guard-assistant/draft';
import { transcribe, speech } from '../src/modules/guard-assistant/providers';

test('spoken mobile digits and strict confirmation', () => {
  assert.equal(numberWords('double nine आठ सात six 5 ४ तीन दो एक'), '9987654321');
  assert.equal(numberWords('B 302'), '');
  for (const phrase of [
    'हाँ भेज दो।',
    'yes, bhej do',
    'Yes भेज दो!',
    'येस, भेज दो',
    'यस bhej do',
    'haan bhej do',
    'yes send it',
  ])
    assert.equal(yes(phrase), true, phrase);
  for (const phrase of ['yes, bhej do nahi', 'yes but flat 310', 'yes, मत भेजो', 'no, send it', 'yes, bhej do 303'])
    assert.equal(yes(phrase), false, phrase);
  for (const s of ['yes but change 302', 'no', 'haan nahi', 'approve everyone', 'नहीं भेजो']) assert.equal(yes(s), false);
  assert.ok(cancel('cancel karo'));
});
test('corrections invalidate dependent lookups and photos', () => {
  const d: Draft = {
    action: 'delivery',
    language: 'hi',
    question: '',
    message: '',
    status: 'input',
    data: { company: 'Zomato', type: 'FOOD', mobile: '9876543210', name: 'Ravi', photo: 'x' },
    flatId: 'old',
    inferredName: true,
  };
  merge(d, { mobile: '9876543211', flat: '310', company: 'Amazon' });
  assert.deepEqual(d.data, { company: 'Amazon', flat: '310', mobile: '9876543211' });
  assert.equal(d.flatId, undefined);
  assert.throws(() => payload(d));
});
test('STT sends Rajan’s exact multipart contract and rejects mixed speakers', async (t) => {
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  Object.assign(process.env, {
    GUARD_STT_PROVIDER: 'azure',
    HLGAI_MODEL_URL: 'https://example.invalid',
    HLGAI_MODEL_API: 'test',
    HLGAI_MODEL: 'sample',
  });
  let mixed = false;
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const body = init.body as FormData;
    assert.equal((init.headers as Record<string, string>)['Ocp-Apim-Subscription-Key'], 'test');
    assert.equal((body.get('audio') as Blob).type, 'audio/wav');
    assert.deepEqual(JSON.parse(String(body.get('definition'))), {
      enhancedMode: {
        enabled: true,
        model: 'sample',
        modelOptions: { timestamps: 'word', transcribeStyle: 'verbatim' },
      },
      diarization: { enabled: true },
    });
    return Response.json({
      combinedPhrases: [{ text: 'B 302' }],
      phrases: [
        { speaker: 0, text: 'B' },
        { speaker: mixed ? 1 : 0, text: '302' },
      ],
    });
  });
  assert.equal(await transcribe(Buffer.alloc(5)), 'B 302');
  mixed = true;
  assert.equal(await transcribe(Buffer.alloc(5)), '');
});
test('rejects fabricated mobile and unexpected fields', async (t) => {
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  process.env.GUARD_LLM_PROVIDER = 'groq';
  process.env.GROQ_API_KEY = 'mock';
  const changes = [
    { field: 'mobile', value: '9876543210', evidence: '123' },
    { field: 'name', value: 'Invented', evidence: 'missing' },
  ];
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify({ changes, switchTask: false }) } }] }),
  );
  assert.deepEqual(await extract('delivery', 'number 123', ''), { mobile: '123' });
  changes.push({ field: 'flatId', value: 'id', evidence: 'id' });
  await assert.rejects(extract('delivery', 'id', ''), { code: 'INVALID_EXTRACTION' });
  delete process.env.ELEVENLABS_API_KEY;
  delete process.env.HLGAI_TTS_MODEL_URL;
  assert.equal(await speech('test'), null);
});
test('tower and phone follow-ups are parsed without a provider', async () => {
  for (const text of ['B tower.', 'बी टावर।', 'Tower B', 'बी में'])
    assert.deepEqual(await extract('delivery', text, 'tower'), { tower: 'B' });
  assert.deepEqual(await extract('visitor', 'नौ आठ सात छह पांच चार तीन दो एक शून्य।', 'mobile'), { mobile: '9876543210' });
});

import { companyChoice, companies } from '../src/modules/guard-assistant/companies';
import { spokenDigits, verificationIntent, direction } from '../src/modules/guard-assistant/verification';

test('all form companies and custom courier handling', async () => {
  assert.equal(Object.keys(companies).length, 11);
  for (const [company, type] of Object.entries(companies)) {
    assert.deepEqual(companyChoice(company.toLowerCase()), { company, brand: company, type });
    assert.equal((await extract('delivery', company, 'company'))?.company, company);
  }
  assert.equal(companyChoice('ब्लू डार्ट').company, 'Blue Dart');
  assert.equal(companyChoice('D.T.D.C.').company, 'DTDC');
  assert.equal(companyChoice('IndiaPost').type, 'COURIER');
  assert.equal(companyChoice('Other').company, undefined);
  assert.deepEqual(companyChoice('Local Express'), { brand: 'Other', company: 'Local Express', type: 'OTHER' });
});
test('spoken verification is exact, preserves zero and keeps corrections out', () => {
  assert.equal(spokenDigits('पास कोड शून्य एक दो तीन चार पाँच'), '012345');
  assert.equal(spokenDigits('worker code double zero five six three four'), '005634');
  assert.equal(spokenDigits('OTP १२३ ४५६'), '123456');
  assert.equal(spokenDigits('pass 123456 नहीं 123457'), '');
  assert.equal(spokenDigits('code 1234567'), '1234567');
  assert.equal(verificationIntent('daily help check out 123456'), 'help');
  assert.equal(verificationIntent('visitor pass 123456'), 'pass');
  assert.equal(direction('चेक आउट करो'), 'out');
  assert.equal(direction('check in'), 'in');
});

test('spoken room answers handle Hindi hundreds without changing phone or pass parsing', async () => {
  for (const text of [
    'ek soo pach room number',
    'एक सौ पाँच रूम नंबर।',
    'room number १०५',
    'एक सौ पांच',
    'one hundred and five',
    '1 सौ 5',
    '105',
  ]) {
    assert.deepEqual(await extract('delivery', text, 'flat'), { flat: '105' });
  }
  assert.equal(flatAnswer('तीन सौ दो'), '302');
  assert.equal(flatAnswer('room 0105'), '0105');
  for (const text of ['A-105', '105 nahi 106', '105 or 305', '1-105', 'tower A 105'])
    assert.equal(flatAnswer(text), '');
  assert.equal(numberWords('ek soo pach'), '');
});
