/**
 * Domain error hierarchy.
 *
 * Routes catch `AppError` and translate to structured HTTP responses.
 * Anything else bubbles to a generic 500 with no internal detail leaked.
 */

export type ErrorCategory =
  | "validation"
  | "auth"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "freemium_limit"
  | "upstream"
  | "internal";

export interface AppErrorJson {
  type: ErrorCategory;
  code: string;
  message: string;
  details?: unknown;
}

export class AppError extends Error {
  public readonly category: ErrorCategory;
  public readonly code: string;
  public readonly httpStatus: number;
  public readonly details?: unknown;

  constructor(args: {
    category: ErrorCategory;
    code: string;
    message: string;
    httpStatus: number;
    details?: unknown;
  }) {
    super(args.message);
    this.name = "AppError";
    this.category = args.category;
    this.code = args.code;
    this.httpStatus = args.httpStatus;
    this.details = args.details;
  }

  toJson(): AppErrorJson {
    return {
      type: this.category,
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

// -----------------------------------------------------------------------------
// Pre-baked factories
// -----------------------------------------------------------------------------
export const Errors = {
  validation: (code: string, message: string, details?: unknown) =>
    new AppError({ category: "validation", code, message, httpStatus: 400, details }),

  auth: (code: string, message: string) =>
    new AppError({ category: "auth", code, message, httpStatus: 401 }),

  notFound: (code: string, message: string) =>
    new AppError({ category: "not_found", code, message, httpStatus: 404 }),

  conflict: (code: string, message: string) =>
    new AppError({ category: "conflict", code, message, httpStatus: 409 }),

  rateLimited: (code: string, message: string) =>
    new AppError({ category: "rate_limited", code, message, httpStatus: 429 }),

  freemiumLimit: (message: string, details?: unknown) =>
    new AppError({
      category: "freemium_limit",
      code: "freemium_product_limit_reached",
      message,
      httpStatus: 402,
      details,
    }),

  upstream: (code: string, message: string) =>
    new AppError({ category: "upstream", code, message, httpStatus: 502 }),

  internal: (code: string, message: string, details?: unknown) =>
    new AppError({ category: "internal", code, message, httpStatus: 500, details }),
};

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
