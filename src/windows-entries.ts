// Makes, names and removes entries on Windows by the handle that holds them and never by their names, which could lead to
// somebody else's by then. Node.js offers none of that, so a PowerShell script does it that compiles C#, which Windows refuses
// on a PC that limits PowerShell to its Constrained Language Mode.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { powershell } from "./windows-job.ts";

export function runPowerShell(script: string, { env, input, timeout = 60_000 }: { env?: Record<string, string>; input?: string; timeout?: number } = {}) {
  // A module path from PowerShell 7 can keep a command of Windows from loading.
  const { file, args } = powershell(`$env:PSModulePath = "$PSHOME\\Modules"\n${script}`);
  return spawnSync(file, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"], input, encoding: "utf8", windowsHide: true, timeout, env: { ...process.env, ...env } });
}

// What stopped the script, and at which of the entries it was given.
export class WindowsEntryError extends Error {
  readonly at: number;
  // The number Windows gives for it, or 0.
  readonly code: number;
  constructor(at: number, code: number, message: string) {
    super(message);
    this.at = at;
    this.code = code;
  }
}

export const ALREADY_EXISTS = 183;

// An entry as Packdeck left it: which one it is, unless it is a folder that is still being filled what Windows told about it, for
// a file the digest of its text, and the mark that it came from the web. An entry goes by the numbers of its volume and of its
// own on it, "volume:number", since other volumes use the same number.
export interface LeftEntry {
  file: string;
  which: string;
  left?: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; readOnly: boolean };
  sum?: string;
  mark?: Buffer;
}

// One line for each entry, with tabs between its fields. Texts go as Base64, since PowerShell reads others than those of English
// in a way that depends on the computer.
const text = (value: string | Buffer) => Buffer.from(value as string).toString("base64");
const place = (file: string) => text(path.toNamespacedPath(file));

function ask(what: string, rows: (string | number)[][]): string[] {
  const { error, stdout } = runPowerShell(SCRIPT, { input: [[text(ENTRIES)], [what], ...rows].map((row) => row.join("\t")).join("\n"), timeout: 600_000 });
  const told = (stdout ?? "").trimEnd().split(/\r?\n/), [end, at, code, why] = told.pop()!.split("\t");
  if (end === "done") return told;
  if (end === "limited") throw new Error("Windows limits PowerShell on this PC");
  if (end === "stopped") throw new WindowsEntryError(Number(at), Number(code), Buffer.from(why, "base64").toString());
  throw error ?? new Error("PowerShell did not answer");
}

// The kind of disk a folder is on, such as NTFS.
export const diskKind = (folder: string, which: string): string => ask("disk", [[place(folder), which]])[0];

// Makes folders, each in the one its row names, where 0 is the folder there already and 1 the first new one. It makes all of
// them or none, and returns which ones they are.
export function makeFolders(folder: string, which: string, made: { into: number; name: string }[]): string[] {
  return ask("make", [[place(folder), which], ...made.map(({ into, name }) => [into, text(name)])]);
}

// Gives an entry a new path on its disk where nothing is yet.
export function giveName(file: string, which: string, to: string): void {
  ask("name", [[place(file), which, place(to)]]);
}

// Removes the entries of a folder, each folder ahead of what is in it, or none when one of them is not as it was left.
export function removeEntries(entries: LeftEntry[]): void {
  ask("remove", entries.map(({ file, which, left, sum, mark }) => [place(file), which, left ? [left.size, left.mtimeNs, left.ctimeNs, left.readOnly ? 1 : 0].join("/") : "", sum ?? "", mark ? mark.toString("base64") : "-"]));
}

// The C# comes with the rest of the input, since a command line on Windows has no room for it.
const SCRIPT = `$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { 'limited'; exit }
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition ([Text.Encoding]::ASCII.GetString([Convert]::FromBase64String([Console]::In.ReadLine())))
[PackdeckEntries]::Run([Console]::In.ReadToEnd())`;

