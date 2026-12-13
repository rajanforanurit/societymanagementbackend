import { Schema } from 'mongoose';
import { AttendanceStatus, DomesticHelpStatus, DomesticHelpType, HelpPaymentType, ServiceCategory, vals } from '../../common/constants/enums';
import { defineModel, makeSchema, ref, refReq } from '../../common/models/makeSchema';

/**
 * Display names for helper types. MAID stays the stored value (records, filters and APIs keep
 * working) but is shown everywhere as "Daily Help".
 */
const HELP_TYPE_LABELS: Record<string, string> = {
  MAID: 'Daily Help',
  COOK: 'Cook',
  DRIVER: 'Driver',
  CLEANER: 'Cleaner',
  NANNY: 'Nanny',
  GARDENER: 'Gardener',
  OTHER: 'Other',
};
export const helpTypeLabel = (type: string | undefined) => (type ? HELP_TYPE_LABELS[type] ?? type.charAt(0) + type.slice(1).toLowerCase().replace(/_/g, ' ') : 'Daily Help');

export const guardMaidFilter = {
  helpType: 'MAID',
  $or: [{ status: 'VERIFIED' }, { status: 'PENDING_VERIFICATION', allowPendingGateAttendance: true }],
};

export const domesticHelpUniqueFields = {
  code: 'domestic_help_unique_entry_code',
  mobile: 'domestic_help_unique_mobile',
} as const;

export function domesticHelpIndexOptions(field: keyof typeof domesticHelpUniqueFields) {
  return { name: domesticHelpUniqueFields[field], unique: true, partialFilterExpression: { isDeleted: false, [field]: { $type: 'string' } } };
}

export const staffMaidRegistrationIndex = { societyId: 1, staffRegistrationPhotoId: 1 } as const;
export const staffMaidRegistrationIndexOptions = {
  unique: true,
  partialFilterExpression: { staffRegistrationPhotoId: { $type: 'objectId' } },
};

const documentRefSchema = new Schema(
  {
    type: { $type: String },
    fileId: { $type: Schema.Types.ObjectId, ref: 'File' },
    verified: { $type: Boolean, default: false },
  },
  { typeKey: '$type', _id: false },
);

export const DomesticHelp = defineModel(
  'DomesticHelp',
  makeSchema(
    {
      registeredBy: refReq('User', { index: true }),
      name: { type: String, required: true, trim: true },
      mobile: { type: String, trim: true },
      helpType: { type: String, enum: vals(DomesticHelpType), required: true, index: true },
      photoFileId: ref('File'),
      staffRegistrationPhotoId: ref('File', { select: false }),
      idProofFileId: ref('File'),
      status: { type: String, enum: vals(DomesticHelpStatus), default: 'PENDING_VERIFICATION', index: true },
      verifiedBy: ref('User'),
      verifiedAt: Date,
      rejectionReason: String,
      code: String,
      workType: String,
      workingHours: { start: String, end: String },
      allowPendingGateAttendance: { type: Boolean, default: false },
      flats: [{ flatId: refReq('Flat'), flatLabel: String, since: { type: Date, default: Date.now }, salaryMonthly: Number }],
      ratingAvg: { type: Number, default: 0 },
      ratingCount: { type: Number, default: 0 },
    },
    { indexes: [
      [{ societyId: 1, code: 1 }, domesticHelpIndexOptions('code')],
      [{ societyId: 1, mobile: 1 }, domesticHelpIndexOptions('mobile')],
      [staffMaidRegistrationIndex, staffMaidRegistrationIndexOptions],
      [{ societyId: 1, 'flats.flatId': 1 }],
    ] },
  ),
);

const domesticJson = DomesticHelp.schema.get('toJSON');
DomesticHelp.schema.set('toJSON', {
  ...domesticJson,
  transform: (doc: any, value: any, options: any) => {
    const result = typeof domesticJson?.transform === 'function' ? domesticJson.transform(doc, value, options) : value;
    if (result.helpType === 'MAID') delete result.code;
    result.helpTypeLabel = helpTypeLabel(result.helpType);
    return result;
  },
});

export const DomesticAttendance = defineModel(
  'DomesticAttendance',
  makeSchema(
    {
      helpId: refReq('DomesticHelp', { index: true }),
      date: { type: String, required: true },
      entries: [{ gateId: ref('Gate'), checkInAt: Date, checkOutAt: Date, markedBy: ref('User'), attendanceDate: String }],
      marks: [{ flatId: refReq('Flat'), status: { type: String, enum: vals(AttendanceStatus) }, note: String, markedBy: ref('User'), at: { type: Date, default: Date.now } }],
    },
    { audited: false, indexes: [[{ societyId: 1, helpId: 1, date: 1 }, { unique: true }], [{ societyId: 1, date: 1 }]] },
  ),
);

export const DomesticPayment = defineModel(
  'DomesticPayment',
  makeSchema(
    {
      helpId: refReq('DomesticHelp', { index: true }),
      flatId: refReq('Flat'),
      type: { type: String, enum: vals(HelpPaymentType), required: true },
      amount: { type: Number, required: true, min: 0 },
      month: String,
      paidOn: { type: String, required: true },
      note: String,
    },
    { indexes: [[{ societyId: 1, flatId: 1, helpId: 1, paidOn: -1 }]] },
  ),
);

export const ServiceProvider = defineModel(
  'ServiceProvider',
  makeSchema(
    {
      name: { type: String, required: true, trim: true },
      category: { type: String, enum: vals(ServiceCategory), required: true, index: true },
      mobile: { type: String, required: true },
      description: String,
      verified: { type: Boolean, default: false },
      status: { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE' },
      ratingAvg: { type: Number, default: 0 },
      ratingCount: { type: Number, default: 0 },
      documents: { type: [documentRefSchema], default: [] },
    },
    { indexes: [[{ societyId: 1, category: 1, status: 1 }]] },
  ),
);

export const ServiceReview = defineModel(
  'ServiceReview',
  makeSchema(
    { providerId: refReq('ServiceProvider', { index: true }), userId: refReq('User'), rating: { type: Number, min: 1, max: 5, required: true }, comment: String },
    { audited: false, indexes: [[{ societyId: 1, providerId: 1, userId: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } }]] },
  ),
);
