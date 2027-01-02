import { createHttpErrorHandler } from '../../util/httpErrorHandler';
import { sendError } from './errors';
import type { ErrorRequestHandler } from 'express';

const handleError = createHttpErrorHandler(sendError);

// Express can pass arbitrary values here. Even inspecting the prototype of a
// thrown object may fail. Leave those values to the shared error formatter.
function isUriError(error: unknown): boolean {
  try {
    return error instanceof URIError;
  } catch {
    return false;
  }
}

export const defaultErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (!res.headersSent && isUriError(error)) {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  return handleError(error, req, res, next);
};
