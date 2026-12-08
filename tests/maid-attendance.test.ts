import assert from 'node:assert/strict';
import test from 'node:test';
import '../src/routes';
import { registeredOperations } from '../src/common/openapi/registry';
import { attendanceClock, firstCheckIns } from '../src/modules/domestic-help/attendance-calendar';
import { DomesticHelp } from '../src/modules/domestic-help/domestic.model';

const operation = (method: string, path: string) => {
  const match = registeredOperations().find((entry) => entry.method === method && entry.path === '/api/v1/' + path);
  assert.ok(match, `${method} ${path} must be registered`);
  return match;
};

test('guard attendance accepts a selected date and rejects a code-only request', () => {
  const attendance = operation('put', 'guard/domestic-help/maids/:id/attendance');
  const body = attendance.body!;
  assert.deepEqual(attendance.roles, ['GUARD']);
  assert.deepEqual(body.parse({ date: '2026-11-08' }), { date: '2026-11-08' });
  assert.equal(body.safeParse({ code: '001234' }).success, false);
  assert.equal(body.safeParse({ date: '2026-02-30' }).success, false);
  assert.equal(registeredOperations().some((entry) => entry.path === '/api/v1/guard/domestic-help/attendance'), false);
});

test('a backdated mark counts on its selected society day alongside legacy entries', () => {
  const clock = attendanceClock('Asia/Kolkata');
  const recordedAt = new Date('2026-11-09T06:00:00Z');
  const oldCheckIn = new Date('2026-11-09T20:15:00Z');
  const dates = firstCheckIns([
    { checkInAt: recordedAt, attendanceDate: '2026-11-08' },
    { checkInAt: oldCheckIn },
  ], clock.dateOf);

  assert.equal(dates.get('2026-11-08'), recordedAt);
  assert.equal(dates.get('2026-11-10'), oldCheckIn);
  assert.equal(dates.has('2026-11-09'), false);
});

test('admin and guard creation require the profile, working hours and a property', () => {
  const property = '64f1c0a2b3c4d5e6f7a8b9c0';
  const profile = {
    name: 'Mina Sharma',
    photoFileId: '64f1c0a2b3c4d5e6f7a8b9c1',
    workType: 'Cleaning',
    workingHours: { start: '09:00', end: '11:30' },
    flatIds: [property],
  };
  for (const role of ['admin', 'guard']) {
    const add = operation('post', `${role}/domestic-help/maids`);
    assert.deepEqual(add.body!.parse(profile), profile);
    assert.equal(add.body!.safeParse({ ...profile, photoFileId: undefined }).success, false);
    assert.equal(add.body!.safeParse({ ...profile, flatIds: [] }).success, false);
    assert.equal(add.body!.safeParse({ ...profile, workingHours: undefined }).success, false);
    if (role === 'admin') assert.deepEqual(add.permissions, ['domestic-help:manage']);
  }
});

test('the guard property endpoint cannot change identity fields', () => {
  const guardEdit = operation('patch', 'guard/domestic-help/maids/:id/properties');
  const props = { removeFlatIds: ['64f1c0a2b3c4d5e6f7a8b9c0'] };
  assert.deepEqual(guardEdit.body!.parse(props), { addFlatIds: [], ...props });
  assert.equal(guardEdit.body!.safeParse({ ...props, name: 'Different name' }).success, false);
  assert.equal(guardEdit.body!.safeParse({ ...props, addFlatIds: props.removeFlatIds }).success, false);
});

test('legacy maid codes are hidden while other staff keep their entry code', () => {
  const maid = new DomesticHelp({ helpType: 'MAID', code: '001234' });
  const driver = new DomesticHelp({ helpType: 'DRIVER', code: '002345' });
  assert.equal(maid.toJSON().id, String(maid._id));
  assert.equal(maid.toJSON().code, undefined);
  assert.equal(driver.toJSON().code, '002345');
});
