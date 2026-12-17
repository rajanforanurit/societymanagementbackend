import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { ApiError } from '../src/common/utils/apiError';
import { errorHandler } from '../src/middleware/error.middleware';
import { ErrorLog } from '../src/modules/super-admin/super-admin.model';

test('HTTP failures preserve status and validation guidance without returning technical details', (t) => {
  t.mock.method(ErrorLog, 'create', async () => ({}));
  const diagnostic = 'https://internal.example.invalid/test';
  const cases: [unknown, number][] = [
    [new ApiError(503, 'UNAVAILABLE', diagnostic, { stack: diagnostic }), 503],
    [ApiError.badRequest(diagnostic), 400],
    [ApiError.conflict('Choose a different date.', 'CONFLICT', { stack: diagnostic }), 409],
    [{ name: 'MulterError', code: 'LIMIT_FILE_SIZE', message: diagnostic }, 413],
    [{ name: 'CastError', path: diagnostic }, 400],
    [{ name: 'ValidationError', errors: { name: { path: 'name', kind: 'required', message: diagnostic } } }, 422],
  ];
  for (const [error, status] of cases) {
    let result: any;
    const request = { method: 'GET', requestId: 'qa', path: '/test', originalUrl: '/test' } as Request;
    const response = {
      status(s: number) { assert.equal(s, status); return this; },
      json(value: unknown) { result = value; },
    } as unknown as Response;
    errorHandler(error, request, response, () => assert.fail('Unhandled error'));
    assert.equal(result.success, false);
    assert.ok(!JSON.stringify(result).includes(diagnostic));
    if (status === 409) assert.equal(result.error.message, 'Choose a different date.');
    if (status === 422) assert.equal(result.error.details[0].message, 'Required');
  }
});
