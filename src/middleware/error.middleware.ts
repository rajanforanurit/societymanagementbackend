import { randomUUID } from 'crypto';
import { ErrorRequestHandler, RequestHandler } from 'express';
import { ApiError } from '../common/utils/apiError';
import { logger } from '../common/utils/logger';
import { env } from '../config/env';
import { ErrorLog } from '../modules/super-admin/super-admin.model';

export const requestContext: RequestHandler = (req, res, next) => {
  req.requestId = (req.headers['x-request-id'] as string) || randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
};

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new ApiError(404, 'ROUTE_NOT_FOUND', 'The requested resource was not found'));
};

const normalize = (err: any): ApiError => {
  if (err instanceof ApiError) return err;
  if (err?.type === 'entity.parse.failed') return ApiError.badRequest('Malformed JSON body', 'MALFORMED_JSON');
  if (err?.type === 'entity.too.large') return new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  if (err?.name === 'ValidationError' && err.errors) {
    return ApiError.validation(Object.values<any>(err.errors).map((e) => ({
      path: e.path,
      message: e.kind === 'required' ? 'Required' : 'Invalid value',
      code: e.kind,
    })));
  }
  if (err?.name === 'CastError') return ApiError.badRequest('Check your selection and try again.', 'INVALID_ID');
  if (err?.code === 11000) return ApiError.conflict('This record already exists.', 'DUPLICATE_KEY');
  if (err?.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') return new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Please choose a smaller file.');
    return ApiError.badRequest('Please choose a different file and try again.', 'UPLOAD_ERROR');
  }
  if (err?.name === 'TokenExpiredError' || err?.name === 'JsonWebTokenError') return ApiError.unauthorized('Invalid or expired token', 'TOKEN_INVALID');
  if (String(err?.message ?? '').startsWith('Tenant isolation violation')) return new ApiError(500, 'TENANT_GUARD', 'Internal server error');
  return new ApiError(500, 'INTERNAL_ERROR', 'Internal server error');
};

// Keep business messages and structured field hints, never transport diagnostics.
const technical = /:\/\/|(?:^|\s)\/(?:api|home|usr|var|app)\/|\b(?:localhost|azurewebsites|stack trace|traceback|authorization|bearer|E11000|ECONN\w+)\b|\w+(?:Exception|Error)\b|\bat\s+\S+\s*\(|\.(?:js|ts|dart):\d+|<(?:!doctype|html)\b/i;

function publicError(error: ApiError) {
  const { status, code, message, details } = error;
  if (status >= 500) return { code, message: 'Something went wrong on our side. Please try again shortly.' };
  const safeMessage = technical.test(message) || message.length > 300
    ? 'We could not complete that request. Check the details and try again.'
    : message;
  if (details != null) {
    try {
      const serialized = JSON.stringify(details);
      if (serialized && !technical.test(serialized) && !/"(?:stack|trace|cause|accessToken|refreshToken)"\s*:/i.test(serialized)) {
        return { code, message: safeMessage, details };
      }
    } catch {
      // Omit non-serializable diagnostics without changing the status.
    }
  }
  return { code, message: safeMessage };
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const apiError = normalize(err);
  if (apiError.status >= 500) {
    logger.error('request_failed', { requestId: req.requestId, method: req.method, path: req.path, code: apiError.code, stack: env.isProd ? undefined : err?.stack });
  }
  if (apiError.status >= 500 || [401, 403, 429].includes(apiError.status)) {
    ErrorLog.create({
      requestId: req.requestId,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status: apiError.status,
      code: apiError.code,
      message: apiError.message,
      stack: apiError.status >= 500 ? String(err?.stack ?? '').slice(0, 4000) : undefined,
      userId: req.auth?.userId,
      societyId: req.auth?.societyId,
      ip: req.ip,
    }).catch(() => undefined);
  }
  res.status(apiError.status).json({
    success: false,
    error: publicError(apiError),
    requestId: req.requestId,
  });
};
