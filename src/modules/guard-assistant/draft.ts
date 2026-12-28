import { companyChoice } from './companies';
import { ApiError } from '../../common/utils/apiError';
import { INDIAN_MOBILE } from '../../common/utils/phone';
import { Flat, Tower } from '../society/society.model';
import { File } from '../files/files.model';
import { lookupDelivery, lookupVisitor } from '../guard/gate-lookup.service';
import { DomesticHelp, guardMaidFilter } from '../domestic-help/domestic.model';
import { societyAttendanceClock } from '../domestic-help/domestic.service';
import { guardDeliveryBody } from '../delivery/delivery.schema';
import { guardRegisterBody } from '../visitors/visitor.schema';
import { Action, Data, clean, flatAnswer } from './language';

export interface Draft {
  action: Action;
  data: Data;
  language: 'hi' | 'en';
  question: string;
  message: string;
  status: 'input' | 'confirm' | 'handoff' | 'done' | 'executing' | 'cancelled';
  pending?: string;
  suggestion?: string;
  // Individual directory matches can be displayed before a unique destination exists.
  checkedProperty?: Pick<Data, 'flat' | 'tower'>;
  flatId?: string;
  helpId?: string;
  date?: string;
  label?: string;
  result?: string;
  inferredName?: boolean;
  operation?: 'in' | 'out';
  verification?: { id: string; proof: string; role?: string; inside?: boolean };
  attempts?: number;
}
export const t = (s: Draft, en: string, hi: string) => (s.language === 'hi' ? hi : en);
export function ask(s: Draft, key: string, en: string, hi: string) {
  s.status = 'input';
  s.question = key;
  s.message = t(s, en, hi);
}
function assistantMobile(raw?: string) {
  const digits = raw?.replace(/[\s()-]/g, '');
  return digits && INDIAN_MOBILE.test(digits) ? digits : undefined;
}

// The client renders every returned field with a green check. Retain tentative
// answers in the session, but only expose validated values as completed.
export function checkedFields(s: Draft): Data & { brand?: string; role?: string; presence?: string } {
  const d = s.data;
  const out: Data = {};
  if (s.verification)
    return {
      name: d.name,
      flat: s.label,
      role: s.verification.role,
      presence:
        s.verification.inside === undefined
          ? undefined
          : s.verification.inside
            ? t(s, 'Inside', 'अंदर')
            : t(s, 'Outside', 'बाहर'),
    };
  if (s.action === 'delivery' && d.company) {
    const choice = companyChoice(d.company);
    if (choice.company) out.company = choice.company;
    if (choice.brand === 'Other' && (choice.company || clean(d.company) === 'other'))
      Object.assign(out, { brand: 'Other' });
  }
  Object.assign(out, s.checkedProperty);
  if (s.action === 'attendance' && s.helpId && s.status !== 'handoff') out.name = d.name;
  if (s.action === 'delivery' || s.action === 'visitor') {
    const phone = assistantMobile(d.mobile);
    if (phone) out.mobile = phone;
    if (d.name && validName(d.name)) out.name = d.name;
    if (d.vehicle && validVehicle(d.vehicle)) out.vehicle = d.vehicle;
    if (d.type && (s.action === 'delivery' ? deliveryTypes : visitorTypes).includes(d.type)) out.type = d.type;
    if (d.photo && ['confirm', 'executing', 'done'].includes(s.status)) out.photo = '✓';
  }
  return out;
}
const validName = (name: string) => name.length >= 2 && name.length <= 120 && /[\p{L}]/u.test(name);
const validVehicle = (value: string) => /^[A-Z0-9 -]{4,15}$/i.test(value);
const deliveryTypes = ['FOOD', 'PARCEL', 'GROCERY', 'COURIER', 'MEDICINE', 'OTHER'];
const visitorTypes = ['GUEST', 'CAB_DRIVER', 'SERVICE_PROVIDER', 'OTHER'];

