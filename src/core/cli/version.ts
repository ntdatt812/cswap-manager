export interface CliVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Normalized `major.minor.patch` text. */
  readonly text: string;
}

export type CompatibilityLevel = 'tested' | 'untested' | 'unknown';

export interface CompatibilityAssessment {
  readonly level: CompatibilityLevel;
  readonly version?: CliVersion;
}

/**
 * CLI release lines verified against this extension (source review + live probes, see
 * docs/CLI-CONTRACT.md): 1.1.x was the development baseline, 1.2.0 to 1.8.0 were re-verified.
 */
export const TESTED_CLI_LINES: ReadonlyArray<{ readonly major: number; readonly minor: number }> = [
  { major: 1, minor: 1 },
  { major: 1, minor: 2 },
  { major: 1, minor: 3 },
  { major: 1, minor: 4 },
  { major: 1, minor: 5 },
  { major: 1, minor: 6 },
  { major: 1, minor: 7 },
  { major: 1, minor: 8 },
];

/** Parses the output of `cswap --version` (observed: `cswap 1.1.0`). */
export function parseCliVersion(stdout: string): CliVersion | undefined {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?=$|[\s+-])/m.exec(stdout.trim());
  if (!match) {
    return undefined;
  }
  const [major, minor, patch] = [match[1], match[2], match[3]].map((part) => Number(part));
  if (major === undefined || minor === undefined || patch === undefined) {
    return undefined;
  }
  return { major, minor, patch, text: `${major}.${minor}.${patch}` };
}

/**
 * Compatibility is advisory: parsing is tolerant, so an untested version is still used, but the UI
 * and diagnostics should say so.
 */
export function assessCompatibility(version: CliVersion | undefined): CompatibilityAssessment {
  if (version === undefined) {
    return { level: 'unknown' };
  }
  const tested = TESTED_CLI_LINES.some((line) => line.major === version.major && line.minor === version.minor);
  return { level: tested ? 'tested' : 'untested', version };
}

/**
 * `cswap login` (1.3): signs in to an account through Claude Code in a scratch profile and stores it,
 * leaving the login Claude Code uses alone; `cswap login <slot>` signs a stored account in again.
 */
export function supportsSignIn(version: CliVersion | undefined): boolean {
  return atLeast(version, 1, 3);
}

/**
 * `cswap desktop <slot>` (a Claude Desktop window per account, experimental, macOS and Windows) and
 * `cswap rc <slot>` (Claude Code Remote Control as an account) came in 1.5.
 */
export function supportsDesktopAndRemoteControl(version: CliVersion | undefined): boolean {
  return atLeast(version, 1, 5);
}

/**
 * The installed cswap's version. `enough` is what the caller needs: a version known from an earlier
 * read is used only when it is enough, else cswap is asked again, since it may have been upgraded
 * outside the extension since.
 */
export type CswapVersionProvider = (enough: (version: CliVersion | undefined) => boolean) => Promise<CliVersion | undefined>;

/** `cswap tokens` (token counts per account and prompt) and `list`'s `usableAt` came in 1.6. */
export function supportsTokenCounts(version: CliVersion | undefined): boolean {
  return atLeast(version, 1, 6);
}

function atLeast(version: CliVersion | undefined, major: number, minor: number): boolean {
  return version !== undefined && (version.major > major || (version.major === major && version.minor >= minor));
}

/** `1.3` for 1.3.0: a release line, as `TESTED_CLI_LINES` lists them. */
export function releaseLine(version: CliVersion): string {
  return `${version.major}.${version.minor}`;
}

/**
 * Whether moving to `latest` stays on ground this extension was tested on: a release line in
 * `TESTED_CLI_LINES`, or a patch of the line already in use. Several commands read cswap's text
 * output (add, priority, map, export, import), which a new line may change.
 */
export function upgradeTested(current: CliVersion, latest: CliVersion): boolean {
  return assessCompatibility(latest).level === 'tested' || releaseLine(latest) === releaseLine(current);
}
