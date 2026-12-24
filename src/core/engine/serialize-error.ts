import type { SerializedError } from './events.ts';
import { bigintReplacer } from './json.ts';

const MAX_CAUSE_DEPTH = 10;

const describeNonError = (value: unknown): string => {
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value, bigintReplacer);
    } catch {
      return '[unserializable object]';
    }
  }

  return String(value);
};

// execa results (and ExecaError) carry a one-line shortMessage; their message embeds the full output.
const getExecaShortMessage = (value: object): string | undefined => {
  const { shortMessage } = value as { shortMessage?: unknown };

  return typeof shortMessage === 'string' ? shortMessage : undefined;
};

const serializeCauseChain = (value: unknown, depth: number, seen: Set<object>): SerializedError => {
  if (typeof value !== 'object' || value === null) {
    return { name: 'NonError', message: describeNonError(value) };
  }

  seen.add(value);
  const shortMessage = getExecaShortMessage(value);
  if (!(value instanceof Error) && shortMessage === undefined) {
    return { name: 'NonError', message: describeNonError(value) };
  }

  const { name, message, code, exitCode, signal, stack, cause } = value as Record<string, unknown>;
  // A cyclic or over-deep cause chain is cut off rather than serialized forever.
  const followCause =
    cause !== undefined &&
    depth < MAX_CAUSE_DEPTH &&
    !(typeof cause === 'object' && cause !== null && seen.has(cause));

  return {
    name: typeof name === 'string' ? name : 'Error',
    message: shortMessage ?? (typeof message === 'string' ? message : ''),
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof exitCode === 'number' ? { exitCode } : {}),
    ...(typeof signal === 'string' ? { signal } : {}),
    ...(typeof stack === 'string' ? { stack } : {}),
    ...(followCause ? { cause: serializeCauseChain(cause, depth + 1, seen) } : {}),
  };
};

/** Converts any thrown value into a JSON-safe error record, following `cause`. Never throws. */
export const serializeError = (err: unknown): SerializedError =>
  serializeCauseChain(err, 0, new Set());

/**
 * The message of the innermost Error in the `cause` chain — the real reason behind wrappers like
 * the scheduler's "Node failed". Falls back to `String(err)` for non-Errors.
 */
export const getRootErrorMessage = (err: unknown): string => {
  if (!(err instanceof Error)) {
    return String(err);
  }

  const seen = new Set<unknown>([err]);
  let current: Error = err;
  while (current.cause instanceof Error && !seen.has(current.cause)) {
    seen.add(current.cause);
    current = current.cause;
  }

  return getExecaShortMessage(current) ?? current.message;
};
