import assert from 'node:assert/strict';
import test from 'node:test';
import { NotificationType } from '../src/common/constants/enums';
import { buildFcmMessage, GATE_APPROVAL_CHANNEL } from '../src/modules/notifications/push.service';

const sample = { title: 'Sample alert', body: 'Example notification body' };
const channels: Record<NotificationType, string> = {
  VISITOR: 'habito_visitor', DELIVERY: 'habito_visitor',
  CHAT: 'habito_chat', PAYMENT: 'habito_payments', EMERGENCY: 'habito_emergency',
  COMPLAINT: 'habito_general', ANNOUNCEMENT: 'habito_general', APPROVAL: 'habito_general',
  BOOKING: 'habito_general', MARKETPLACE: 'habito_general', CALL: 'habito_general', SYSTEM: 'habito_general',
};

for (const type of Object.values(NotificationType)) {
  test(`Android notification payload for ${type}`, () => {
    const result = buildFcmMessage('dummy', sample, { type });
    assert.deepEqual(result.notification, sample);
    assert.equal(result.android?.notification?.channelId, channels[type]);
    assert.equal(result.android?.notification?.visibility, 'private');
    assert.equal(result.android?.notification?.color, type === 'EMERGENCY' ? '#B42318' : '#00695C');
    assert.equal(result.data?.type, type);
  });
}

for (const kind of ['VISITOR_APPROVAL', 'DELIVERY_APPROVAL']) {
  test(`${kind} retains its action data, replacement tag and high priority`, () => {
    const approval = { category: kind, tag: 'gate-test' };
    const message = buildFcmMessage('dummy', { ...sample, approval, urgent: true }, { kind });
    assert.equal(message.android?.notification?.channelId, GATE_APPROVAL_CHANNEL);
    assert.equal(message.android?.notification?.tag, approval.tag);
    assert.equal(message.android?.notification?.priority, 'max');
    assert.equal(message.data?.body, sample.body);
    assert.equal(message.data?.kind, kind);
  });
}

test('silent resolution and data-only events omit the visible alert', () => {
  for (const flags of [{ silent: true }, { dataOnly: true }]) {
    const result = buildFcmMessage('dummy', { ...sample, ...flags }, { kind: 'GATE_APPROVAL_RESOLVED' });
    assert.equal(result.notification, undefined);
    assert.equal(result.android?.notification, undefined);
  }
});
