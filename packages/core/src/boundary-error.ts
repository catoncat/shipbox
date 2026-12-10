export class BoundaryValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'BoundaryValidationError';
    this.code = code;
    this.status = status;
  }
}

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

export function parseAppId(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().slice(0, 64).toLowerCase() : '';
  if (!APP_ID_RE.test(s)) {
    throw new BoundaryValidationError('invalid_app_id', 'appId must match /^[a-z0-9][a-z0-9_-]{1,47}$/');
  }
  return s;
}
