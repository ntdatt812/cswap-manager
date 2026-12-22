import type { ExecutableResolutionFailure } from './executableResolver';
import type { ProcessFailureKind } from './processRunner';

export type ReadOnlyCommandId = 'version' | 'list' | 'status';
export type CliCommandId = ReadOnlyCommandId | 'switch' | 'manage' | 'auto' | 'config' | 'priority' | 'map' | 'transfer' | 'desktop' | 'tokens';

export type CliErrorKind =
  | 'executable-not-found'
  | 'invalid-executable-setting'
  | 'unsupported-executable'
  | 'permission-denied'
  | 'spawn-failed'
  | 'timeout'
  | 'cancelled'
  | 'output-limit'
  | 'non-zero-exit'
  | 'invalid-output'
  | 'unexpected-shape'
  | 'unexpected-error'
  | 'cli-reported-error'
  | 'invalid-request';

/**
 * A CLI failure that is safe to show and log. `detail` is already redacted and truncated; raw
 * stdout/stderr is never carried in an error.
 */
export interface CliError {
  readonly kind: CliErrorKind;
  readonly command?: CliCommandId;
  readonly exitCode?: number | null;
  readonly detail?: string;
  /** Error class name from the CLI's JSON error envelope (e.g. AccountNotFoundError). */
  readonly cliErrorType?: string;
}

export function cliError(kind: CliErrorKind, extra: Omit<CliError, 'kind'> = {}): CliError {
  return { kind, ...extra };
}

export function errorKindForProcessFailure(failure: ProcessFailureKind): CliErrorKind {
  switch (failure) {
    case 'not-found':
      return 'executable-not-found';
    case 'permission-denied':
      return 'permission-denied';
    case 'unsupported-executable':
      return 'unsupported-executable';
    case 'spawn-failed':
      return 'spawn-failed';
    case 'timeout':
      return 'timeout';
    case 'cancelled':
      return 'cancelled';
    case 'output-limit':
      return 'output-limit';
  }
}

export function errorKindForResolution(reason: ExecutableResolutionFailure): CliErrorKind {
  switch (reason) {
    case 'not-found':
      return 'executable-not-found';
    case 'unsupported-shim':
      return 'unsupported-executable';
    case 'setting-not-absolute':
    case 'setting-not-found':
    case 'setting-not-a-file':
      return 'invalid-executable-setting';
  }
}
