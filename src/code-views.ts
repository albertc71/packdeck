import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { atomicWrite, atomicWriteSettings, LOCK_WARNING, withLibraryLock, withWriteLock } from "./transaction.ts";
import { pluginRecoveryPending } from "./plugin-writes.ts";
import { applyFileSet, loadPlugins } from "./plugins.ts";
import { affected, assertHarnessOn, bindHarness, harnessSkills, readRecords, readSettings, RECORD_FILE, recordText, switchEntry, switchRecord, templates, type Binding, type Template } from "./harness-switch.ts";
import { homesFromEnv } from "./paths.ts";
import type { Homes } from "./types.ts";
import { isSkillMember, loadPacks, loadProfiles, PackdeckError } from "./store.ts";
import { bounded, copyPackage, hash, installed, slug, type Kind } from "./view-package.ts";

const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const revoked = "Code off. Review this installation again in Plugins.";
const uncertain = "Code withdrawal could not be confirmed. Do not run code until you repair storage and run Restore.";
const stale = () => new PackdeckError("This plugin review or view is no longer current", "CONFLICT");
const uuid = () => randomBytes(16).toString("hex");
const root = (home: string) => path.join(home, ".code-views");
const permits = (home: string) => path.join(root(home), "permissions");
const seal = (home: string, id: string) => path.join(root(home), `.seal-${slug(id)}`);
const blocked = (home: string) => path.join(home, ".code-withdrawal-failed");
function failedWithdrawal(home: string, cause: unknown): never {
  try {
    fs.writeFileSync(blocked(home), "Restore before running any code", { mode: 0o600, flag: "wx", flush: true });
    sync(home);
  } catch { /* Read-only storage also fails the required writable launch check. */ }
  throw new PackdeckError(uncertain, { cause });
}
const active = (home: string) => path.join(root(home), "running");
const warning = (home: string) => exists(active(home)) ? "A worker may still be stopping. Its result cannot be used; stop not confirmed." : "";

