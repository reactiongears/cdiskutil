import type { AppError, ErrorCode } from '@shared/contracts';

/** The plan and confirmation failures the sheet explains inline, each with a Re-plan recovery. */
const PLAN_ERROR_COPY = {
  PLAN_EXPIRED: 'This plan expired. Re-plan to review the items again.',
  PLAN_STALE: 'Your disk changed since this plan was made. Re-plan to continue.',
  PLAN_HASH_MISMATCH: 'The plan changed since it was shown. Re-plan to continue.',
  BUSY: 'Another cleanup is running. Re-plan once it has finished.',
  TOKEN_INVALID: 'The confirmation is no longer valid. Re-plan to confirm again.',
  TYPED_CONFIRM_MISMATCH: 'A typed name did not match. Re-plan, then type it again.',
} as const satisfies Partial<Record<ErrorCode, string>>;

export type PlanErrorCode = keyof typeof PLAN_ERROR_COPY;

export interface PlanErrorView {
  /** Copy for the inline role='alert'. */
  text: string;
  /** Mapped codes offer Re-plan; anything else is shown as-is without it. */
  replan: boolean;
}

export function isPlanErrorCode(code: ErrorCode): code is PlanErrorCode {
  return Object.hasOwn(PLAN_ERROR_COPY, code);
}

export function planErrorView(error: AppError): PlanErrorView {
  if (isPlanErrorCode(error.code)) return { text: PLAN_ERROR_COPY[error.code], replan: true };
  return { text: error.message, replan: false };
}

export function planExpiredError(): AppError {
  return { code: 'PLAN_EXPIRED', message: PLAN_ERROR_COPY.PLAN_EXPIRED };
}
