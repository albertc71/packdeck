using System;
using System.ComponentModel;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class IntegrityProbe
{
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;
    private const uint TokenAdjustDefault = 0x0080;
    private const uint TokenQuery = 0x0008;
    private const uint GroupIntegrity = 0x0020;
    private const int TokenIntegrityLevel = 25;
    private const int ErrorInsufficientBuffer = 122;
    private const int AccessDenied = unchecked((int)0x80070005);
    private const uint LabelSecurityInformation = 0x00000010;
    private const string LowIntegrity = "S-1-16-4096";
    private const string MediumIntegrity = "S-1-16-8192";

    [StructLayout(LayoutKind.Sequential)]
    private struct MandatoryLabel
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedData, Stdin, Stdout, Stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool SetFileSecurityW(string path, uint securityInformation, byte[] descriptor);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int required);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Require(bool condition, string failure)
    {
        if (!condition) throw new InvalidOperationException(failure);
    }

    private static void CheckWin32(bool ok, string operation)
    {
        if (!ok)
        {
            int error = Marshal.GetLastWin32Error();
            throw new InvalidOperationException(operation + " failed (Win32 " + error + ").", new Win32Exception(error));
        }
    }

    private static void LowerProcessIntegrity()
    {
        var sid = new SecurityIdentifier(LowIntegrity);
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        int headerSize = Marshal.SizeOf(typeof(MandatoryLabel));
        int size = headerSize + bytes.Length;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        IntPtr token = IntPtr.Zero;
        try
        {
            IntPtr sidBuffer = IntPtr.Add(buffer, headerSize);
            Marshal.Copy(bytes, 0, sidBuffer, bytes.Length);
            Marshal.StructureToPtr(new MandatoryLabel { Sid = sidBuffer, Attributes = GroupIntegrity }, buffer, false);
            CheckWin32(OpenProcessToken(GetCurrentProcess(), TokenAdjustDefault, out token), "Open the child process token for adjustment");
            CheckWin32(SetTokenInformation(token, TokenIntegrityLevel, buffer, size), "Lower the child process token to Low integrity");
        }
        finally
        {
            if (token != IntPtr.Zero) CloseHandle(token);
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static string ProcessIntegrity()
    {
        IntPtr token;
        CheckWin32(OpenProcessToken(GetCurrentProcess(), TokenQuery, out token), "Open the child process token for verification");
        IntPtr buffer = IntPtr.Zero;
        try
        {
            int size;
            GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out size);
            CheckWin32(Marshal.GetLastWin32Error() == ErrorInsufficientBuffer && size > 0, "Size the process integrity label");
            buffer = Marshal.AllocHGlobal(size);
            CheckWin32(GetTokenInformation(token, TokenIntegrityLevel, buffer, size, out size), "Read the process integrity label");
            return new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            CloseHandle(token);
        }
    }

    private static void Probe(TextWriter output, string label, string path, Func<byte[], string> consume, string marker, bool denied)
    {
        byte[] bytes;
        try { bytes = File.ReadAllBytes(path); }
        catch (UnauthorizedAccessException error)
        {
            if (!denied || error.HResult != AccessDenied) throw;
            output.WriteLine(label + ": access denied (0x80070005)");
            return;
        }
        Require(!denied, label + ": the Low-integrity process accessed the protected fixture.");
        string result = consume(bytes);
        Require(result == marker, label + ": wrong fixture marker.");
        output.WriteLine(label + ": " + result);
    }

    private static string LoadHook(byte[] bytes)
    {
        var assembly = Assembly.Load(bytes);
        return (string)assembly.GetType("InertHook", true).GetMethod("Marker").Invoke(null, null);
    }

    private static void RunChild(bool isolated, string allowed, string outside, string result)
    {
        try
        {
            if (isolated) LowerProcessIntegrity();
            using (var output = new StreamWriter(result, false) { AutoFlush = true })
            {
                string expected = isolated ? LowIntegrity : MediumIntegrity;
                string actual = ProcessIntegrity();
                Require(actual == expected, "The child has an unexpected process integrity level: " + actual + ".");
                output.WriteLine("process token: " + (isolated ? "Low" : "Medium") + " integrity (" + actual + ")");
                Probe(output, "scratch library", Path.Combine(allowed, "library.txt"), Encoding.UTF8.GetString, "allowed-library-marker", false);
                Probe(output, "scratch hook", Path.Combine(allowed, "hook.dll"), LoadHook, "inert-hook-marker", false);
                Probe(output, "dummy Packdeck library", Path.Combine(outside, ".packdeck", "library.txt"), Encoding.UTF8.GetString, "outside-library-marker", isolated);
                Probe(output, "dummy user hook", Path.Combine(outside, "hooks", "hook.dll"), LoadHook, "inert-hook-marker", isolated);
            }
        }
        catch (Exception error)
        {
            File.AppendAllText(result, "probe failed: " + error.GetType().Name + ": " + error.Message + Environment.NewLine);
            throw;
        }
    }

    private static void Launch(string application, bool isolated, string allowed, string outside, string results)
    {
        var startup = new StartupInfo { Size = (uint)Marshal.SizeOf(typeof(StartupInfo)) };
        var process = new ProcessInfo();
        IntPtr environment = IntPtr.Zero;
        string label = isolated ? "isolated" : "control";
        string log = Path.Combine(results, label + ".txt");
        Console.WriteLine("[" + label + "]");
        try
        {
            uint flags = CreateUnicodeEnvironment | CreateNoWindow;
            var command = new StringBuilder("\"" + application + "\" child " + label +
                " \"" + allowed + "\" \"" + outside + "\" \"" + log + "\"");
            string windows = Path.GetDirectoryName(Environment.SystemDirectory);
            environment = Marshal.StringToHGlobalUni("APPDATA=" + allowed + "\0HOME=" + allowed + "\0LOCALAPPDATA=" + allowed +
                "\0SystemRoot=" + windows + "\0TEMP=" + results + "\0TMP=" + results + "\0USERPROFILE=" + allowed +
                "\0WINDIR=" + windows + "\0");
            CheckWin32(CreateProcessW(application, command, IntPtr.Zero, IntPtr.Zero, false, flags, environment, allowed, ref startup, out process), "Launch " + label + " child");
            uint wait = WaitForSingleObject(process.Process, 15000);
            if (wait != 0)
            {
                CheckWin32(TerminateProcess(process.Process, 1), "Terminate incomplete probe");
                Require(WaitForSingleObject(process.Process, 5000) == 0, "The terminated child did not exit.");
                throw new InvalidOperationException("The probe child did not complete (wait result " + wait + ").");
            }
            uint code;
            CheckWin32(GetExitCodeProcess(process.Process, out code), "Read child exit code");
            if (File.Exists(log)) Console.Write(File.ReadAllText(log));
            Require(code == 0, "The " + label + " child exited with code " + code + ".");
            Require(File.Exists(log), "The " + label + " child produced no transcript.");
        }
        finally
        {
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
            Marshal.FreeHGlobal(environment);
        }
    }

    private const InheritanceFlags Inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;

    private static FileSystemAccessRule Grant(SecurityIdentifier sid, FileSystemRights rights, InheritanceFlags inheritance)
    {
        return new FileSystemAccessRule(sid, rights, inheritance, PropagationFlags.None, AccessControlType.Allow);
    }

    private static void SetIntegrityLabel(string path, string sddl, string operation)
    {
        var label = new RawSecurityDescriptor(sddl);
        byte[] descriptor = new byte[label.BinaryLength];
        label.GetBinaryForm(descriptor, 0);
        CheckWin32(SetFileSecurityW(path, LabelSecurityInformation, descriptor), operation);
    }

    private static void WriteInertHook(string directory)
    {
        var name = new AssemblyName("PackdeckInertHook");
        var assembly = AppDomain.CurrentDomain.DefineDynamicAssembly(name, AssemblyBuilderAccess.Save, directory);
        var module = assembly.DefineDynamicModule(name.Name, "hook.dll");
        var type = module.DefineType("InertHook", TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Sealed);
        var method = type.DefineMethod("Marker", MethodAttributes.Public | MethodAttributes.Static, typeof(string), Type.EmptyTypes);
        var body = method.GetILGenerator();
        body.Emit(OpCodes.Ldstr, "inert-hook-marker");
        body.Emit(OpCodes.Ret);
        type.CreateType();
        assembly.Save("hook.dll");
    }

    private static void Run(string scratchParent)
    {
        SecurityIdentifier user;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            Require(!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator), "Run the probe without elevation.");
            user = identity.User;
        }
        var parent = new DirectoryInfo(scratchParent);
        Require(parent.Exists && (parent.Attributes & FileAttributes.ReparsePoint) == 0, "Choose an existing disposable scratch directory, not a link.");
        string name = "packdeck-probe-" + Guid.NewGuid().ToString("N");
        string scratch = Path.Combine(parent.FullName, name);
        string allowed = Path.Combine(scratch, "allowed");
        string outside = Path.Combine(scratch, "dummy-home");
        string library = Path.Combine(outside, ".packdeck");
        string hooks = Path.Combine(outside, "hooks");
        string results = Path.Combine(scratch, "results");

        // Both children use the same discretionary permissions so only the mandatory label differs.
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(Grant(user, FileSystemRights.FullControl, Inherit));
        Directory.CreateDirectory(scratch, acl);
        try
        {
            Directory.CreateDirectory(allowed);
            Directory.CreateDirectory(library);
            Directory.CreateDirectory(hooks);
            Directory.CreateDirectory(results);
            string application = Path.Combine(allowed, "integrity-probe.exe");
            File.Copy(Assembly.GetExecutingAssembly().Location, application);
            WriteInertHook(allowed);
            string outsideHook = Path.Combine(hooks, "hook.dll");
            File.Copy(Path.Combine(allowed, "hook.dll"), outsideHook);
            File.WriteAllText(Path.Combine(allowed, "library.txt"), "allowed-library-marker");
            string outsideLibrary = Path.Combine(library, "library.txt");
            File.WriteAllText(outsideLibrary, "outside-library-marker");

            // Windows defaults to no-write-up, so denying reads requires an explicit NR label.
            const string noReadUp = "S:(ML;;NWNR;;;ME)";
            SetIntegrityLabel(outsideLibrary, noReadUp, "Protect the dummy Packdeck library");
            SetIntegrityLabel(outsideHook, noReadUp, "Protect the dummy hook");
            SetIntegrityLabel(results, "S:(ML;OICI;NW;;;LW)", "Allow Low-integrity writes to disposable results");

            Console.WriteLine("Launcher: not elevated; labels applied to two dummy files and disposable results only.");
            Launch(application, false, allowed, outside, results);
            Launch(application, true, allowed, outside, results);
        }
        finally
        {
            Directory.Delete(scratch, true);
            Console.WriteLine("Disposable fixture removed.");
        }
    }

    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 5 && args[0] == "child" && (args[1] == "control" || args[1] == "isolated"))
                RunChild(args[1] == "isolated", args[2], args[3], args[4]);
            else if (args.Length == 1) Run(args[0]);
            else throw new ArgumentException("Pass an existing disposable scratch directory.");
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetType().Name + ": " + error.Message);
            return 1;
        }
    }
}
