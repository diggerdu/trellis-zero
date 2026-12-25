export const EXIT_CODES = {
  OK: 0,
  GENERAL_ERROR: 1,
  VALIDATION_ERROR: 2,
  CONFLICT: 3,
  HOOK_REENTRANCY: 4,
  HOOK_REJECTED: 5,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface ErrorDetails {
  field?: string;
  actual?: number;
  limit?: number;
  unit?: "codepoints" | "bytes" | "items";
  hint?: string;
  current_rev?: number;
  expected_rev?: number;
  owner?: string | null;
  claimed_at?: string | null;
  status?: string;
  cycle?: string[];
  hook?: string;
  path?: string;
  [key: string]: unknown;
}

export interface SerializedError {
  code: string;
  message: string;
  field?: string;
  actual?: number;
  limit?: number;
  unit?: "codepoints" | "bytes" | "items";
  hint?: string;
  details?: Record<string, unknown>;
}

const MAX_ERROR_MESSAGE_CHARS = 400;

function boundText(text: string, max = MAX_ERROR_MESSAGE_CHARS): string {
  const cp = Array.from(text);
  if (cp.length <= max) return text;
  return `${cp.slice(0, max - 1).join("")}…`;
}

export class TrellisError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly details: ErrorDetails;

  constructor(
    code: string,
    message: string,
    exitCode: ExitCode = EXIT_CODES.GENERAL_ERROR,
    details: ErrorDetails = {},
  ) {
    super(boundText(message));
    this.name = "TrellisError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }

  toJSON(): SerializedError {
    const { field, actual, limit, unit, hint, ...rest } = this.details;
    const out: SerializedError = {
      code: this.code,
      message: this.message,
    };
    if (field !== undefined) out.field = field;
    if (actual !== undefined) out.actual = actual;
    if (limit !== undefined) out.limit = limit;
    if (unit !== undefined) out.unit = unit;
    if (hint !== undefined) out.hint = boundText(hint, 240);
    if (Object.keys(rest).length > 0) out.details = rest;
    return out;
  }
}

export class ValidationError extends TrellisError {
  constructor(message: string, details: ErrorDetails = {}, code = "VALIDATION_ERROR") {
    super(code, message, EXIT_CODES.VALIDATION_ERROR, details);
    this.name = "ValidationError";
  }
}

export class ConflictError extends TrellisError {
  constructor(code: string, message: string, details: ErrorDetails = {}) {
    super(code, message, EXIT_CODES.CONFLICT, details);
    this.name = "ConflictError";
  }
}

export class HookReentrancyError extends TrellisError {
  constructor(op: string) {
    super(
      "HOOK_REENTRANCY",
      `Refusing write operation "${op}" inside an active pre-write hook to prevent lock deadlock.`,
      EXIT_CODES.HOOK_REENTRANCY,
      { hint: "Pre-write hooks may run read-only commands, not structured write commands." },
    );
    this.name = "HookReentrancyError";
  }
}

export class HookRejectedError extends TrellisError {
  constructor(hookName: string, message: string, details: ErrorDetails = {}) {
    super("HOOK_REJECTED", message, EXIT_CODES.HOOK_REJECTED, { ...details, hook: hookName });
    this.name = "HookRejectedError";
  }
}

export class NotFoundError extends TrellisError {
  constructor(code: string, message: string, details: ErrorDetails = {}) {
    super(code, message, EXIT_CODES.GENERAL_ERROR, details);
    this.name = "NotFoundError";
  }
}

export class PathSecurityError extends TrellisError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("PATH_SECURITY_ERROR", message, EXIT_CODES.VALIDATION_ERROR, details);
    this.name = "PathSecurityError";
  }
}
