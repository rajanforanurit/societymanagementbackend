import assert from 'node:assert/strict';
import test from 'node:test';
import '../src/routes';
import { registeredOperations } from '../src/common/openapi/registry';

test('editing a staff name leaves status and documents alone', () => {
  const operation = registeredOperations().find((route) =>
    route.method === 'patch' && route.path === '/api/v1/admin/staff/:id');
  assert.ok(operation?.body);
  assert.deepEqual(operation.body.parse({ name: 'Test Staff' }), { name: 'Test Staff' });
});

test('amenity updates preserve omitted configuration', () => {
  const operation = registeredOperations().find((route) =>
    route.method === 'patch' && route.path === '/api/v1/admin/amenities/:id');
  assert.ok(operation?.body);
  assert.deepEqual(operation.body.parse({ name: 'Pool' }), { name: 'Pool' });
  assert.deepEqual(operation.body.parse({ pricing: { perSlot: 100 } }), { pricing: { perSlot: 100 } });
});

test('marketplace and property report decisions require listing management access', () => {
  for (const module of ['marketplace', 'property']) {
    const operation = registeredOperations().find((route) =>
      route.method === 'post' && route.path === `/api/v1/admin/${module}/listings/reports/:id/resolve`);
    assert.ok(operation?.body);
    assert.deepEqual(operation.roles, ['SOCIETY_ADMIN']);
    assert.deepEqual(operation.permissions, ['listing:manage']);
    assert.deepEqual(operation.body.parse({ decision: 'DISMISSED' }), { decision: 'DISMISSED' });
    assert.deepEqual(operation.body.parse({ decision: 'REMOVED' }), { decision: 'REMOVED' });
    assert.equal(operation.body.safeParse({ decision: 'OPEN' }).success, false);
  }
});
