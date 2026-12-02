using System;
using System.ComponentModel;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class AppContainerProbe
{
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;
    private const int SecurityCapabilitiesAttribute = 0x00020009;
    private const int TokenIsAppContainer = 29;
    private const int TokenCapabilities = 30;
    private const int TokenAppContainerSid = 31;
    private const int ErrorInsufficientBuffer = 122;
    private const int AccessDenied = unchecked((int)0x80070005);
    private const uint LabelSecurityInformation = 0x00000010;

    [StructLayout(LayoutKind.Sequential)]
    private struct Capabilities
    {
        public IntPtr Sid, Groups;
        public uint Count, Reserved;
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
    private struct StartupInfoEx
    {
        public StartupInfo Info;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool SetFileSecurityW(string path, uint securityInformation, byte[] descriptor);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int required);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static SecurityIdentifier DeriveSid(string name)
    {
        IntPtr sid;
        Marshal.ThrowExceptionForHR(DeriveAppContainerSidFromAppContainerName(name, out sid));
        try { return new SecurityIdentifier(sid); }
        finally { FreeSid(sid); }
    }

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

    private static T ReadToken<T>(IntPtr token, int kind, Func<IntPtr, T> read)
    {
        int size;
        GetTokenInformation(token, kind, IntPtr.Zero, 0, out size);
        CheckWin32(Marshal.GetLastWin32Error() == ErrorInsufficientBuffer && size > 0, "Size token information");
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            CheckWin32(GetTokenInformation(token, kind, buffer, size, out size), "Read token information");
            return read(buffer);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static void ProbeToken(string expectedSid, TextWriter output)
    {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            bool isolated = ReadToken(identity.Token, TokenIsAppContainer, p => Marshal.ReadInt32(p)) != 0;
            Require(isolated == (expectedSid != "control"), "The child has the wrong token type.");
            if (!isolated)
            {
                output.WriteLine("token: ordinary process");
                return;
            }
            var sid = ReadToken(identity.Token, TokenAppContainerSid, p => new SecurityIdentifier(Marshal.ReadIntPtr(p)));
            Require(sid.Value == expectedSid, "The child has the wrong AppContainer identity.");
            Require(ReadToken(identity.Token, TokenCapabilities, p => Marshal.ReadInt32(p)) == 0, "The AppContainer has capabilities.");
            output.WriteLine("token: AppContainer, expected SID, zero capabilities");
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
        Require(!denied, label + ": the AppContainer accessed the outside fixture.");
        string result = consume(bytes);
        Require(result == marker, label + ": wrong fixture marker.");
        output.WriteLine(label + ": " + result);
    }

    private static string LoadHook(byte[] bytes)
    {
        var assembly = Assembly.Load(bytes);
        return (string)assembly.GetType("InertHook", true).GetMethod("Marker").Invoke(null, null);
    }

    private static void RunChild(string expectedSid, string allowed, string outside, string result)
    {
        using (var output = new StreamWriter(result, false) { AutoFlush = true })
        {
            try
            {
                ProbeToken(expectedSid, output);
                Probe(output, "scratch library", Path.Combine(allowed, "library.txt"), Encoding.UTF8.GetString, "allowed-library-marker", false);
                Probe(output, "scratch hook", Path.Combine(allowed, "hook.dll"), LoadHook, "inert-hook-marker", false);
                bool denied = expectedSid != "control";
                Probe(output, "dummy Packdeck library", Path.Combine(outside, ".packdeck", "library.txt"), Encoding.UTF8.GetString, "outside-library-marker", denied);
                Probe(output, "dummy user hook", Path.Combine(outside, "hooks", "hook.dll"), LoadHook, "inert-hook-marker", denied);
            }
            catch (Exception error)
            {
                output.WriteLine("probe failed: " + error.GetType().Name + ": " + error.Message);
                throw;
            }
        }
    }

    private static void Launch(string application, SecurityIdentifier sid, string allowed, string outside, string results)
    {
        var startup = new StartupInfoEx();
        var process = new ProcessInfo();
        IntPtr list = IntPtr.Zero, capabilities = IntPtr.Zero, sidBuffer = IntPtr.Zero;
        bool initialized = false;
        IntPtr environment = IntPtr.Zero;
        bool isolated = sid != null;
        string label = isolated ? "isolated" : "control";
        string log = Path.Combine(results, label + ".txt");
        Console.WriteLine("[" + label + "]");
        try
        {
            uint flags = CreateUnicodeEnvironment | CreateNoWindow;
            startup.Info.Size = (uint)Marshal.SizeOf(typeof(StartupInfo));
            if (isolated)
            {
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                CheckWin32(Marshal.GetLastWin32Error() == ErrorInsufficientBuffer && size != IntPtr.Zero, "Size process attribute list");
                list = Marshal.AllocHGlobal(size);
                CheckWin32(InitializeProcThreadAttributeList(list, 1, 0, ref size), "Initialize process attribute list");
                initialized = true;
                var sidBytes = new byte[sid.BinaryLength];
                sid.GetBinaryForm(sidBytes, 0);
                sidBuffer = Marshal.AllocHGlobal(sidBytes.Length);
                Marshal.Copy(sidBytes, 0, sidBuffer, sidBytes.Length);
                int capabilitiesSize = Marshal.SizeOf(typeof(Capabilities));
                capabilities = Marshal.AllocHGlobal(capabilitiesSize);
                Marshal.StructureToPtr(new Capabilities { Sid = sidBuffer }, capabilities, false);
                CheckWin32(UpdateProcThreadAttribute(list, 0, (IntPtr)SecurityCapabilitiesAttribute, capabilities, (IntPtr)capabilitiesSize, IntPtr.Zero, IntPtr.Zero), "Set AppContainer capabilities");
                startup.Info.Size = (uint)Marshal.SizeOf(typeof(StartupInfoEx));
                startup.Attributes = list;
                flags |= ExtendedStartupInfoPresent;
            }

            var command = new StringBuilder("\"" + application + "\" child " + (isolated ? sid.Value : "control") +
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
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(capabilities);
            Marshal.FreeHGlobal(sidBuffer);
            Marshal.FreeHGlobal(environment);
        }
    }

    private const InheritanceFlags Inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;

    private static FileSystemAccessRule Grant(SecurityIdentifier sid, FileSystemRights rights, InheritanceFlags inheritance)
    {
        return new FileSystemAccessRule(sid, rights, inheritance, PropagationFlags.None, AccessControlType.Allow);
    }

    private static void GrantDirectory(string directory, SecurityIdentifier sid, FileSystemRights rights, InheritanceFlags inheritance)
    {
        var acl = Directory.GetAccessControl(directory);
        acl.AddAccessRule(Grant(sid, rights, inheritance));
        Directory.SetAccessControl(directory, acl);
    }

    private static void AllowLowIntegrityWrites(string directory)
    {
        // Discretionary grants cannot override the AppContainer token's no-write-up check.
        var label = new RawSecurityDescriptor("S:(ML;OICI;NW;;;LW)");
        byte[] descriptor = new byte[label.BinaryLength];
        label.GetBinaryForm(descriptor, 0);
        CheckWin32(SetFileSecurityW(directory, LabelSecurityInformation, descriptor), "Set the disposable results integrity label");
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

        // An inherited grant to all app packages would invalidate the outside-file control.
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
            string application = Path.Combine(allowed, "appcontainer-probe.exe");
            File.Copy(Assembly.GetExecutingAssembly().Location, application);
            WriteInertHook(allowed);
            File.Copy(Path.Combine(allowed, "hook.dll"), Path.Combine(hooks, "hook.dll"));
            File.WriteAllText(Path.Combine(allowed, "library.txt"), "allowed-library-marker");
            File.WriteAllText(Path.Combine(library, "library.txt"), "outside-library-marker");

            SecurityIdentifier sid = DeriveSid(name);
            GrantDirectory(scratch, sid, FileSystemRights.Traverse, InheritanceFlags.None);
            GrantDirectory(allowed, sid, FileSystemRights.ReadAndExecute, Inherit);
            GrantDirectory(results, sid, FileSystemRights.Modify, Inherit);
            AllowLowIntegrityWrites(results);

            Console.WriteLine("Launcher: not elevated; derived identity only, no registered profile.");
            Launch(application, null, allowed, outside, results);
            Launch(application, sid, allowed, outside, results);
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
            if (args.Length == 5 && args[0] == "child") RunChild(args[1], args[2], args[3], args[4]);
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
