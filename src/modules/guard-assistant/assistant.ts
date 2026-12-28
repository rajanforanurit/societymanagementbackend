import {
  commitVerification,
  readVerification,
  requestCode,
  verificationConsent,
  verificationError,
  verificationIntent,
  spokenDigits,
} from './verification';
import { Request } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { ModuleRouter } from '../../common/openapi/router';
import { ok } from '../../common/responses/respond';
import { ApiError } from '../../common/utils/apiError';
import { idParam, objectId } from '../../common/validators/common';
import { deliveryService } from '../delivery/delivery.service';
import { Delivery } from '../delivery/delivery.model';
import { visitorService } from '../visitors/visitor.service';
import { Visitor } from '../visitors/visitor.model';
import { domesticService } from '../domestic-help/domestic.service';
import { checkedFields, Draft, ask, merge, payload, t, validateDraft } from './draft';
import { cancel, clean, extract, fields, route, yes } from './language';
import { speech, transcribe } from './providers';

const schema = new mongoose.Schema(
  {
    societyId: String,
    userId: String,
    gateId: String,
    revision: Number,
    draft: mongoose.Schema.Types.Mixed,
    expiresAt: { type: Date, expires: 0 },
  },
  { versionKey: false },
);
const Session = mongoose.model('GuardAssistantSession', schema);
let ttl: Promise<unknown> | undefined;
const owner = (r: Request) => ({
  societyId: String(r.auth.societyId!),
  userId: String(r.auth.userId),
  gateId: r.auth.gateId ? String(r.auth.gateId) : undefined,
});
const expiry = (minutes = 5) => new Date(Date.now() + minutes * 60000);
const metadata = z.object({
  language: z.enum(['hi', 'en']),
  id: objectId.optional(),
  revision: z.coerce.number().int().nonnegative().optional(),
});
const turn = metadata
  .extend({
    command: z.enum(['confirm', 'edit', 'answer', 'audio', 'changeCode']).default('audio'),
    field: fields.or(z.literal('photo')).optional(),
    value: z.string().trim().max(500).optional(),
  })
  .strict();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: 1050000, fields: 6, fieldSize: 2048 },
}).single('audio');
const limiter = rateLimit({ windowMs: 60000, limit: 90, standardHeaders: true, legacyHeaders: false });
const scope = (req: Request, id: string) => ({
  ...owner(req),
  gateId: owner(req).gateId ?? null,
  _id: id,
  expiresAt: { $gt: new Date() },
});
function check(req: Request, d: Draft) {
  const feature =
    d.action === 'delivery' ? 'delivery' : ['attendance', 'help'].includes(d.action) ? 'domesticHelp' : null;
  if (feature && req.auth.features[feature] === false) throw ApiError.forbidden('Feature disabled');
}
async function load(req: Request, id: string) {
  const doc = await Session.findOne(scope(req, id));
  if (!doc) throw ApiError.notFound('Conversation expired. Start again.');
  check(req, doc.draft);
  return doc;
}
type Doc = InstanceType<typeof Session>;
function view(doc: Doc) {
  const d: Draft = doc.draft;
  return {
    id: String(doc._id),
    revision: doc.revision,
    status: d.status,
    action: d.action === 'unknown' ? '' : d.action,
    question: d.question,
    message: d.message,
    fields: checkedFields(d),
    destination: d.label,
    operation: d.operation,
    result: d.result,
  };
}
async function save(req: Request, doc: Doc, d: Draft) {
  const saved = await Session.findOneAndUpdate(
    { ...scope(req, String(doc._id)), revision: doc.revision },
    { $set: { draft: d, expiresAt: expiry(['done', 'executing'].includes(d.status) ? 30 : 5) }, $inc: { revision: 1 } },
    { returnDocument: 'after' },
  );
  if (!saved) throw ApiError.conflict('Conversation changed');
  return saved;
}
function finish(d: Draft, status: string) {
  d.status = 'done';
  d.result = status;
  d.question = '';
  d.message =
    status === 'PENDING_APPROVAL'
      ? t(
          d,
          'Request sent to ' + d.label + '. Waiting for resident approval.',
          d.label + ' के लिए अनुरोध भेज दिया गया है। निवासी की अनुमति का इंतज़ार है।',
        )
      : status === 'APPROVED'
        ? t(d, 'Approved. Entry has not been recorded.', 'अनुमति मिल गई। एंट्री अभी दर्ज नहीं हुई है।')
        : status === 'PRESENT'
          ? t(d, 'Attendance recorded.', 'हाज़िरी दर्ज हो गई।')
          : t(d, 'Registered. Check gate activity for the latest status.', 'दर्ज हो गया। गेट की सूची में स्थिति जाँचें।');
}
async function recover(req: Request, doc: Doc) {
  const d: Draft = doc.draft;
  if (d.status !== 'executing' || d.action === 'attendance' || d.action === 'help') return doc;
  const filter = { _id: doc._id, societyId: req.auth.societyId, createdBy: req.auth.userId };
  const record = d.action === 'delivery' ? await Delivery.findOne(filter) : await Visitor.findOne(filter);
  if (!record) return doc;
  if (d.action === 'pass') {
    d.status = 'done';
    d.result = 'PASS_VERIFIED';
    d.message = t(
      d,
      'Pass verified. Check gate activity for entry status.',
      'पास सत्यापित है। एंट्री की स्थिति गेट सूची में जाँचें।',
    );
  } else finish(d, record.status);
  return save(req, doc, d).catch(() => load(req, String(doc._id)));
}
async function execute(req: Request, doc: Doc, d: Draft) {
  if (d.status !== 'confirm') throw ApiError.conflict('Review the current request first');
  const actor = owner(req);
  const verifying = d.action === 'pass' || d.action === 'help';
  if (!verifying) {
    const snapshot = JSON.stringify([d.flatId, d.label, d.helpId, d.date, d.data, d.message]);
    await validateDraft(d, actor.societyId, actor.userId);
    if (d.status !== 'confirm' || snapshot !== JSON.stringify([d.flatId, d.label, d.helpId, d.date, d.data, d.message]))
      return save(req, doc, d);
  }
  d.status = 'executing';
  d.message = t(d, 'Checking registration…', 'स्थिति जाँच रहे हैं…');
  // Atomic claim before any business write. The session id doubles as the immutable record id.
  const claimed = await save(req, doc, d);
  try {
    if (verifying) await commitVerification(d, actor, String(doc._id));
    else if (d.action === 'attendance') {
      await domesticService.markMaidAttendance(actor, d.helpId!, d.date!);
      finish(d, 'PRESENT');
    } else {
      const input = { ...payload(d), _id: doc._id };
      const result =
        d.action === 'delivery'
          ? await deliveryService.register(actor, input)
          : await visitorService.register(actor, input);
      finish(d, result.status);
    }
    return await save(req, claimed, d);
  } catch (error) {
    const current = await load(req, String(doc._id));
    const recovered = await recover(req, current);
    if (recovered.draft.status !== 'executing') return recovered;
    if (verifying && error instanceof ApiError && [400, 403, 404, 409].includes(error.status)) {
      verificationError(d, error);
      return save(req, current, d);
    }
    d.status = 'executing';
    d.message = t(
      d,
      'Could not verify completion. Check gate activity before retrying.',
      'पुष्टि नहीं हुई। दोबारा भेजने से पहले गेट की सूची जाँचें।',
    );
    return save(req, current, d);
  }
}
export async function handleTurn(req: Request) {
  if (req.is('multipart/form-data'))
    await new Promise<void>((resolve, reject) =>
      upload(req, {} as any, (e) => (e ? reject(ApiError.badRequest('Invalid recording')) : resolve())),
    );
  const parsed = turn.safeParse(req.body);
  if (!parsed.success) throw ApiError.badRequest('Invalid assistant turn');
  const b = parsed.data;
  const actor = owner(req);
  ttl ??= Session.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((e) => {
    ttl = undefined;
    throw e;
  });
  await ttl;
  const doc = b.id
    ? await load(req, b.id)
    : await Session.create({
        ...actor,
        revision: 0,
        expiresAt: expiry(),
        draft: { language: b.language, status: 'input', action: 'unknown', data: {}, question: '', message: '' },
      });
  const d: Draft = doc.draft;
  if (d.status === 'executing' || d.status === 'done') return recover(req, doc);
  if (d.status === 'cancelled' || d.status === 'handoff' || (b.id && b.revision !== doc.revision)) return doc;
  if (b.command === 'confirm') return execute(req, doc, d);
  if (b.command === 'changeCode') {
    if (d.action !== 'pass' && d.action !== 'help') throw ApiError.badRequest();
    delete d.operation;
    requestCode(d);
    return save(req, doc, d);
  }
  if (b.command === 'edit') {
    if (d.action === 'pass' || d.action === 'help') throw ApiError.badRequest();
    if (!b.field || d.action === 'unknown' || (b.field === 'photo' && !objectId.safeParse(b.value).success))
      throw ApiError.badRequest();
    if (b.field !== 'photo' && (!Object.hasOwn(d.data, b.field) || (b.value?.length ?? 0) > 120))
      throw ApiError.badRequest();
    merge(d, { [b.field]: b.value });
  } else {
    let text = b.value || '';
    if (b.command === 'audio') {
      const wav = req.file?.buffer;
      if (
        !wav ||
        wav.length < 5000 ||
        wav.toString('ascii', 0, 4) !== 'RIFF' ||
        wav.toString('ascii', 8, 12) !== 'WAVE'
      )
        throw ApiError.badRequest('Expected WAV recording');
      text = await transcribe(wav);
    }
    if (!text || !clean(text)) {
      if (d.status === 'confirm') return doc;
      d.message = t(d, 'Please repeat, one speaker at a time.', 'एक बार में एक व्यक्ति बोलें। फिर से बताइए।');
      return save(req, doc, d);
    }
    if (/^(repeat|dobarabolo|फिरसेबोलो|दोहराओ)$/.test(clean(text)) && d.message) return doc;
    if (cancel(text)) {
      d.status = 'cancelled';
      d.data = {};
      return save(req, doc, d);
    }
    if (
      d.status === 'confirm' &&
      (yes(text) || ((d.action === 'pass' || d.action === 'help') && verificationConsent(d, text)))
    )
      return execute(req, doc, d);
    if (d.action === 'unknown') {
      const intent = verificationIntent(text);
      if (intent) {
        d.action = intent;
        check(req, d);
      }
    }
    if (
      d.action !== 'pass' &&
      d.action !== 'help' &&
      (spokenDigits(text).length === 6 || /(?:^|[^0-9०-९])[0-9०-९]{6}(?:$|[^0-9०-९])/.test(text))
    ) {
      // Avoid forwarding a possible pass code to an unrelated form extractor.
      if (d.question === 'mobile') {
        ask(d, 'mobile', 'Please say all ten mobile digits.', 'मोबाइल के सभी दस अंक बोलें।');
        return save(req, doc, d);
      }
      return doc;
    }
    if (d.action === 'pass' || d.action === 'help') {
      if (d.status === 'confirm' && !spokenDigits(text) && !/no|nahi|नहीं|change|बदलो|गलत|wrong|scan|qr/i.test(text))
        return doc;
      await readVerification(d, actor, text);
      return save(req, doc, d);
    }
    if (d.question === 'suggestion' && yes(text) && d.suggestion) {
      d.data.name = d.suggestion;
      d.inferredName = true;
      delete d.suggestion;
    } else if (d.question === 'suggestion' && /^(no|nahi|nahin|नहीं|नही)$/.test(clean(text))) {
      d.suggestion = '';
    } else {
      if (d.action === 'unknown') {
        d.action = await route(text);
        check(req, d);
        if (d.action === 'pass' || d.action === 'help') {
          await readVerification(d, actor, text);
          return save(req, doc, d);
        }
        if (d.action === 'unknown') {
          d.pending = text;
        } else if (d.pending) {
          text = d.pending + '\n' + text;
          delete d.pending;
        }
      }
      if (d.action === 'delivery' || d.action === 'visitor' || d.action === 'attendance') {
        const direct = b.command === 'answer' && fields.safeParse(d.question).success && text.length <= 120;
        const patch = direct ? { [d.question]: text } : await extract(d.action, text, d.question);
        // Keep the reviewed summary and submit button available on unclear speech.
        if (d.status === 'confirm' && (!patch || !Object.keys(patch).length)) return doc;
        if (patch === null || (!Object.keys(patch).length && d.question === 'correction')) {
          ask(
            d,
            'correction',
            'Please repeat the correction, or cancel to start over.',
            'सुधार फिर से बताइए या रद्द करके दोबारा शुरू करें।',
          );
          return save(req, doc, d);
        }
        merge(d, patch);
      }
    }
  }
  await validateDraft(d, actor.societyId, actor.userId);
  return save(req, doc, d);
}

