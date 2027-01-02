// Semantic exit codes and structured --json error responses shared by the CLI and its schema.
import { cliCodeOf, visible, type CliErrorCode } from "./store.ts";

export type { CliErrorCode };

export const EXIT_CODES = {
  OK: 0,
  RUNTIME_ERROR: 1,
  CHECK_FAILED: 2,
  NOT_FOUND: 3,
  REFUSED: 4,
  CONFLICT: 5,
  INVALID_USAGE: 64,
} as const;

export interface CliExitCodeInfo {
  code: number;
  name: "OK" | CliErrorCode;
  description: string;
}

export const CLI_EXIT_CODE_TABLE: readonly CliExitCodeInfo[] = [
  { code: EXIT_CODES.OK, name: "OK", description: "Command succeeded (including --help, --version, and schema)." },
  { code: EXIT_CODES.RUNTIME_ERROR, name: "RUNTIME_ERROR", description: "Runtime, I/O, or verification mismatch failure." },
  { code: EXIT_CODES.CHECK_FAILED, name: "CHECK_FAILED", description: "Check failed (doctor --check findings or trigger test --expect mismatch)." },
  { code: EXIT_CODES.NOT_FOUND, name: "NOT_FOUND", description: "Requested pack, profile, skill, hook, agent, command, draft, binding, or file was not found." },
  { code: EXIT_CODES.REFUSED, name: "REFUSED", description: "Refused by policy, lock, approval, safety check, or non-interactive terminal requirement." },
  { code: EXIT_CODES.CONFLICT, name: "CONFLICT", description: "Stale preview or digest, concurrent change, or existing resource conflict." },
  { code: EXIT_CODES.INVALID_USAGE, name: "INVALID_USAGE", description: "Unknown command or flag, missing or invalid value, or conflicting options (POSIX EX_USAGE)." },
];

export interface CliJsonError {
  ok: false;
  error: {
    code: CliErrorCode;
    exitCode: number;
    message: string;
    notices?: string[];
  };
}

export interface ClassifiedCliError {
  code: CliErrorCode;
  exitCode: number;
  message: string;
}

const CODE_TO_EXIT: Record<CliErrorCode, number> = {
  RUNTIME_ERROR: EXIT_CODES.RUNTIME_ERROR,
  CHECK_FAILED: EXIT_CODES.CHECK_FAILED,
  NOT_FOUND: EXIT_CODES.NOT_FOUND,
  REFUSED: EXIT_CODES.REFUSED,
  CONFLICT: EXIT_CODES.CONFLICT,
  INVALID_USAGE: EXIT_CODES.INVALID_USAGE,
};

export function classifyCliError(error: unknown): ClassifiedCliError {
  const message = error instanceof Error ? error.message : String(error);
  const code: CliErrorCode = cliCodeOf(error) ?? "RUNTIME_ERROR";
  return { code, exitCode: CODE_TO_EXIT[code], message };
}

export function formatCliJsonError(classified: ClassifiedCliError, notices: readonly string[] = []): string {
  const cleanNotices = notices.map((line) => visible(line)).filter(Boolean);
  const payload: CliJsonError = {
    ok: false,
    error: {
      code: classified.code,
      exitCode: classified.exitCode,
      message: visible(classified.message),
      ...(cleanNotices.length ? { notices: cleanNotices } : {}),
    },
  };
  return JSON.stringify(payload, null, 2);
}
