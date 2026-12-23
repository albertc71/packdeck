// The library as the window last showed it, kept beside the app's own settings so the next launch can draw it while the
// engine checks the files. It is only ever drawn: every request still goes to the engine, which reads the files.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Homes } from "../../src/types.ts";

const SAVE_DELAY_MS = 1000;

// The panel draws a saved library without checking its shape, so only the very engine that made one, reading the same
// folders, may hand it back.
export async function libraryKey(engineFile: string, homes: Homes): Promise<string> {
  return createHash("sha256").update(await fs.promises.readFile(engineFile)).update(JSON.stringify(homes)).digest("hex");
}

export function createLastLibrary(file: string, key: Promise<string>) {
  let known: string | undefined;
  key.then((value) => { known = value; }, () => { /* without a key nothing is kept or handed back */ });
  // Read at launch, before the window asks and before this launch can replace the file.
  const saved = Promise.all([key, fs.promises.readFile(file, "utf8")]).then(
    ([own, text]) => (text.startsWith(`${own}\n`) ? text.slice(own.length + 1) : null),
    () => null,
  );
  let latest: object | undefined;
  let written: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function save(): void {
    clearTimeout(timer);
    timer = undefined;
    if (!latest || known === undefined) return;
    const text = JSON.stringify(latest);
    if (text === written) return;
    const temporary = `${file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temporary, `${known}\n${text}`, { mode: 0o600 });
      fs.renameSync(temporary, file);
      written = text;
    } catch {
      // The next launch then shows its loading screen, as a first launch does.
    }
  }

  return {
    // A window opened again while the app runs, as on macOS or from the tray, gets what this launch last saw.
    read: async (): Promise<string | null> => (latest ? JSON.stringify(latest) : saved),
    keep(library: object): void {
      latest = library;
      timer ??= setTimeout(save, SAVE_DELAY_MS);
    },
    // For the quit, which may come before the delay ends.
    flush(): void {
      if (timer !== undefined) save();
    },
  };
}