function plain(dir: string) {
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) throw new PackdeckError("Code storage needs a plain local folder", "REFUSED");
}
function sync(dir: string) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function publish(file: string, text: string) {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${randomUUID()}`);
  fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
  try { fs.renameSync(temp, file); sync(dir); }
  finally { fs.rmSync(temp, { force: true }); }
}

// Withdrawal is a deletion, not an edit of a journalled preference. Even an
// unreadable grant or a missing package can be withdrawn without parsing either.
function forget(home: string, id: string) {
  const file = path.join(permits(home), slug(id));
  try {
    // Separate parents let either deletion block execution if the other fails.
    let failure;
    try {
      if (exists(seal(home, id))) {
        fs.unlinkSync(seal(home, id));
        sync(root(home));
      }
    } catch (error) { failure = error; }
    if (failure && !exists(permits(home))) throw failure;
    if (!exists(permits(home))) return;
    plain(permits(home));
    if (exists(file)) {
      fs.unlinkSync(file);
      sync(permits(home));
    }
    if (failure) throw failure;
  } catch (cause) { failedWithdrawal(home, cause); }
}

// Whether withdrawViews has a yes to take back.
export function viewsAllowed(home: string): boolean {
  try { return fs.readdirSync(permits(path.resolve(home))).length > 0; } catch { return false; }
}

// Called with the library lock held, before recovery reads any saved settings.
export function withdrawViews(home: string) {
  home = path.resolve(home);
  try {
    if (!exists(root(home))) {
      if (exists(blocked(home))) throw new PackdeckError(uncertain);
      return "";
    }
    plain(root(home));
    if (exists(permits(home))) {
      const retired = path.join(root(home), `.withdrawn-${uuid()}`);
      fs.renameSync(permits(home), retired);
      sync(root(home));
      fs.rmSync(retired, { recursive: true });
    }
    if (exists(blocked(home))) {
      fs.unlinkSync(blocked(home));
      sync(home);
    }
    return warning(home);
  } catch (cause) { failedWithdrawal(home, cause); }
}

type Scope = ReturnType<typeof installed>["scope"] & { binding?: Binding };
type Mode = "review" | "on" | "off";
function ticket(scope: Scope, mode: Mode, generation: string) {
  const body = { scope, mode, generation };
  return JSON.stringify({ ...body, checksum: hash(JSON.stringify(body)) });
}

function summaries(home: string) {
  const profiles = loadProfiles(home).filter(p => p.on);
  const result: { pack: string; name: string; relativePath: string | undefined; enabled: boolean }[] = [];
  for (const pack of loadPacks(home)) {
    for (const skill of pack.skills) {
      const { name, relativePath } = skill;
      if (typeof name !== "string" || name.length > 256 || typeof pack.id !== "string" || pack.id.length > 512 ||
          (relativePath !== undefined && (typeof relativePath !== "string" || relativePath.length > 1024))) throw new PackdeckError("Invalid library summary");
      const enabled = profiles.some(p => p.members.some(m => isSkillMember(m) && m.packId === pack.id && (!m.skillName || (m.skillName === name && (!m.relativePath || m.relativePath === relativePath)))));
      result.push({ pack: pack.id, name, relativePath, enabled });
      if (result.length === 256) return result;
    }
  }
  return result;
}

export type Invoke = typeof import("../runner/client.ts").invoke;
// One run's own authority: verify throws once the person's yes no longer covers it, and is called while holding the
// library lock, before anything is done with the result; watch reports that as soon as it can be seen.
export interface CodeRun {
  scope: Scope;
  generation: string;
  verify: () => void;
  watch: (withdrawn: () => void) => () => void;
}
export function codeViews(folder: string, environment: () => Homes = () => homesFromEnv(process.env)) {
  const home = path.resolve(folder);
  const homes = () => ({ ...environment(), packdeck: home });
  const file = (id: string) => path.join(root(home), `${slug(id)}.pkg`);
  const grant = (id: string) => path.join(permits(home), slug(id));
  // A change that finished keeps its result when the lock cannot be released afterwards; notices() says so once.
  let lockTrouble = false;
  const released = <T,>(result: T): T => {
    lockTrouble = true;
    return result;
  };
  function lock<T>(fn: () => T) {
    fs.mkdirSync(home, { recursive: true });
    plain(home);
    return withLibraryLock(home, () => {
      if (exists(root(home))) plain(root(home));
      return fn();
    }, released);
  }
  function ready(id: string) {
    if (process.platform !== "linux" || process.arch !== "x64") throw new PackdeckError("Code off: only the Linux x64 worker is verified", "REFUSED");
    if (exists(blocked(home))) throw new PackdeckError("Code off. Repair storage and run Restore before using code.", "REFUSED");
    if (pluginRecoveryPending(home)) throw new PackdeckError("Finish interrupted library recovery before using code", "REFUSED");
    if (loadPlugins(home).extra.some(entry => (entry as { id?: unknown })?.id === id)) {
      forget(home, id);
      throw new PackdeckError("Conflicting plugin record. Permission withdrawn.", "REFUSED");
    }
  }
  function write(scope: Scope, mode: Mode) {
    const generation = uuid();
    try {
      if (!exists(permits(home))) {
        fs.mkdirSync(permits(home), { mode: 0o700 });
        sync(root(home));
      }
      plain(permits(home));
      const data = ticket(scope, mode, generation);
      publish(grant(scope.id), data);
      // A copied-back ticket is a different file, even if its bytes match.
      publish(seal(home, scope.id), hash(bounded(grant(scope.id), 65536).stamp + data));
      return generation;
    } catch (error) { forget(home, scope.id); throw error; }
  }
  // A switch package's scope includes the target the host derives now, so a moved or replaced harness ends the permission.
  function bound(pkg: ReturnType<typeof installed>): { scope: Scope; module: Buffer } {
    if (pkg.scope.point !== "harness") return pkg;
    const { destination, template } = pkg.scope as unknown as { destination: string; template: Template };
    return { ...pkg, scope: { ...pkg.scope, binding: bindHarness(homes(), destination, template) } };
  }
  function current(id: string) {
    let pkg;
    try { pkg = installed(home, file(id), id); }
    catch (cause) {
      const missing = (cause as NodeJS.ErrnoException)?.code === "ENOENT" && !exists(file(id));
      forget(home, id);
      throw new PackdeckError("Package missing or damaged. Code off; remove it and add again.", { cause, ...(missing ? { code: "NOT_FOUND" as const } : {}) });
    }
    try { pkg = bound(pkg); }
    catch (cause) {
      if (exists(grant(id)) || exists(seal(home, id))) forget(home, id);
      throw cause;
    }
    if (exists(permits(home))) plain(permits(home));
    if (exists(grant(id))) {
      try {
        const { bytes: data, stamp } = bounded(grant(id), 65536);
        const { mode, generation } = JSON.parse(data.toString());
        if (["review", "on", "off"].includes(mode) && typeof generation === "string" && /^[a-f0-9]{32}$/.test(generation) &&
            data.equals(Buffer.from(ticket(pkg.scope, mode, generation))) &&
            bounded(seal(home, id), 64).bytes.toString() === hash(stamp + data.toString())) return { ...pkg, mode: mode as Mode, generation: generation as string };
      } catch { /* An unreadable permit must also be retired before a retry. */ }
      forget(home, id);
      throw new PackdeckError("Code or permission changed. Permission withdrawn.", "REFUSED");
    }
    if (exists(seal(home, id))) forget(home, id);
    return { ...pkg, mode: null, generation: null };
  }
  function info(id: string) {
    const { scope, mode } = current(id);
    if (exists(blocked(home))) throw new PackdeckError("Code off. Repair storage and run Restore before using code.", "REFUSED");
    return { ...scope, enabled: mode === "on", approved: mode === "on" || mode === "off" };
  }
  function authorize(id: string, generation?: string) {
    const pkg = current(id);
    if (pkg.mode !== "on" || !pkg.generation) throw new PackdeckError(revoked, "REFUSED");
    if (generation && pkg.generation !== generation) throw stale();
    ready(id);
    fs.accessSync(root(home), fs.constants.W_OK);
    fs.accessSync(permits(home), fs.constants.W_OK);
    return { ...pkg, generation: pkg.generation };
  }
  function choices(binding: Binding) {
    const { text } = readSettings(binding.file);
    const rows = harnessSkills(homes(), binding).map(({ name, directory, problem }) => {
      if (problem) return { name, directory, enabled: null, problem };
      try { return { name, directory, enabled: switchEntry(text, binding.template, name).enabled as boolean | null, problem: null }; }
      catch (error) { return { name, directory, enabled: null, problem: (error as Error).message }; }
    });
    if (!rows.some(row => row.enabled !== null)) throw new PackdeckError(rows.find(row => row.problem)?.problem ?? `${binding.name} has no skills to switch`);
    return rows;
  }
  // Runs the approved code for one skill and returns the change it may make, to be applied by a person's later press.
  async function propose(id: string, approved: string, row: { ref: string; name: string; directory: string }, invoke: Invoke, signal: AbortSignal) {
    return run(id, "harness", () => {
      const { scope } = authorize(id, approved);
      const binding = scope.binding!;
      const settings = readSettings(binding.file);
      const entry = switchEntry(settings.text, binding.template, row.name);
      const { form } = templates[binding.template];
      const input = { skill: row.ref, current: entry.enabled, desired: !entry.enabled, field: form === "list" ? "member" : "boolean" };
      // Everything that was read for the preview must still be what is there.
      const unchanged = () => {
        const now = readSettings(binding.file);
        if (now.stamp !== settings.stamp || now.text !== settings.text) throw new PackdeckError(`${binding.file} changed; choose the skill again`, "CONFLICT");
      };
      const still = () => {
        authorize(id, approved);
        assertHarnessOn(homes(), binding);
        unchanged();
        if (!harnessSkills(homes(), binding).some(skill => !skill.problem && skill.name === row.name && skill.directory === row.directory)) throw new PackdeckError(`${row.name} moved or changed; choose it again`, "CONFLICT");
      };
      return { input, unchanged: () => { still(); return true; }, state: { binding, settings, entry, form, unchanged, still } };
    }, invoke, signal, (value, { state: { binding, settings, entry, form, unchanged, still } }) => {
      const enabled = !entry.enabled;
      // Exactly the one matching change, written one way; any other skill, state or field is refused.
      const expected = form === "list" ? { skill: row.ref, member: !enabled } : { skill: row.ref, value: enabled };
      if (JSON.stringify(value) !== JSON.stringify(expected)) throw new PackdeckError("The plugin proposed something else than this one switch; nothing changed");
      const next = entry.write(enabled);
      if (next === settings.text || switchEntry(next, binding.template, row.name).enabled !== enabled) throw new PackdeckError("Packdeck could not make this one change safely; nothing changed");
      let used = false;
      return {
        skill: row.name, agent: binding.name, file: binding.file, field: binding.field.replace("<skill>", row.name), enabled,
        change: affected(settings.text, next),
        apply() {
          if (used) throw stale();
          used = true;
          fs.mkdirSync(home, { recursive: true });
          plain(home);
          return withWriteLock(home, () => {
            still();
            const records = readRecords(home);
            if (records.length >= 256) throw new PackdeckError("Run Restore before switching more skills; the record of switches is full", "REFUSED");
            const record = path.join(home, RECORD_FILE);
            const set = applyFileSet(home, `Switch ${row.name} ${enabled ? "on" : "off"} for ${binding.name} in ${binding.file}`, [record, { path: binding.file, settingsFile: true }], () => {
              atomicWrite(record, recordText([...records, switchRecord(binding, row.name, enabled, settings.text, next)]));
              atomicWriteSettings(binding.file, next, { confirm: unchanged });
            });
            return { set, skill: row.name, agent: binding.name, enabled, reload: binding.reload };
          }, released, undefined, () => {
            // Only a process with an engine open can finish recovery: without its rebuild, a hook or server whose yes was
            // taken back would return.
            if (pluginRecoveryPending(home)) throw new PackdeckError("Finish interrupted library recovery before using code", "REFUSED");
          });
        },
      };
    });
  }
  const list = () => !exists(root(home)) ? [] : lock(() => {
    if (!exists(root(home))) return [];
    const ids = new Set(fs.readdirSync(root(home)).filter(n => n.endsWith(".pkg")).map(n => `code:${n.slice(0, -4)}`));
    if (exists(permits(home))) {
      plain(permits(home));
      for (const n of fs.readdirSync(permits(home))) if (!n.startsWith(".")) ids.add(`code:${n}`);
    }
    return [...ids].sort().map(id => {
      slug(id);
      try { return info(id); }
      catch (error) { return { id, enabled: false, approved: false, error: (error as Error).message }; }
    });
  });
  return {
    list,
    inspect: (id: string) => lock(() => info(id)),
    add(origin: string) {
      const pkg = copyPackage(origin);
      return lock(() => {
        ready(pkg.id);
        if (!exists(root(home))) fs.mkdirSync(root(home), { mode: 0o700 });
        if (exists(file(pkg.id))) throw new PackdeckError("Duplicate ID. Remove the old installation before replacing it.", "CONFLICT");
        if (fs.readdirSync(root(home)).filter(n => n.endsWith(".pkg")).length >= 16) throw new PackdeckError("At most 16 local plugins", "REFUSED");
        // A switch for a harness the host cannot bind is refused before anything is kept.
        if (pkg.template !== undefined) bindHarness(homes(), pkg.destination, pkg.template as Template);
        forget(home, pkg.id);
        publish(file(pkg.id), pkg.data);
        return info(pkg.id);
      });
    },
    deny: (id: string) => lock(() => {
      forget(home, id);
      return { id, approved: false, enabled: false, notice: warning(home) };
    }),
    remove: (id: string) => lock(() => {
      forget(home, id);
      fs.unlinkSync(file(id));
      sync(root(home));
      return { id, removed: true, notice: warning(home) };
    }),
    switch: (id: string, enabled: boolean) => lock(() => {
      const { scope, mode } = current(id);
      if (typeof enabled !== "boolean" || (mode !== "on" && mode !== "off")) throw new PackdeckError(revoked, "REFUSED");
      if (enabled) ready(id);
      write(scope, enabled ? "on" : "off");
      return { id, enabled, notice: warning(home) };
    }),
    // This closure stays in the desktop main process. Neither the challenge nor
    // a callable approval operation enters the shared request table.
    review: (id: string) => lock(() => {
      ready(id);
      const { scope, mode } = current(id);
      if (mode === "off" || mode === "on") throw new PackdeckError("Revoke the existing permission first", "REFUSED");
      // Settings the host cannot switch are refused before anyone is asked to approve.
      if (scope.binding) choices(scope.binding);
      const challenge = write(scope, "review");
      let used = false;
      return { scope, apply() {
        if (used) throw stale();
        used = true;
        return lock(() => {
          const now = current(id);
          if (now.mode !== "review" || now.generation !== challenge || JSON.stringify(now.scope) !== JSON.stringify(scope)) throw stale();
          ready(id);
          write(now.scope, "on");
        });
      } };
    }),
    open(id: string, invoke: Invoke, signal: AbortSignal) {
      return run(id, "view", () => {
        const skills = summaries(home);
        const rows = skills.map(({ enabled }) => ({ id: uuid(), enabled }));
        return { input: { rows }, unchanged: () => JSON.stringify(summaries(home)) === JSON.stringify(skills), state: { rows, skills } };
      }, invoke, signal, (value, { state, verify }) => {
        const { rows } = value as { rows?: unknown };
        if (!Array.isArray(rows) || rows.length > state.rows.length || Object.keys(value).length !== 1) throw stale();
        const seen = new Set<string>();
        const items = rows.map(row => {
          const i = state.rows.findIndex(item => item.id === row?.id);
          if (i < 0 || seen.has(row.id) || JSON.stringify(row) !== JSON.stringify(state.rows[i])) throw new PackdeckError("Invalid view row");
          seen.add(row.id);
          return { ...row, name: state.skills[i].name };
        });
        return { items, navigate: (key: string) => lock(() => {
          verify();
          if (!seen.has(key) || !loadPlugins(home).plugins.find(p => p.id === "view:inspector")?.enabled) throw stale();
          return state.skills[state.rows.findIndex(row => row.id === key)];
        }) };
      });
    },
    // The skills this approved switch plugin may propose for, under fresh opaque references.
    switches: (id: string) => lock(() => {
      const { scope, generation } = authorize(id);
      const binding = scope.binding;
      if (!binding) throw new PackdeckError("This plugin shows a view and switches nothing", "INVALID_USAGE");
      assertHarnessOn(homes(), binding);
      const rows = choices(binding).map(row => ({ ref: uuid(), ...row }));
      return {
        agent: binding.name, file: binding.file, field: binding.field,
        rows: rows.map(({ ref, name, enabled, problem }) => ({ ref, name, enabled, problem })),
        propose: (ref: string, invoke: Invoke, signal: AbortSignal) => {
          const row = rows.find(item => item.ref === ref && item.enabled !== null);
          if (!row) return Promise.reject(stale());
          return propose(id, generation, row, invoke, signal);
        },
      };
    }),
    run,
    // Whoever shows the answer reports these beside it: the CLI on stderr, the desktop under the plugin's message.
    notices(): string[] {
      const said = lockTrouble ? [LOCK_WARNING] : [];
      lockTrouble = false;
      return said;
    },
  };
  // The one way approved code runs: an enabled installation of this point, its input built under the library lock,
  // dispatched only while that same approval stands, and its result read only if it still does.
  async function run<S, T>(id: string, point: Kind, prepare: (scope: Scope) => { input: object; unchanged?: () => boolean; state: S },
      invoke: Invoke, signal: AbortSignal, accept: (value: object, run: CodeRun & { state: S }) => T): Promise<T> {
    const op = uuid();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal.aborted) throw stale();
    const started = lock(() => {
      const { module, scope, generation } = authorize(id);
      if (scope.point !== point) {
        throw new PackdeckError(point === "view" && scope.point === "harness" ? "This plugin switches a setting; choose a skill instead"
          : point === "harness" && scope.point === "view" ? "This plugin shows a view and switches nothing" : `${id} is not a ${point} plugin`, "INVALID_USAGE");
      }
      const { input, unchanged, state } = prepare(scope);
      function verify() {
        if (controller.signal.aborted) throw stale();
        authorize(id, generation);
        if (unchanged && !unchanged()) throw stale();
      }
      if (exists(active(home))) {
        const owner = JSON.parse(bounded(active(home), 256).bytes.toString());
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw stale();
        try { process.kill(owner.pid, 0); throw new PackdeckError("A local plugin is already running", "CONFLICT"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      publish(active(home), JSON.stringify({ pid: process.pid, op }));
      const result = invoke(module, point, BigInt(`0x${generation.slice(0, 16)}`) || 1n, Buffer.from(JSON.stringify(input)), controller.signal,
        send => lock(() => { verify(); send(); }));
      return { scope, generation, verify, state, result };
    });
    signal.addEventListener("abort", cancel, { once: true });
    const unwatch = watch(id, started.generation, cancel);
    const { scope, generation, verify, state } = started;
    try {
      const value = await started.result;
      return lock(() => {
        verify();
        return accept(value, { scope, generation, verify, state, watch: (withdrawn) => watch(id, generation, withdrawn) });
      });
    } finally {
      unwatch();
      signal.removeEventListener("abort", cancel);
      // No other writer retires the marker of a live process. A busy
      // library must not leave this process permanently marked as running.
      if (exists(active(home)) && JSON.parse(bounded(active(home), 256).bytes.toString()).op === op) fs.unlinkSync(active(home));
    }
  }
  // The CLI changes the ticket under the same lock. Poll for prompt cancellation;
  // correctness never depends on this interval winning a race.
  function watch(id: string, generation: string, withdrawn: () => void) {
    const timer = setInterval(() => {
      try { if (JSON.parse(bounded(grant(id), 65536).bytes.toString()).generation !== generation) withdrawn(); }
      catch { withdrawn(); }
    }, 25);
    return () => clearInterval(timer);
  }
}
