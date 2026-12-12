import assert from 'node:assert/strict';
import test from 'node:test';
import { Delivery } from '../src/modules/delivery/delivery.model';
import { File } from '../src/modules/files/files.model';
import { resolveFile } from '../src/modules/files/files.service';

test('a private delivery photo is available to its recipient flat and authorized guards', async (t) => {
  const societyId = '64f1c0a2b3c4d5e6f7a8b9c0';
  const photoId = '64f1c0a2b3c4d5e6f7a8b9c1';
  const recipientFlatId = '64f1c0a2b3c4d5e6f7a8b9c2';
  const otherFlatId = '64f1c0a2b3c4d5e6f7a8b9c3';
  const file = {
    _id: photoId,
    purpose: 'VISITOR',
    visibility: 'PRIVATE',
    storageName: 'delivery.jpg',
    uploadedBy: 'uploading-guard',
  };
  t.mock.method(File, 'findOne', (query: unknown) => {
    assert.deepEqual(query, { _id: photoId, societyId });
    return { select: () => file };
  });
  const deliveries = t.mock.method(Delivery, 'exists', (query: {
    societyId: string;
    photoFileId: string;
    flatId?: { $in: string[] };
  }) => {
    assert.equal(query.societyId, societyId);
    assert.equal(query.photoFileId, photoId);
    return !query.flatId || query.flatId.$in.includes(recipientFlatId);
  });

  assert.equal((await resolveFile(societyId, 'recipient', photoId, false, [recipientFlatId])).file, file);
  await assert.rejects(resolveFile(societyId, 'other-resident', photoId, false, [otherFlatId]), { code: 'FILE_FORBIDDEN' });
  assert.equal((await resolveFile(societyId, 'other-guard', photoId, false, [], false, true)).file, file);
  assert.equal(deliveries.mock.callCount(), 3);
});
