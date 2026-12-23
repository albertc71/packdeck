// Partial snapshots: the engine answers with what changed since the version a reader holds, and the reader puts the
// change onto that version. The panel bundles this file, so it imports nothing.

// session is one engine's own, so a version from an engine that stopped never matches its replacement's.
export type SnapshotStamp = { session: string; version: number };

export type Change =
  | { put: unknown }
  // One entry per property that changed. Used only while the names and their order stay the same.
  | { fields: Array<[name: string, change: Change]> }
  | { rows: RowStep[] };
// take copies count rows from the held list, starting at from; edit changes one held row; put adds new rows.
export type RowStep = { take: [from: number, count: number] } | { edit: number; change: Change } | { put: unknown[] };

export type FullSnapshot<T> = T & { stamp: SnapshotStamp };
export type PartialSnapshot = { stamp: SnapshotStamp; from: number; changes: Change | null };

type Plain = Record<string, unknown>;
const isList = Array.isArray;
const isPlain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !isList(value);

function sameNames(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

// Property order counts, since the panel lists some records in it, and so does a property held as undefined.
export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (isList(left)) return isList(right) && left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  if (!isPlain(left) || !isPlain(right)) return false;
  const names = Object.keys(left);
  return sameNames(names, Object.keys(right)) && names.every((name) => sameValue(left[name], right[name]));
}

// Pairs a changed row with the one it replaces. A wrong pair costs size, never correctness.
function rowName(row: unknown): string | undefined {
  if (!isPlain(row)) return undefined;
  const name = row.id ?? row.key ?? row.harness ?? row.name;
  return typeof name === "string" ? name : undefined;
}

function positions(rows: unknown[], nameOf: (row: unknown) => string | undefined): Map<string, number[]> {
  const found = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const name = nameOf(row);
    if (name === undefined) return;
    const list = found.get(name);
    if (list) list.push(index);
    else found.set(name, [index]);
  });
  return found;
}

function rowChange(before: unknown[], after: unknown[]): Change {
  const steps: RowStep[] = [];
  const take = (from: number) => {
    const last = steps.at(-1);
    if (last && "take" in last && last.take[0] + last.take[1] === from) last.take[1]++;
    else steps.push({ take: [from, 1] });
  };
  const put = (row: unknown) => {
    const last = steps.at(-1);
    if (last && "put" in last) last.put.push(row);
    else steps.push({ put: [row] });
  };
  // Built only once a row is not simply the next held one, which an unchanged stretch never needs.
  let byText: Map<string, number[]> | undefined;
  let byName: Map<string, number[]> | undefined;
  let next = 0;
  for (const row of after) {
    if (next < before.length && sameValue(before[next], row)) {
      take(next++);
      continue;
    }
    byText ??= positions(before, (item) => JSON.stringify(item));
    const text = JSON.stringify(row) as string | undefined;
    // JSON leaves out undefined, so equal text is only a candidate.
    const moved = text === undefined ? undefined : byText.get(text)?.find((index) => index >= next && sameValue(before[index], row))
      ?? byText.get(text)?.find((index) => sameValue(before[index], row));
    if (moved !== undefined) {
      take(moved);
      next = moved + 1;
      continue;
    }
    byName ??= positions(before, rowName);
    const name = rowName(row);
    const held = name === undefined ? undefined : byName.get(name);
    if (held?.length === 1) {
      const change = changeBetween(before[held[0]], row);
      if (change) steps.push({ edit: held[0], change });
      next = held[0] + 1;
    } else put(row);
  }
  return { rows: steps };
}

// What turns before into after, or null when nothing does.
export function changeBetween(before: unknown, after: unknown): Change | null {
  if (Object.is(before, after)) return null;
  if (isList(before) && isList(after)) return sameValue(before, after) ? null : rowChange(before, after);
  if (isPlain(before) && isPlain(after)) {
    const names = Object.keys(after);
    if (sameNames(Object.keys(before), names)) {
      const fields = names.flatMap((name): Array<[string, Change]> => {
        const change = changeBetween(before[name], after[name]);
        return change ? [[name, change]] : [];
      });
      return fields.length ? { fields } : null;
    }
  }
  return { put: after };
}

// Everything the change leaves alone stays the very same object, so a reader can tell what to redraw by identity.
export function applyChange(before: unknown, change: Change | null): unknown {
  if (!change) return before;
  if ("put" in change) return change.put;
  if ("fields" in change) {
    const changed = new Map(change.fields);
    // fromEntries, because assigning a property named __proto__ would set the prototype instead.
    return Object.fromEntries(Object.entries(before as Plain).map(([name, value]) => [name, applyChange(value, changed.get(name) ?? null)]));
  }
  const held = before as unknown[];
  return change.rows.flatMap((step) => {
    if ("take" in step) return held.slice(step.take[0], step.take[0] + step.take[1]);
    return "edit" in step ? [applyChange(held[step.edit], step.change)] : step.put;
  });
}

// The engine's side. It keeps the newest version alone, so any other version is answered with the full snapshot.
export function createSnapshotSource<T extends object>(session: string) {
  let version = 0;
  let last: T | null = null;
  return {
    answer(snapshot: T, since: SnapshotStamp | null): FullSnapshot<T> | PartialSnapshot {
      // Copied, because the engine may later change an object it handed out, and last must stay what was sent.
      const changes = last && structuredClone(changeBetween(last, snapshot));
      if (!last || changes) {
        last = last ? applyChange(last, changes) as T : structuredClone(snapshot);
        version++;
      }
      const stamp = { session, version };
      const from = changes ? version - 1 : version;
      if (since?.session === session && since.version === from) return { stamp, from, changes };
      return { ...last, stamp };
    },
  };
}

// The reader's side, one for each process that keeps a snapshot.
export function createSnapshotHolder<T extends object>() {
  let held: { snapshot: T; stamp: SnapshotStamp | null } | null = null;
  return {
    since: (): SnapshotStamp | null => held?.stamp ?? null,
    // The snapshot after this answer, or null when the answer builds on a version not held here: the caller then asks
    // for the full snapshot. An answer older than what is held never replaces it. Each answer returns a new object, as
    // screens reload what a snapshot leaves out whenever they get one; its unchanged parts stay the same objects.
    take(answer: FullSnapshot<T> | PartialSnapshot | T): T | null {
      const stamp = "stamp" in answer ? answer.stamp as SnapshotStamp : null;
      // Versions of two engines cannot be compared; the main process drops a stopped engine's answers, so the last
      // session to arrive is the newest one.
      const known = held?.stamp && stamp?.session === held.stamp.session && stamp.version <= held.stamp.version;
      if (known) return { ...held!.snapshot };
      if ("changes" in answer) {
        if (!held?.stamp || !stamp || stamp.session !== held.stamp.session || answer.from !== held.stamp.version) return null;
        held = { snapshot: applyChange(held.snapshot, answer.changes as Change | null) as T, stamp };
      } else {
        const { stamp: _, ...snapshot } = answer as FullSnapshot<T>;
        held = { snapshot: snapshot as unknown as T, stamp };
      }
      return { ...held.snapshot };
    },
  };
}
