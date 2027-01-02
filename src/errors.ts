export type CliErrorCode =
  | "RUNTIME_ERROR"
  | "CHECK_FAILED"
  | "NOT_FOUND"
  | "REFUSED"
  | "CONFLICT"
  | "INVALID_USAGE";

export class PackdeckError extends Error {
  readonly cliCode?: CliErrorCode;
  constructor(message: string, codeOrOptions?: CliErrorCode | (ErrorOptions & { code?: CliErrorCode })) {
    const options = typeof codeOrOptions === "string" ? undefined : codeOrOptions;
    super(message, options);
    this.name = "PackdeckError";
    this.cliCode = typeof codeOrOptions === "string" ? codeOrOptions : codeOrOptions?.code;
  }
}

export function cliCodeOf(error: unknown): CliErrorCode | undefined {
  if (error instanceof PackdeckError) return error.cliCode;
  if (error instanceof Error) {
    const code = (error as { cliCode?: unknown }).cliCode;
    if (typeof code === "string") return code as CliErrorCode;
  }
  return undefined;
}

export function combineCliErrorCodes(codes: ReadonlyArray<CliErrorCode | undefined>): CliErrorCode {
  if (codes.some((code) => code === "CONFLICT")) return "CONFLICT";
  if (codes.some((code) => code === undefined || code === "RUNTIME_ERROR")) return "RUNTIME_ERROR";
  if (codes.some((code) => code === "REFUSED")) return "REFUSED";
  if (codes.some((code) => code === "INVALID_USAGE")) return "INVALID_USAGE";
  if (codes.length > 0 && codes.every((code) => code === "NOT_FOUND")) return "NOT_FOUND";
  return "RUNTIME_ERROR";
}
