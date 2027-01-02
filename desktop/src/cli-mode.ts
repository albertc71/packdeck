import fs from "node:fs";

export type CliInvocation = { mode: "gui" } | { mode: "cli"; args: string[] };

export interface DesktopTarget {
  executable: string;
  args: string[];
}

// Launcher switches that Packdeck's Linux shim or electron-builder's AppRun may prepend before --cli.
const HEADLESS_SWITCHES = new Set(["--no-sandbox", "--ozone-platform=headless", "--disable-gpu", "--log-level=3"]);

// Only a leading --cli (optionally preceded by the shim's headless Linux Chromium switches) enters CLI mode,
// so GUI launches and later arguments (such as a skill name or prompt containing "--cli") never hijack startup.
export function parseCliInvocation(argv: string[], isPackaged: boolean): CliInvocation {
  let index = 1;
  while (index < argv.length && HEADLESS_SWITCHES.has(argv[index])) index += 1;
  if (!isPackaged) index += 1;
  while (index < argv.length && HEADLESS_SWITCHES.has(argv[index])) index += 1;
  const userArgs = argv.slice(index);
  if (userArgs[0] !== "--cli") return { mode: "gui" };
  const rest = userArgs.slice(1);
  return { mode: "cli", args: rest[0] === "--" ? rest.slice(1) : rest };
}

function isSafePath(value: string): boolean {
  return value.length > 0 && !/[\0\r\n]/.test(value);
}

// Linux AppImages run from a transient /tmp/.mount_* directory, so the shim must target APPIMAGE instead.
export function resolveDesktopTarget(input: {
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (filePath: string) => boolean;
}): DesktopTarget {
  const platform = input.platform ?? process.platform;
  const exists = input.exists ?? fs.existsSync;
  if (platform === "linux" && input.isPackaged) {
    const appImage = input.env.APPIMAGE;
    if (appImage && isSafePath(appImage) && exists(appImage)) {
      return { executable: appImage, args: [] };
    }
  }
  return input.isPackaged
    ? { executable: input.execPath, args: [] }
    : { executable: input.execPath, args: [input.appPath] };
}

function flushStream(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve) => {
    try {
      const done = () => resolve();
      stream.write("", done);
    } catch {
      resolve();
    }
  });
}

// app.exit terminates without draining buffered pipe writes, which can truncate --json output.
export async function flushStdio(): Promise<void> {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}