export function registerAssistant(router: ModuleRouter) {
  router
    .add({
      method: 'post',
      path: '/assistant/turn',
      summary: 'Start or continue a gate conversation. Multipart WAV audio or JSON edit, answer or confirm.',
      limiter,
      handler: async (req, res) => ok(res, view(await handleTurn(req))),
    })
    .add({
      method: 'get',
      path: '/assistant/:id',
      params: idParam,
      summary: 'Recover gate conversation status',
      handler: async (req, res) => ok(res, view(await recover(req, await load(req, req.valid.params.id)))),
    })
    .add({
      method: 'delete',
      path: '/assistant/:id',
      params: idParam,
      summary: 'Discard an unsubmitted conversation',
      handler: async (req, res) => {
        await Session.deleteOne({
          ...scope(req, req.valid.params.id),
          'draft.status': { $nin: ['done', 'executing'] },
        });
        ok(res, { cancelled: true });
      },
    })
    .add({
      method: 'post',
      path: '/assistant/speech',
      body: metadata,
      summary: 'Speak the current assistant question',
      limiter,
      handler: async (req, res) => {
        const b = req.valid.body;
        const doc = b.id ? await load(req, b.id) : null;
        if (doc && doc.revision !== b.revision) throw ApiError.conflict();
        const message =
          doc?.draft.message ?? (b.language === 'hi' ? 'बताइए, क्या करना है?' : 'What would you like to do?');
        ok(res, { audio: await speech(message) });
      },
    });
}
