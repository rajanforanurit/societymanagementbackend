import { DomesticAttendance, DomesticHelp, domesticHelpIndexOptions, staffMaidRegistrationIndex, staffMaidRegistrationIndexOptions } from './domestic.model';

export async function prepareDomesticHelpIndexes() {
  // Create the replacement unique indexes before dropping the legacy ones.
  // The old indexes treat a missing mobile or code as a duplicate null.
  for (const field of ['code', 'mobile'] as const) {
    await DomesticHelp.collection.createIndex({ societyId: 1, [field]: 1 }, domesticHelpIndexOptions(field));
    try {
      await DomesticHelp.collection.dropIndex(`societyId_1_${field}_1`);
    } catch (error) {
      // Another server may have already removed the old index.
      if ((error as { code?: number }).code !== 27) throw error;
    }
  }
  await DomesticHelp.collection.createIndex(staffMaidRegistrationIndex, staffMaidRegistrationIndexOptions);
  await DomesticAttendance.collection.createIndex({ societyId: 1, helpId: 1, date: 1 }, { unique: true });
}