const ENTRIES = `using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
public static class PackdeckEntries {
  [StructLayout(LayoutKind.Sequential)]
  struct Name { public ushort length, longest; public IntPtr text; }
  [StructLayout(LayoutKind.Sequential)]
  struct Place { public int length; public IntPtr folder, name; public uint flags; public IntPtr security, quality; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle entry, byte[] info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle entry, int kind, byte[] info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle entry, int kind, byte[] info, int size);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool GetVolumeInformationByHandleW(SafeFileHandle entry, IntPtr name, int size, IntPtr serial, IntPtr longest, IntPtr flags, StringBuilder kind, int length);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetKernelObjectSecurity(SafeFileHandle entry, uint part, byte[] access, int size, out int needed);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetKernelObjectSecurity(SafeFileHandle entry, uint part, byte[] access);
  [DllImport("ntdll.dll")]
  static extern int NtCreateFile(out SafeFileHandle entry, uint access, ref Place place, byte[] status, IntPtr size, uint attributes, uint share, uint how, uint options, IntPtr extra, uint length);
  [DllImport("ntdll.dll")]
  static extern int RtlNtStatusToDosError(int status);

  const uint Delete = 0x10000, Read = 0x80000000, WriteAttributes = 0x100, WriteAccess = 0x40000, ReadOnly = 1;
  static readonly List<IDisposable> held = new List<IDisposable>();
  static int at;

  static T Hold<T>(T handle) where T : IDisposable { held.Add(handle); return handle; }
  static void Check(bool worked) { if (!worked) throw new Win32Exception(); }
  static void Confirm(bool same) { if (!same) throw new IOException("it was changed or replaced"); }
  static string Text(string field) { return Encoding.UTF8.GetString(Convert.FromBase64String(field)); }

  static SafeFileHandle Open(string path, uint access, uint share) {
    // OPEN_EXISTING with FILE_FLAG_BACKUP_SEMANTICS, which a folder needs, and FILE_FLAG_OPEN_REPARSE_POINT for a link itself.
    SafeFileHandle entry = CreateFile(path, access, share, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    Check(!entry.IsInvalid);
    return Hold(entry);
  }

  static byte[] About(SafeFileHandle entry) {
    // BY_HANDLE_FILE_INFORMATION holds the number of the volume at byte 28, and with the higher half first the size at byte 32 and
    // the number of the entry at byte 44.
    byte[] info = new byte[52];
    Check(GetFileInformationByHandle(entry, info));
    return info;
  }
  static byte[] Basic(SafeFileHandle entry) {
    // FILE_BASIC_INFO: the time of the last writing at byte 16, that of the last change at byte 24 and the attributes at byte 32.
    byte[] info = new byte[40];
    Check(GetFileInformationByHandleEx(entry, 0, info, info.Length));
    return info;
  }
  static long Joined(byte[] info, int start) { return (long)BitConverter.ToUInt32(info, start) << 32 | BitConverter.ToUInt32(info, start + 4); }
  static string Which(byte[] about) { return BitConverter.ToUInt32(about, 28) + ":" + Joined(about, 44); }

  static SafeFileHandle Make(SafeFileHandle folder, string name) {
    Name text = new Name();
    text.text = Marshal.StringToHGlobalUni(name);
    text.length = text.longest = (ushort)(name.Length * 2);
    Place place = new Place();
    place.length = Marshal.SizeOf(typeof(Place));
    place.folder = folder.DangerousGetHandle();
    place.name = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Name)));
    Marshal.StructureToPtr(text, place.name, false);
    place.flags = 0x40; // OBJ_CASE_INSENSITIVE
    SafeFileHandle made;
    // DELETE, READ_CONTROL, WRITE_DAC, SYNCHRONIZE, FILE_READ_ATTRIBUTES, FILE_TRAVERSE and FILE_LIST_DIRECTORY, shared with readers
    // and writers, so that nobody moves it while it is open; FILE_CREATE, which opens nothing that is there; and FILE_DIRECTORY_FILE
    // with FILE_SYNCHRONOUS_IO_NONALERT.
    int status = NtCreateFile(out made, 0x1700a1, ref place, new byte[16], IntPtr.Zero, 0, 3, 2, 0x21, IntPtr.Zero, 0);
    if (status != 0) throw new Win32Exception(RtlNtStatusToDosError(status));
    return Hold(made);
  }

  // Whom Windows lets open an entry: a SECURITY_DESCRIPTOR in one piece that holds nothing but the access list. Microsoft advises
  // against these two calls for files since they give a new list to nothing in a folder, which is what Packdeck wants here.
  static byte[] AccessOf(SafeFileHandle entry) {
    // The list can be 65535 bytes long, after 20 bytes of its own.
    byte[] access = new byte[65555];
    int needed;
    Check(GetKernelObjectSecurity(entry, 4, access, access.Length, out needed));
    // Of its flags in byte 3, Windows takes the one that the list came from the folder above, 4, only along with 1.
    if ((access[3] & 4) != 0) access[3] |= 1;
    return access;
  }
  static void SetAccess(SafeFileHandle entry, byte[] access) { Check(SetKernelObjectSecurity(entry, 4, access)); }
  static readonly byte[] Nobody = { 1, 0, 4, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 0, 0, 2, 0, 8, 0, 0, 0, 0, 0 };

  // Removes an entry, unless it has other streams by now than those told of, or a second name, under which it would stay without
  // its access list. Nobody can give it either once that list is empty, so Packdeck looks for the last time then. Only after that
  // does it mark the entry to go when its handle closes, since Windows does not surely take such a mark back.
  static void Discard(SafeFileHandle entry, string streams) {
    byte[] access = AccessOf(entry);
    SetAccess(entry, Nobody);
    try {
      // BY_HANDLE_FILE_INFORMATION holds the number of its names at byte 40.
      Confirm(StreamsOf(entry) == streams && BitConverter.ToUInt32(About(entry), 40) < 2);
      Mark(entry);
    } catch {
      SetAccess(entry, access);
      throw;
    }
    entry.Dispose();
  }

  // It refuses a folder that is not empty.
  static void Mark(SafeFileHandle entry) {
    uint attributes = BitConverter.ToUInt32(Basic(entry), 32);
    if ((attributes & ReadOnly) != 0) SetAttributes(entry, attributes & ~ReadOnly);
    // FileDispositionInfoEx with FILE_DISPOSITION_DELETE and FILE_DISPOSITION_POSIX_SEMANTICS: its name goes with this handle,
    // also while a virus scanner still reads it. Some disks know only the older FileDispositionInfo.
    if (SetFileInformationByHandle(entry, 21, BitConverter.GetBytes(3), 4) || SetFileInformationByHandle(entry, 4, new byte[] { 1 }, 1)) return;
    Win32Exception refused = new Win32Exception();
    if ((attributes & ReadOnly) != 0) SetAttributes(entry, attributes);
    throw refused;
  }

  static void SetAttributes(SafeFileHandle entry, uint attributes) {
    // In FILE_BASIC_INFO a time of 0 leaves that time as it is, and FILE_ATTRIBUTE_NORMAL stands for no attribute.
    byte[] info = new byte[40];
    BitConverter.GetBytes(attributes == 0 ? 0x80 : attributes).CopyTo(info, 32);
    Check(SetFileInformationByHandle(entry, 0, info, info.Length));
  }

  // The streams of an entry other than its text, each with a line end.
  static string StreamsOf(SafeFileHandle entry) {
    byte[] info = new byte[65536];
    if (!GetFileInformationByHandleEx(entry, 7, info, info.Length)) {
      int error = Marshal.GetLastWin32Error();
      // ERROR_HANDLE_EOF for a folder that has none, ERROR_INVALID_PARAMETER on a disk without streams.
      if (error == 38 || error == 87) return "";
      throw new Win32Exception(error);
    }
    string streams = "";
    for (int start = 0, next = 1; next != 0; start += next) {
      next = BitConverter.ToInt32(info, start);
      string name = Encoding.Unicode.GetString(info, start + 24, BitConverter.ToInt32(info, start + 4));
      if (name != "::$DATA") streams += name + "\\n";
    }
    return streams;
  }

  static byte[] ReadAll(SafeFileHandle entry) {
    MemoryStream all = new MemoryStream();
    Hold(new FileStream(entry, FileAccess.Read)).CopyTo(all);
    return all.ToArray();
  }

  // A time as Node.js gives it, in billionths of a second since 1970.
  static decimal Time(byte[] info, int start) { return (BitConverter.ToInt64(info, start) - 116444736000000000m) * 100; }

  // Whether an entry is as Packdeck left it, whose handle keeps everybody from writing to it, moving it and removing it.
  static bool IsLeft(SafeFileHandle entry, string[] row) {
    byte[] about = About(entry), basic = Basic(entry);
    if (Which(about) != row[1]) return false;
    long size = (basic[32] & 0x10) == 0 ? Joined(about, 32) : 0;
    if (row[2] != "" && row[2] != string.Join("/", size, Time(basic, 16), Time(basic, 24), basic[32] & ReadOnly)) return false;
    if (row[3] == "") return true;
    byte[] sum = new SHA256CryptoServiceProvider().ComputeHash(Hold(new FileStream(entry, FileAccess.Read)));
    return row[3] == BitConverter.ToString(sum).Replace("-", "").ToLowerInvariant();
  }

  static void Remove(string[][] rows) {
    SafeFileHandle[] entries = new SafeFileHandle[rows.Length];
    string[] streams = new string[rows.Length];
    for (at = 0; at < rows.Length; at++) {
      string path = Text(rows[at][0]);
      SafeFileHandle entry = entries[at] = Open(path, Read | Delete | WriteAttributes | WriteAccess, 1);
      Confirm(IsLeft(entry, rows[at]));
      streams[at] = StreamsOf(entry);
      if (streams[at] == "") continue;
      // The mark can be cut short, as on a full disk. Its handle has to share the file with the one that removes it.
      Confirm(streams[at] == ":Zone.Identifier:$DATA\\n" && rows[at][4] != "-");
      byte[] mark = Convert.FromBase64String(rows[at][4]), found = ReadAll(Open(path + ":Zone.Identifier", Read, 5));
      Confirm(found.Length <= mark.Length);
      for (int i = 0; i < found.Length; i++) Confirm(found[i] == mark[i]);
    }
    for (at = rows.Length - 1; at >= 0; at--) Discard(entries[at], streams[at]);
  }

  static void MakeAll(string[][] rows) {
    List<SafeFileHandle> folders = new List<SafeFileHandle>();
    try {
      folders.Add(Open(Text(rows[0][0]), Read, 3));
      Confirm(Which(About(folders[0])) == rows[0][1]);
      for (at = 1; at < rows.Length; at++) folders.Add(Make(folders[int.Parse(rows[at][0])], Text(rows[at][1])));
      foreach (SafeFileHandle folder in folders.GetRange(1, folders.Count - 1)) Console.WriteLine(Which(About(folder)));
    } catch {
      for (int made = folders.Count - 1; made > 0; made--) Discard(folders[made], "");
      throw;
    }
  }

  static void GiveName(string[] row) {
    SafeFileHandle entry = Open(Text(row[0]), Delete, 7);
    Confirm(Which(About(entry)) == row[1]);
    // FILE_RENAME_INFO, whose first field says to replace nothing.
    byte[] name = Encoding.Unicode.GetBytes(Text(row[2])), info = new byte[IntPtr.Size * 2 + 4 + name.Length + 2];
    BitConverter.GetBytes(name.Length).CopyTo(info, IntPtr.Size * 2);
    name.CopyTo(info, IntPtr.Size * 2 + 4);
    Check(SetFileInformationByHandle(entry, 3, info, info.Length));
  }

  static void TellDisk(string[] row) {
    StringBuilder kind = new StringBuilder(64);
    SafeFileHandle folder = Open(Text(row[0]), Read, 7);
    Confirm(Which(About(folder)) == row[1]);
    Check(GetVolumeInformationByHandleW(folder, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, kind, kind.Capacity));
    Console.WriteLine(kind);
  }

  public static void Run(string asked) {
    Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
    string[] lines = asked.Split('\\n');
    string[][] rows = new string[lines.Length - 1][];
    for (int i = 1; i < lines.Length; i++) rows[i - 1] = lines[i].Split('\\t');
    try {
      if (lines[0] == "disk") TellDisk(rows[0]);
      if (lines[0] == "make") MakeAll(rows);
      if (lines[0] == "name") GiveName(rows[0]);
      if (lines[0] == "remove") Remove(rows);
      Console.WriteLine("done");
    } catch (Exception error) {
      Win32Exception refused = error as Win32Exception;
      Console.WriteLine(string.Join("\\t", "stopped", at, refused == null ? 0 : refused.NativeErrorCode, Convert.ToBase64String(Encoding.UTF8.GetBytes(error.Message))));
    } finally {
      foreach (IDisposable handle in held) handle.Dispose();
    }
  }
}
`;
