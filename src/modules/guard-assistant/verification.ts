import { ApiError } from '../../common/utils/apiError';
import { hmac, safeEqual } from '../../common/utils/crypto';
import { DomesticHelp } from '../domestic-help/domestic.model';
import { domesticService } from '../domestic-help/domestic.service';
import { VisitorInvitation } from '../visitors/visitor.model';
import { visitorService } from '../visitors/visitor.service';
import { Draft, t } from './draft';
import { clean, numberWords } from './language';

type Actor = { societyId: string; userId: string; gateId?: string };

// Only accept a single uninterrupted digit sequence, never a substring of a longer number.
export function spokenDigits(text: string) {
  const tokens = text.toLowerCase().match(/[\p{L}\p{M}]+|[0-9०-९]+/gu) ?? [];
  const runs: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (numberWords(token) || ['double', 'triple', 'डबल', 'ट्रिपल'].includes(token)) current.push(token);
    else if (current.length) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length) runs.push(current);
  return runs.length === 1 ? numberWords(runs[0].join(' ')) : '';
}
export function direction(text: string) {
  const out = /check[ -]?out|चेक\s*आउट|निकास|बाहर|जा रह|चली गई|चला गया|\b(exit|bahar|ja raha|ja rahi)\b/i.test(text);
  const inside = /check[ -]?in\b|चेक\s*इन|अंदर|आया|आई है|\b(andar|aaya|aayi|arrived)\b/i.test(text);
  return out === inside ? undefined : out ? 'out' : 'in';
}
export function verificationIntent(text: string) {
  const worker =
    /daily\s*help|domestic|worker|डेली हेल्प|कामवाली|काम वाली|कुक|ड्राइवर|\b(cook|cleaner|driver|gardener|nanny|maid)\b/i.test(
      text,
    );
  const pass = /\b(pass|otp|qr|passcode)\b|ओटीपी|ओ टी पी|क्यू\s*आर|पास कोड|पास चेक|पास जाँच|गेट पास|विजिटर पास/i.test(text);
  const code = spokenDigits(text);
  if (/maid|कामवाली|काम वाली|मेड/i.test(text) && !/code|कोड|check[ -]?out|चेक आउट/i.test(text) && code.length !== 6)
    return 'attendance';
  if (worker && (direction(text) || code.length === 6 || /code|कोड|verify|वेरिफ/i.test(text))) return 'help';
  if (pass && !/without (?:a )?pass|no pass|पास नहीं|pass nahi/i.test(text)) return 'pass';
  if (code.length === 6 || /(?:^|[^0-9०-९])[0-9०-९]{6}(?:$|[^0-9०-९])/.test(text)) return worker ? 'help' : 'pass';
  return undefined;
}
export function requestCode(d: Draft, reason = '') {
  delete d.verification;
  delete d.label;
  delete d.pending;
  d.data = {};
  const pass = d.action === 'pass';
  const prompt = pass
    ? t(d, 'Say the six-digit visitor pass, one digit at a time.', 'विज़िटर पास के छह अंक एक-एक करके बोलें।')
    : t(d, 'Say the worker’s six-digit entry code, one digit at a time.', 'कर्मचारी के एंट्री कोड के छह अंक एक-एक करके बोलें।');
  d.status = 'input';
  d.question = 'code';
  d.message = [reason, prompt].filter(Boolean).join(' ');
}
export function verificationError(d: Draft, error: unknown) {
  if (!(error instanceof ApiError) || ![400, 403, 404, 409].includes(error.status)) throw error;
  const reason =
    error.code === 'PASS_EXPIRED'
      ? t(d, 'This pass has expired.', 'पास की अवधि समाप्त हो गई है।')
      : error.code === 'PASS_EXHAUSTED'
        ? t(d, 'This pass has already been used.', 'पास का इस्तेमाल हो चुका है।')
        : error.code === 'PASS_CANCELLED'
          ? t(d, 'This pass was cancelled.', 'पास रद्द हो गया है।')
          : error.code === 'PREAPPROVAL_DISABLED'
            ? t(d, 'Passes are disabled here.', 'यहाँ पास की अनुमति नहीं है।')
            : error.code === 'ALREADY_CHECKED_IN'
              ? t(d, 'Already checked in.', 'चेक इन पहले ही हो चुका है।')
              : error.code === 'NOT_CHECKED_IN'
                ? t(d, 'This worker is not checked in.', 'कर्मचारी अभी अंदर नहीं है।')
                : t(d, 'Code invalid, unavailable or no longer valid.', 'कोड गलत है या अभी मान्य नहीं है।');
  requestCode(d, reason);
  if ((d.attempts ?? 0) >= 3 || error.code === 'PREAPPROVAL_DISABLED') {
    d.status = 'handoff';
    d.message = reason;
  }
}
const proof = (id: string, code: string) => hmac('guard-assistant:' + id + ':' + code);
export async function readVerification(d: Draft, actor: Actor, text: string) {
  const pass = d.action === 'pass';
  if (pass && /\bqr\b|क्यू\s*आर|स्कैन|scan/i.test(text)) {
    requestCode(d);
    d.status = 'handoff';
    d.message = t(d, 'Open the QR scanner to verify this pass.', 'पास जाँचने के लिए क्यू आर स्कैनर खोलें।');
    return;
  }
  const code = spokenDigits(text);
  if (!pass) d.operation = direction(text) ?? d.operation;
  if (!/^\d{6}$/.test(code)) {
    requestCode(d, code ? t(d, 'Exactly six digits are required.', 'ठीक छह अंक चाहिए।') : '');
    return;
  }
  requestCode(d);
  d.attempts = (d.attempts ?? 0) + 1;
  try {
    if (pass) {
      const inv = await visitorService.previewPass(actor, { code });
      const id = String(inv._id);
      d.verification = { id, proof: proof(id, code) };
      d.data.name = inv.visitorName;
      d.label = inv.flatLabel;
      const summary = [d.data.name, d.label].filter(Boolean).join(', ');
      d.message = summary + t(d, '. Use this pass? Say yes to confirm.', '. इस पास का इस्तेमाल करें? हाँ बोलें।');
    } else {
      const worker = await domesticService.guardFind(actor.societyId, code);
      const operation = worker.checkedIn ? 'out' : 'in';
      if (d.operation && d.operation !== operation)
        throw ApiError.conflict('Worker status changed', worker.checkedIn ? 'ALREADY_CHECKED_IN' : 'NOT_CHECKED_IN');
      d.operation = operation;
      d.verification = {
        id: worker.id,
        proof: proof(worker.id, code),
        role: worker.helpTypeLabel,
        inside: worker.checkedIn,
      };
      d.data.name = worker.name;
      d.message =
        worker.name +
        (worker.checkedIn
          ? t(d, ' is inside. Check out? Say yes to confirm.', ' अंदर हैं। चेक आउट करूँ? हाँ बोलें।')
          : t(d, ' is verified. Check in? Say yes to confirm.', ' की पहचान हो गई। चेक इन करूँ? हाँ बोलें।'));
    }
    d.status = 'confirm';
    d.question = '';
  } catch (e) {
    verificationError(d, e);
  }
}

