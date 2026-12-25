import { interpreterName } from "./dedupe.ts";

// What an interpreter does with one word of its command line: the word names the script, or the next one does, or no
// file is run at all; otherwise it is an option, given as how many of the words after it are its values.
type Reading = "script" | "script-next" | "no-script" | number;

const listed = (names: string) => new Set(names.split(/\s+/));

// Taken from node --help and by running each option in Node 22.18, 24.24 and 26.15. An option missing here counts as
// one without a value, as V8's many are, since V8 takes a value only after an equals sign.
const NODE_VALUES = listed(`-C -r --allow-fs-read --allow-fs-write --bench-isolation --bench-name-pattern --bench-reporter
  --bench-reporter-destination --bench-samples --bench-warmup --build-sea --build-snapshot-config --conditions
  --cpu-prof-dir --cpu-prof-interval --cpu-prof-name --debug-port --diagnostic-dir --disable-proto --disable-warning
  --dns-result-order --env-file --env-file-if-exists --experimental-default-type --experimental-loader
  --experimental-package-map --experimental-sea-config --experimental-test-isolation --experimental-test-tag-filter
  --heap-prof-dir --heap-prof-interval --heap-prof-name --heapsnapshot-near-heap-limit --heapsnapshot-signal
  --icu-data-dir --import --input-type --inspect-port --inspect-publish-uid --loader --localstorage-file
  --max-http-header-size --max-old-space-size-percentage --network-family-autoselection-attempt-timeout
  --openssl-config --process-timeout --redirect-warnings --report-dir --report-directory --report-filename
  --report-signal --require --secure-heap --secure-heap-min --snapshot-blob --test-concurrency
  --test-coverage-branches --test-coverage-exclude --test-coverage-functions --test-coverage-include
  --test-coverage-lines --test-global-setup --test-isolation --test-name-pattern --test-random-seed --test-reporter
  --test-reporter-destination --test-rerun-failures --test-shard --test-skip-pattern --test-timeout --title
  --tls-cipher-list --tls-keylog --trace-event-categories --trace-event-file-pattern --trace-require-module
  --unhandled-rejections --use-largepages --v8-pool-size --vfs-load --watch-kill-signal --watch-path`);

// Inline code, a package script and options that only print something. The config file options are here because Node's
// versions differ on whether the next word is their value.
const NODE_NO_SCRIPT = listed(`- -e -h -p -pe -v --completion-bash --config-file --eval --experimental-config-file
  --experimental-default-config-file --help --print --prof-process --run --v8-options --version`);

function nodeWord(word: string): Reading {
  if (word === "--") return "script-next";
  if (!word.startsWith("-")) return "script";
  const option = word.split("=", 1)[0].replaceAll("_", "-");
  if (NODE_NO_SCRIPT.has(option)) return "no-script";
  return !word.includes("=") && NODE_VALUES.has(option) ? 1 : 0;
}

function pythonWord(word: string): Reading {
  if (word === "--") return "script-next";
  if (!word.startsWith("-")) return "script";
  if (word === "--check-hash-based-pycs") return 1;
  if (word === "-" || word.startsWith("--")) return "no-script";
  // Options share one dash, as in -uW ignore, up to the first that takes the rest of the word or the next one.
  const [, letter, rest] = /([cmhV?WX])(.*)/s.exec(word) ?? [];
  if (letter === undefined) return 0;
  if (letter !== "W" && letter !== "X") return "no-script";
  return rest === "" ? 1 : 0;
}

function shellWord(word: string, shell: string, at: number): Reading {
  if (word === "--" || word === "-") return "script-next";
  if (!/^[-+]/.test(word)) return "script";
  if (/^--?(?:help|version)$/.test(word)) return "no-script";
  const takesFile = /^--?(?:rcfile|init-file)$/.test(word);
  // bash takes a long option after one dash too, but once a short option came before it, reads it as one letter each.
  if (/^-(?:debugger|init-file|login|noediting|noprofile|norc|posix|rcfile|restricted|verbose)$/.test(word)) {
    return at > 1 ? "no-script" : Number(takesFile);
  }
  if (word.startsWith("--")) return Number(takesFile || word === "--emulate");
  // zsh reads what follows an o in the same word as that option's name; the other shells take the next word for it.
  const letters = shell === "zsh" ? word.replace(/o.+$/s, "") : word;
  if (/[cs]/.test(letters)) return "no-script";
  return letters.match(shell === "zsh" ? /o/g : /o/gi)?.length ?? 0;
}

// Each switch as the shortest form PowerShell takes, then the rest of its name.
const POWERSHELL_VALUES = `config:urationname configurationfile cus:tompipename ep ex:ecutionpolicy if inp:utformat
  o:utputformat of settings:file w:indowstyle wd wo:rkingdirectory`;
const POWERSHELL_BARE = "i:nteractive l:ogin mta noe:xit nol:ogo noni:nteractive nop:rofile sta";

function powershellWord(word: string, shell: string): Reading {
  if (!/^[-/]/.test(word)) return "script";
  const name = word.replace(/^(?:--?|\/)/, "").toLowerCase();
  const isOneOf = (switches: string) => switches.split(/\s+/).some((item) => {
    const [shortest, rest = ""] = item.split(":");
    return name.startsWith(shortest) && `${shortest}${rest}`.startsWith(name);
  });
  if (isOneOf("f:ile")) return "script-next";
  // Windows PowerShell takes a version to run as; PowerShell 7 prints its own and stops.
  if (isOneOf(POWERSHELL_VALUES) || (shell === "powershell" && isOneOf("psc:onsolefile v:ersion"))) return 1;
  if (isOneOf(POWERSHELL_BARE)) return 0;
  // A slash starts a switch, but also a full path on Linux and macOS.
  return word.startsWith("/") ? "script" : "no-script";
}

const READERS: Record<string, (word: string, interpreter: string, at: number) => Reading> = {
  node: nodeWord,
  python: pythonWord,
  python3: pythonWord,
  pwsh: powershellWord,
  powershell: powershellWord,
};

// Which word of a command names the file it runs: its program, or the script an interpreter runs after its own
// options. It is -1 when no word does, and when that is not certain: the file is shown to someone deciding on the hook,
// so an option's value, such as node's --env-file .env, must not pass for the script. For Node that holds for the
// options of versions 22 to 26 listed above; the value of an option a later version adds would be taken for the script.
// An interpreter is known by its name alone, so a caller first rules out a script of its own with such a name.
export function scriptWordIndex(words: readonly string[]): number {
  const interpreter = words.length > 0 ? interpreterName(words[0]) : null;
  if (!interpreter) return words.length > 0 ? 0 : -1;
  const read = READERS[interpreter] ?? shellWord;
  for (let at = 1; at < words.length; at++) {
    const reading = read(words[at], interpreter, at);
    if (reading === "no-script") return -1;
    if (reading === "script") return at;
    if (reading === "script-next") return at + 1 < words.length ? at + 1 : -1;
    at += reading;
  }
  return -1;
}
