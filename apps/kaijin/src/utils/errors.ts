export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function badRequest(message: string, code = 'BAD_REQUEST', details?: unknown): AppError {
  return new AppError(code, message, 400, details);
}

export function unauthorized(message = 'Invalid or missing bridge token'): AppError {
  return new AppError('UNAUTHORIZED', message, 401);
}

export function forbidden(message: string, code = 'FORBIDDEN'): AppError {
  return new AppError(code, message, 403);
}

export function notFound(message: string, code = 'NOT_FOUND'): AppError {
  return new AppError(code, message, 404);
}

export function conflict(message: string, code = 'CONFLICT'): AppError {
  return new AppError(code, message, 409);
}

export function serviceUnavailable(
  message: string,
  code = 'SERVICE_UNAVAILABLE',
): AppError {
  return new AppError(code, message, 503);
}
