import { Request, Response } from 'express';
import { UserType } from '../../common/constants/enums';
import { ModuleRouter } from '../../common/openapi/router';
import { ok } from '../../common/responses/respond';
import { idParam } from '../../common/validators/common';
import { callActionItem } from './call.schema';
import { callService as svc } from './call.service';

const token = (req: Request) => req.header('x-call-token') ?? undefined;

export const callActionRouter = new ModuleRouter('/api/v1/call-actions', {
  tag: 'In-app Calls - lock screen actions',
  tagDescription:
    'Check or decline an incoming call from the phone\'s own call screen while the app is closed. ' +
    'No login token: send the `callToken` from the incoming-call push as the `X-Call-Token` header. ' +
    'It is valid for that one call and callee only.',
  roles: [UserType.RESIDENT, UserType.GUARD, UserType.SOCIETY_ADMIN],
});

callActionRouter
  .add({
    method: 'get',
    path: '/:id',
    public: true,
    summary: 'Call status (X-Call-Token)',
    description: 'Polled by the callee\'s phone while its call screen rings with the app closed, to stop ringing once the call is cancelled, answered elsewhere or missed.',
    params: idParam,
    response: callActionItem,
    errors: [401],
    handler: async (req: Request, res: Response) => ok(res, await svc.statusByToken(req.valid.params.id, token(req))),
  })
  .add({
    method: 'post',
    path: '/:id/reject',
    public: true,
    summary: 'Decline an incoming call (X-Call-Token)',
    description: 'Same as POST /api/v1/calls/:id/reject. A call that is no longer ringing returns its current status instead of 409.',
    params: idParam,
    response: callActionItem,
    status: 200,
    errors: [401],
    handler: async (req: Request, res: Response) => ok(res, await svc.actByToken(req.valid.params.id, token(req), 'REJECTED')),
  })
  .add({
    method: 'post',
    path: '/:id/end',
    public: true,
    summary: 'End a call (X-Call-Token)',
    description: 'Same as POST /api/v1/calls/:id/end, for "Hang up" on the ongoing-call notification when the app\'s screen is gone. Idempotent.',
    params: idParam,
    response: callActionItem,
    status: 200,
    errors: [401],
    handler: async (req: Request, res: Response) => ok(res, await svc.actByToken(req.valid.params.id, token(req), 'ENDED')),
  });
