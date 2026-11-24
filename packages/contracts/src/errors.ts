/* Коды ошибок домена и сервера: единый источник сообщений. */

export type DomainErrorCode =
  | 'SCHEMA_INVALID'
  | 'GEOMETRY_INVALID'
  | 'CATALOG_MISSING'
  | 'OWNERSHIP_CONFLICT'
  | 'MANUAL_EDIT_CONFLICT'
  | 'MODULE_NOT_FOUND'
  | 'MODULE_ID_TAKEN'
  | 'MODULE_ID_UNKNOWN'
  | 'AMBIGUOUS_PLAN'
  | 'UNSUPPORTED_OPERATION'
  | 'PRECONDITION_FAILED'
  | 'SCENE_MISMATCH'
  | 'READBACK_MISMATCH'
  | 'APPLY_TIMEOUT'
  | 'OUTCOME_UNKNOWN';

export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'DomainError';
  }
}

/** Ошибка валидации с JSON-path — их получает LLM для исправления плана. */
export interface ValidationIssue {
  path: string;
  code: DomainErrorCode | 'TYPE' | 'RANGE' | 'REQUIRED';
  message: string;
}

export function issue(path: string, code: ValidationIssue['code'], message: string): ValidationIssue {
  return { path, code, message };
}
