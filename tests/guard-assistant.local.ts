// Run explicitly with a local mongod. No application database URI or paid APIs are used.
// node --import tsx --import ./tests/test-env.ts --test tests/guard-assistant.local.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'express';
import mongoose from 'mongoose';
import { checkedFields } from '../src/modules/guard-assistant/draft';
import { handleTurn } from '../src/modules/guard-assistant/assistant';
import { Tower, Flat } from '../src/modules/society/society.model';
import { Delivery } from '../src/modules/delivery/delivery.model';
import { File } from '../src/modules/files/files.model';
import { DomesticHelp, DomesticAttendance } from '../src/modules/domestic-help/domestic.model';
import { Visitor, VisitorInvitation } from '../src/modules/visitors/visitor.model';

test('scoped conversation, corrections, returning lookup, one registration and visitor photo', async (t) => {
  const id = () => new mongoose.Types.ObjectId().toHexString();
  const database = 'guard_voice_test_' + id();
  await mongoose.connect('mongodb://127.0.0.1:27017/' + database + '?directConnection=true');
  t.after(async () => {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const societyId = id(),
    userId = id(),
    gateId = id();
  const auth = { societyId, userId, gateId, features: {} };
  for (const name of ['A', 'B']) {
    const tower = await Tower.create({ name, societyId });
    for (const unitNumber of ['302', '310'])
      await Flat.create({ societyId, towerId: tower._id, unitNumber, label: name + '-' + unitNumber });
  }
  const turn = (doc: { _id: unknown; revision?: number | null } | null, body: object, actor = auth) =>
    handleTurn({
      is: () => false,
      auth: actor,
      body: { language: 'hi', ...(doc ? { id: String(doc._id), revision: doc.revision } : {}), ...body },
    } as unknown as Request);
  process.env.GUARD_LLM_PROVIDER = 'groq';
  process.env.GROQ_API_KEY = 'test-only';
  const replies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    return Response.json({ choices: [{ message: { content: JSON.stringify(replies.shift()) } }] });
  });
  const start = (action: string) => {
    replies.push(
      { action },
      {
        changes: [
          { field: 'flat', value: '302', evidence: '302' },
          ...(action === 'visitor' ? [] : [{ field: 'company', value: 'Zomato', evidence: 'Zomato' }]),
        ],
        switchTask: false,
      },
    );
    return turn(null, { command: 'answer', value: action + ' Zomato 302' });
  };
  replies.push(
    { action: 'delivery' },
    {
      changes: [{ field: 'flat', value: '302', evidence: '302' }],
      switchTask: false,
    },
  );
  const flatOnly = await turn(null, { command: 'answer', value: '302 me dilivery ayi ha' });
  assert.deepEqual(checkedFields(flatOnly.draft), { flat: '302' });
  assert.equal(flatOnly.draft.question, 'tower');
  assert.equal(flatOnly.draft.flatId, undefined);
  const wrongTower = await turn(flatOnly, { command: 'answer', value: 'Z' });
  assert.deepEqual(checkedFields(wrongTower.draft), { flat: '302' });
  assert.equal(wrongTower.draft.question, 'tower');
  await assert.rejects(turn(wrongTower, { command: 'confirm' }), { status: 409 });
  const towerA = await Tower.findOne({ societyId, name: 'A' }).orFail();
  const custom = await Flat.create({ societyId, towerId: towerA._id, label: 'A-105', unitNumber: 'A-105' });
  const customStart = await start('delivery');
  const a = await turn(customStart, { command: 'answer', value: 'A' });
  const bad = await turn(a, { command: 'edit', field: 'flat', value: '05' });
  assert.equal(bad.draft.question, 'flat');
  assert.equal(checkedFields(bad.draft).flat, undefined);
  const resolved = await turn(bad, { command: 'answer', value: 'ek soo pach room number' });
  assert.equal(resolved.draft.flatId, String(custom._id));
  assert.equal(resolved.draft.label, 'A-105');
  assert.equal(checkedFields(resolved.draft).flat, '105');
  const towerB = await Tower.findOne({ societyId, name: 'B' }).orFail();
  await Flat.create({ societyId, towerId: towerB._id, label: 'B-105', unitNumber: '105' });
  const mixed = await turn(await start('delivery'), { command: 'edit', field: 'flat', value: '105' });
  assert.equal(mixed.draft.question, 'tower');
  assert.equal(mixed.draft.flatId, undefined);
  assert.equal((await turn(mixed, { command: 'answer', value: 'A' })).draft.flatId, String(custom._id));
  const initial = await start('delivery');
  assert.equal(initial.draft.question, 'tower');
  await assert.rejects(turn(initial, { command: 'answer', value: 'B' }, { ...auth, userId: id() }), { status: 404 });
  await assert.rejects(turn(initial, { command: 'answer', value: 'B' }, { ...auth, gateId: id() }), { status: 404 });
  await assert.rejects(turn(initial, { command: 'answer', value: 'B' }, { ...auth, features: { delivery: false } }), {
    status: 403,
  });
  await assert.rejects(turn(initial, { command: 'confirm' }), { status: 409 });
  let doc = await turn(initial, { command: 'answer', value: 'B' });
  doc = await turn(doc, { command: 'edit', field: 'flat', value: '312' });
  assert.equal(doc.draft.question, 'flat');
  assert.equal(checkedFields(doc.draft).flat, undefined);
  assert.equal(checkedFields(doc.draft).tower, 'B');
  assert.equal(checkedFields(doc.draft).company, 'Zomato');
  doc = await turn(doc, { command: 'answer', value: '302' });
  assert.equal(checkedFields(doc.draft).tower, 'B');
  assert.equal(checkedFields(doc.draft).flat, '302');
  for (const invalid of ['98765432101', '09876543210']) {
    doc = await turn(doc, { command: 'answer', value: invalid });
    assert.equal(doc.draft.question, 'mobile');
    assert.equal(checkedFields(doc.draft).mobile, undefined);
    assert.equal(checkedFields(doc.draft).flat, '302');
  }
  for (const value of ['123', '9876543210', 'Rahul Kumar']) {
    doc = await turn(doc, { command: 'answer', value });
    if (value === '123') assert.equal(doc.draft.question, 'mobile');
  }
  assert.equal(doc.draft.status, 'confirm');
  assert.equal(doc.draft.label, 'B-302');
  assert.ok(!doc.draft.message.includes('B, B-302'));
  const before = doc;
  doc = await turn(doc, { command: 'edit', field: 'flat', value: '310' });
  assert.equal(doc.draft.label, 'B-310');
  await turn(before, { command: 'confirm' });
  assert.equal(await Delivery.countDocuments({ societyId }), 0);
  replies.push({ changes: [], switchTask: false });
  doc = await turn(doc, { command: 'answer', value: 'umm' });
  assert.equal(doc.draft.status, 'confirm');
  assert.equal(await Delivery.countDocuments({ societyId }), 0);
  const spoken = await turn(doc, { command: 'answer', value: 'Yes, bhej do!' });
  assert.equal(spoken.draft.status, 'done');
  assert.equal(spoken.draft.result, 'PENDING_APPROVAL');
  assert.match(spoken.draft.message, /भेज दिया/);
  await Promise.allSettled([turn(doc, { command: 'confirm' }), turn(doc, { command: 'confirm' })]);
  const final = await turn(doc, { command: 'confirm' });
  assert.equal(final.draft.status, 'done');
  assert.equal(await Delivery.countDocuments({ societyId }), 1);
  let returning = await start('delivery');
  for (const value of ['B', '9876543210']) returning = await turn(returning, { command: 'answer', value });
  assert.equal(returning.draft.question, 'suggestion');
  returning = await turn(returning, { command: 'answer', value: 'हाँ' });
  assert.equal(returning.draft.data.name, 'Rahul Kumar');
  returning = await turn(returning, { command: 'edit', field: 'mobile', value: '9876543211' });
  assert.equal(returning.draft.question, 'name');
  let visitor = await start('visitor');
  for (const value of ['A', '9876543210', 'Rahul Kumar']) visitor = await turn(visitor, { command: 'answer', value });
  assert.equal(visitor.draft.question, 'photo');
  const photo = await File.create({
    societyId,
    uploadedBy: userId,
    purpose: 'VISITOR',
    visibility: 'SOCIETY',
    mimeType: 'image/jpeg',
    originalName: 'demo.jpg',
    storageName: 'demo.jpg',
    size: 10,
  });
  visitor = await turn(visitor, { command: 'edit', field: 'photo', value: String(photo._id) });
  assert.equal(visitor.draft.status, 'confirm');
  await Promise.allSettled([
    turn(visitor, { command: 'confirm' }),
    turn(visitor, { command: 'answer', value: 'Yes, भेज दो।' }),
  ]);
  assert.equal((await turn(visitor, { command: 'confirm' })).draft.status, 'done');
  assert.equal(await Visitor.countDocuments({ societyId }), 1);

  const other = await start('delivery');
  let courier = await turn(other, { command: 'answer', value: 'B' });
  courier = await turn(courier, { command: 'edit', field: 'company', value: 'Other' });
  assert.equal(courier.draft.question, 'company');
  assert.equal(checkedFields(courier.draft).company, undefined);
  courier = await turn(courier, { command: 'answer', value: 'River Express' });
  assert.equal(courier.draft.data.company, 'River Express');
  assert.equal(courier.draft.data.type, 'OTHER');
  assert.equal(checkedFields(courier.draft).brand, 'Other');
  const flat = await Flat.findOne({ societyId, label: 'A-302' });
  const inv = await VisitorInvitation.create({
    societyId,
    flatId: flat._id,
    flatLabel: flat.label,
    visitorName: 'Demo Guest',
    code: '012345',
    validFrom: new Date(Date.now() - 60000),
    validTo: new Date(Date.now() + 60000),
  });
  const answer = (value: string) => ({ command: 'answer', value });
  let pass = await turn(null, answer('verify pass'));
  assert.equal(pass.draft.question, 'code');
  pass = await turn(pass, answer('1234567'));
  assert.equal(pass.draft.question, 'code');
  pass = await turn(pass, answer('zero one two three four five'));
  assert.equal(pass.draft.status, 'confirm');
  assert.equal(pass.draft.data.name, 'Demo Guest');
  assert.equal((await VisitorInvitation.findById(inv._id)).usedEntries, 0);
  assert.ok(!JSON.stringify(pass.draft).includes('012345'));
  const used = await turn(pass, answer('हाँ'));
  assert.equal(used.draft.result, 'PASS_VERIFIED');
  assert.equal((await turn(pass, { command: 'confirm' })).draft.result, 'PASS_VERIFIED');
  assert.equal(await Visitor.countDocuments({ societyId, invitationId: inv._id, status: 'APPROVED' }), 1);
  assert.equal((await VisitorInvitation.findById(inv._id)).usedEntries, 1);
  assert.equal((await turn(null, answer('verify pass 012345'))).draft.question, 'code');
  assert.equal((await turn(null, answer('scan QR'))).draft.status, 'handoff');
  const worker = await DomesticHelp.create({
    societyId,
    registeredBy: userId,
    helpType: 'COOK',
    name: 'Demo Cook',
    status: 'VERIFIED',
    code: '654321',
  });
  await assert.rejects(turn(null, answer('worker code 654321'), { ...auth, features: { domesticHelp: false } }), {
    status: 403,
  });
  let checkin = await turn(null, answer('daily help check in'));
  checkin = await turn(checkin, answer('छह पाँच चार तीन दो एक'));
  assert.equal(checkin.draft.operation, 'in');
  assert.equal(checkin.draft.status, 'confirm');
  assert.equal(checkedFields(checkin.draft).presence, 'बाहर');
  assert.equal(await DomesticAttendance.countDocuments({ societyId, helpId: worker._id }), 0);
  assert.equal((await turn(checkin, answer('check in'))).draft.result, 'CHECKED_IN');
  const duplicate = await turn(null, answer('worker check in 654321'));
  assert.equal(duplicate.draft.question, 'code');
  const checkout = await turn(null, answer('daily help check out 654321'));
  assert.equal(checkout.draft.status, 'confirm');
  assert.equal(checkout.draft.operation, 'out');
  assert.equal((await turn(checkout, answer('checkout'))).draft.result, 'CHECKED_OUT');
  const rows = await DomesticAttendance.find({ societyId, helpId: worker._id });
  assert.equal(rows.length, 1);
  assert.ok(rows[0].entries[0].checkOutAt);
  const stale = await turn(null, answer('worker code 654321'));
  await DomesticHelp.updateOne({ societyId, _id: worker._id }, { $set: { status: 'BLOCKED' } });
  assert.equal((await turn(stale, answer('yes'))).draft.question, 'code');
  assert.equal(replies.length, 0);
});