export function verificationConsent(d: Draft, text: string) {
  const phrase = clean(text).replace(/^(yes|हाँ|हां|haan|यस|येस)/u, '');
  if (d.action === 'pass') return ['verifypass', 'verify', 'पासजाँचो', 'पासवेरिफाईकरो'].includes(phrase);
  return (
    d.operation === 'out'
      ? ['checkout', 'checkoutkaro', 'चेकआउट', 'चेकआउटकरो']
      : ['checkin', 'checkinkaro', 'चेकइन', 'चेकइनकरो']
  ).includes(phrase);
}

// Re-fetch the same record at confirmation. No raw code in the conversation or TTS.
export async function commitVerification(d: Draft, actor: Actor, recordId: string) {
  const v = d.verification;
  if (!v) throw ApiError.conflict('Repeat verification');
  const filter = { _id: v.id, societyId: actor.societyId };
  const pass = d.action === 'pass';
  const current = pass ? await VisitorInvitation.findOne(filter) : await DomesticHelp.findOne(filter);
  if (!current?.code || !safeEqual(v.proof, proof(v.id, current.code))) throw ApiError.conflict('Code changed');
  if (pass) {
    if (current.visitorName !== d.data.name || current.flatLabel !== d.label) throw ApiError.conflict('Pass changed');
    await visitorService.verifyPass(actor, { code: current.code }, { invitationId: v.id, recordId });
    d.result = 'PASS_VERIFIED';
    d.message = t(d, 'Pass verified. Entry has not been recorded.', 'पास सत्यापित है। एंट्री अभी दर्ज नहीं हुई है।');
  } else {
    if (current.name !== d.data.name) throw ApiError.conflict('Worker changed');
    if (d.operation === 'out') await domesticService.checkOut(actor, current.code, v.id);
    else if (d.operation === 'in') await domesticService.checkIn(actor, current.code, v.id);
    else throw ApiError.conflict('Select a gate action');
    d.result = d.operation === 'out' ? 'CHECKED_OUT' : 'CHECKED_IN';
    d.message =
      d.operation === 'out'
        ? t(d, 'Check-out recorded.', 'चेक आउट दर्ज हो गया।')
        : t(d, 'Check-in recorded.', 'चेक इन दर्ज हो गया।');
    v.inside = d.operation === 'in';
  }
  d.status = 'done';
  d.question = '';
}