export function merge(s: Draft, patch: Data) {
  const d = s.data;
  if (patch.mobile !== undefined && assistantMobile(patch.mobile) !== d.mobile) {
    if (s.inferredName) delete d.name;
    delete s.suggestion;
    delete s.inferredName;
    delete d.photo;
  }
  if (patch.name !== undefined) {
    delete s.suggestion;
    delete s.inferredName;
    if (d.name && patch.name !== d.name) delete d.photo;
  }
  if (patch.company !== undefined && patch.company !== d.company) {
    delete d.type;
  }
  if (patch.flat !== undefined || patch.tower !== undefined) {
    delete s.checkedProperty;
    delete s.flatId;
    delete s.label;
  }
  Object.assign(d, patch);
}
export function payload(s: Draft) {
  const { company, name, mobile, type, vehicle, photo } = s.data;
  const common = { flatId: s.flatId, vehicleNumber: vehicle || undefined, photoFileId: photo || undefined };
  if (!mobile || !assistantMobile(mobile)) throw ApiError.badRequest('Mobile required');
  if (s.action === 'delivery') {
    const choice = companyChoice(company);
    if (!choice.company) throw ApiError.badRequest('Courier name required');
    return guardDeliveryBody.parse({
      ...common,
      company: choice.company,
      deliveryType: choice.type,
      agentName: name,
      agentMobile: mobile,
    });
  }
  if (s.action !== 'visitor' || !photo) throw ApiError.badRequest('Visitor photo required');
  return guardRegisterBody.parse({ ...common, name, mobile, visitorType: type, purpose: type });
}
const towerKey = (name: string) => clean(name.replace(/tower|block|टावर|टॉवर/gi, ''));
export async function validateDraft(s: Draft, societyId: string, userId: string) {
  const d = s.data;
  const delivery = s.action === 'delivery';
  if (s.action === 'pass' || s.action === 'help') throw ApiError.badRequest('Use the verification flow');
  if (delivery) {
    const choice = companyChoice(d.company);
    if (choice.company) {
      d.company = choice.company;
      d.type = choice.type;
    } else delete d.type;
  }
  if (s.action === 'unknown')
    return ask(s, 'action', 'Visitor, delivery, pass or daily help?', 'आगंतुक, डिलीवरी, पास या डेली हेल्प?');
  if (s.action === 'attendance') {
    if (!d.name || clean(d.name).length < 2)
      return ask(s, 'name', 'Whose attendance should I mark today?', 'आज किसकी हाज़िरी लगानी है?');
    const matches = await DomesticHelp.find({ societyId, ...guardMaidFilter, name: d.name })
      .collation({ locale: 'en', strength: 2 })
      .limit(2)
      .select('name');
    if (matches.length !== 1) {
      s.status = 'handoff';
      s.message = t(s, 'Choose the correct person in Daily Help.', 'डेली हेल्प में सही नाम चुनें।');
      return;
    }
    s.helpId = String(matches[0]._id);
    s.date = (await societyAttendanceClock(societyId)).dateOf(new Date());
    d.name = matches[0].name;
    s.status = 'confirm';
    s.question = '';
    s.message = t(s, 'Mark attendance for ' + d.name + ' today?', d.name + ' की आज की हाज़िरी लगाऊँ?');
    return;
  }
  delete s.flatId;
  delete s.label;
  s.checkedProperty = {};
  // A tower can be verified even when the flat is missing or needs correction.
  const checkTowerAlone = async () => {
    if (!d.tower || !towerKey(d.tower)) return;
    const key = towerKey(d.tower);
    const towers = await Tower.find({ societyId }).select('name').lean();
    const matches = towers.filter((tower) => towerKey(tower.name) === key);
    if (matches.length === 1) s.checkedProperty = { tower: d.tower };
  };
  if (d.flat) d.flat = flatAnswer(d.flat) || d.flat;
  if (!d.flat || !clean(d.flat) || d.flat.length > 30) {
    await checkTowerAlone();
    return ask(s, 'flat', 'Which flat?', 'कौन सा फ़्लैट है?');
  }
  // Custom layouts can store A-105 in both label and unitNumber. Include every
  // tower's exact numeric suffix so mixed layouts still require disambiguation.
  const unit = d.flat;
  const suffix = /^\d+$/.test(unit) ? new RegExp('^.+-' + unit + '$') : null;
  const flats = await Flat.find({
    societyId,
    $or: [{ unitNumber: d.flat }, { label: d.flat }, ...(suffix ? [{ label: suffix }] : [])],
  })
    .collation({ locale: 'en', strength: 2 })
    .select('label towerId unitNumber')
    .lean();
  const towers = await Tower.find({ societyId, _id: { $in: flats.map((f) => f.towerId).filter(Boolean) } })
    .select('name')
    .lean();
  const names = new Map(towers.map((t) => [String(t._id), String(t.name)]));
  const options = flats.map((f) => ({
    id: String(f._id),
    label: String(f.label),
    tower: names.get(String(f.towerId)) || '',
    code: suffix?.test(String(f.label))
      ? String(f.label).slice(0, -unit.length - 1)
      : String(f.label).endsWith('-' + f.unitNumber)
        ? String(f.label).slice(0, -String(f.unitNumber).length - 1)
        : '',
  }));
  const matches = options.filter(
    (o) => !d.tower || (!!towerKey(d.tower) && towerKey(o.tower || o.code) === towerKey(d.tower!)),
  );
  if (!options.length) {
    await checkTowerAlone();
    return ask(s, 'flat', 'Flat not found. Please repeat the flat number.', 'फ़्लैट नहीं मिला। नंबर फिर से बताइए।');
  }
  s.checkedProperty.flat = d.flat;
  if (matches.length !== 1) {
    const choices = options
      .map((o) => o.tower || o.code)
      .filter(Boolean)
      .slice(0, 5)
      .join(', ');
    return ask(s, 'tower', 'Which tower? ' + choices, 'कौन सा टावर? ' + choices);
  }
  if (d.tower) s.checkedProperty.tower = d.tower;
  s.flatId = matches[0].id;
  s.label = matches[0].label;
  if (delivery && !companyChoice(d.company).company) {
    return d.company
      ? ask(s, 'company', 'What is the courier or company name?', 'कूरियर या कंपनी का नाम बताइए।')
      : ask(s, 'company', 'Which delivery company?', 'किस कंपनी की डिलीवरी है?');
  }
  if (!delivery && (!d.type || !visitorTypes.includes(d.type))) d.type = 'GUEST';
  const phone = assistantMobile(d.mobile);
  if (!phone && d.mobile) {
    const count = d.mobile.replace(/\D/g, '').length;
    return ask(
      s,
      'mobile',
      count === 10
        ? 'Invalid mobile number. Please repeat all ten digits.'
        : 'I heard ' + count + ' digits. Please repeat the ten-digit mobile number.',
      count === 10 ? 'मोबाइल नंबर सही नहीं है। दस अंक फिर से बोलें।' : count + ' अंक सुने। दस अंक का मोबाइल नंबर फिर से बोलें।',
    );
  }
  if (!phone) return ask(s, 'mobile', 'Please say the ten digit mobile number.', 'दस अंक का मोबाइल नंबर बताइए।');
  d.mobile = phone;
  if (!d.name || !validName(d.name)) {
    if (s.suggestion === undefined) {
      const person = delivery
        ? (await lookupDelivery(societyId, phone)).agentName
        : (await lookupVisitor(societyId, phone)).name;
      s.suggestion = person || '';
    }
    if (s.suggestion)
      return ask(
        s,
        'suggestion',
        'Is this ' + s.suggestion + '? If not, say the correct name.',
        'क्या इनका नाम ' + s.suggestion + ' है? नहीं तो सही नाम बताइए।',
      );
    return ask(
      s,
      'name',
      delivery ? 'What is the delivery person’s name?' : 'What is the visitor’s name?',
      delivery ? 'डिलीवरी वाले का नाम बताइए।' : 'आगंतुक का नाम बताइए।',
    );
  }
  if (d.vehicle && !validVehicle(d.vehicle))
    return ask(s, 'vehicle', 'Repeat the vehicle number or clear it.', 'गाड़ी का नंबर फिर बताइए या हटाएँ।');
  if (
    d.photo &&
    !(await File.exists({
      _id: d.photo,
      societyId,
      uploadedBy: userId,
      mimeType: /^image\//,
      purpose: 'VISITOR',
      visibility: delivery ? 'PRIVATE' : 'SOCIETY',
    }))
  )
    delete d.photo;
  if (!delivery && !d.photo) return ask(s, 'photo', 'Take a visitor photo.', 'आगंतुक की फ़ोटो लें।');
  payload(s);
  s.status = 'confirm';
  s.question = '';
  const summary = [
    delivery ? d.company : t(s, 'Visitor', 'आगंतुक'),
    d.name,
    matches[0].tower && towerKey(matches[0].tower) !== towerKey(matches[0].code) ? matches[0].tower : undefined,
    s.label,
    t(s, 'mobile ending', 'मोबाइल के आखिरी अंक') + ' ' + phone.slice(-4).split('').join(' '),
  ]
    .filter(Boolean)
    .join(', ');
  s.message =
    summary + t(s, '. Send for approval? Say yes or correct the details.', '। अनुमति के लिए भेजूँ? हाँ बोलें या जानकारी सुधारें।');
}
