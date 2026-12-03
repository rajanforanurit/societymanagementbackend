import fs from 'fs';
import { Request, Response } from 'express';
import { z } from 'zod';
import { UserType } from '../../common/constants/enums';
import { ModuleRouter } from '../../common/openapi/router';
import { registerOperation } from '../../common/openapi/registry';
import { ok } from '../../common/responses/respond';
import { objectId } from '../../common/validators/common';
import { authLimiter } from '../../middleware/rateLimit.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendGateApprovalTest } from './gate-approval.push';
import { gateActionService } from './gate-approval.service';

const ref = {
  type: z.enum(['VISITOR', 'DELIVERY', 'TEST']),
  id: objectId,
  u: objectId,
  exp: z.coerce.number().int().positive(),
  sig: z.string().min(16).max(128),
};

export const gateActionBody = z.object({
  ...ref,
  decision: z.enum(['APPROVE', 'REJECT', 'LEAVE_AT_GATE']),
  reason: z.string().max(300).optional(),
});
export const gateActionQuery = z.object(ref);
export const gateActionResult = z.object({
  type: z.enum(['VISITOR', 'DELIVERY', 'TEST']),
  id: z.string(),
  decision: z.string(),
  status: z.string().optional(),
});

export const gateActionRouter = new ModuleRouter('/api/v1/gate-actions', {
  tag: 'Resident - Gate approval actions',
  tagDescription:
    'One-tap Approve / Reject for visitor and delivery requests, called by the resident app\'s native floating card, lock-screen screen and notification buttons. ' +
    'No login token: each request carries the signed fields (type, id, u, exp, sig) delivered in that resident\'s approval push (kind VISITOR_APPROVAL / DELIVERY_APPROVAL). ' +
    'Socket events for the in-app card: gate:approval-request, gate:approval-resolved.',
  roles: [UserType.RESIDENT],
});

gateActionRouter.add({
  method: 'post',
  path: '/respond',
  public: true,
  limiter: authLimiter,
  summary: 'Approve, reject or leave-at-gate from the approval card (signed link)',
  description:
    'Same effect as POST /api/v1/user/visitors/:id/respond or /api/v1/user/deliveries/:id/respond. ' +
    '409 INVALID_STATE means another family member, the guard or the timeout already handled it. 400 ACTION_EXPIRED after GATE_ACTION_TTL_MINUTES.',
  body: gateActionBody,
  response: gateActionResult,
  status: 200,
  errors: [400, 401, 403, 404, 409],
  handler: async (req: Request, res: Response) => ok(res, await gateActionService.respond(req.valid.body), 'Decision recorded'),
});

gateActionRouter.add({
  method: 'post',
  path: '/test',
  limiter: authLimiter,
  summary: 'Send a test approval alert to my own devices',
  description:
    'Sends a fake visitor approval push (approvalType TEST) to every device registered by the caller, and reports: ' +
    'server push configuration, the caller\'s registered devices, and what FCM / APNs answered. ' +
    'The push carries signed Approve / Reject links that only answer TEST_OK; no visitor or delivery is touched. ' +
    'No socket copy is sent, so a card on the phone proves the push path itself works.',
  response: z.object({
    testId: z.string(),
    sentAt: z.string(),
    server: z.object({ fcmEnabled: z.boolean(), apnsEnabled: z.boolean(), iosVia: z.string(), strict: z.boolean(), fcmProjectId: z.string().nullable() }),
    devices: z.array(z.object({ platform: z.string(), deviceName: z.string().nullable(), appVersion: z.string().nullable(), lastSeenAt: z.string().nullable(), tokenTail: z.string() })),
    push: z.object({ attempted: z.number(), delivered: z.number(), failed: z.number(), purged: z.number(), skipped: z.boolean(), errors: z.array(z.string()).optional() }),
  }),
  status: 200,
  errors: [401, 429],
  handler: async (req: Request, res: Response) => ok(res, await sendGateApprovalTest(req.auth.userId), 'Test alert sent'),
});

gateActionRouter.router.get('/photo', validate({ query: gateActionQuery }), async (req: Request, res: Response, next) => {
  try {
    const { fullPath, mimeType } = await gateActionService.photo(req.valid.query);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=600');
    fs.createReadStream(fullPath).pipe(res);
  } catch (e) {
    next(e);
  }
});

registerOperation({
  method: 'get',
  path: '/api/v1/gate-actions/photo',
  tag: 'Resident - Gate approval actions',
  summary: 'Visitor / delivery photo for the approval card (signed link)',
  description: 'Streams the image attached by the guard. Authorised by the signed fields from the approval push.',
  auth: false,
  roles: [UserType.RESIDENT],
  permissions: [],
  query: gateActionQuery,
  response: z.any(),
  status: 200,
  errors: [400, 401, 404],
});
