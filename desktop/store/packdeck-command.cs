// The packdeck command of the Microsoft Store package, which Windows offers as an app execution alias. Packdeck.exe is
// a window program, so this console program starts it in command mode beside it, hands it the words typed after the
// name and this console or these pipes, waits, and answers with its exit code.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class PackdeckCommand
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int cb; public string reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reserved2; public IntPtr reserved3, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr GetCommandLineW();
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string application, StringBuilder line, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, int flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);

    // The command line after the program's own name, exactly as typed. Splitting it into words and quoting them again
    // could change them.
    static string Words(string line)
    {
        bool quoted = false;
        int at = 0;
        for (; at < line.Length && (quoted || (line[at] != ' ' && line[at] != '\t')); at++)
            if (line[at] == '"') quoted = !quoted;
        while (at < line.Length && (line[at] == ' ' || line[at] == '\t')) at++;
        return line.Substring(at);
    }

    static int Main()
    {
        string app = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Packdeck.exe");
        var line = new StringBuilder("\"" + app + "\" --cli " + Words(Marshal.PtrToStringUni(GetCommandLineW())));
        var startup = new StartupInfo();
        startup.cb = Marshal.SizeOf(startup);
        startup.flags = 0x100; // STARTF_USESTDHANDLES
        startup.input = GetStdHandle(-10);
        startup.output = GetStdHandle(-11);
        startup.error = GetStdHandle(-12);
        foreach (IntPtr handle in new[] { startup.input, startup.output, startup.error }) SetHandleInformation(handle, 1, 1);
        // Packdeck.exe attaches to this console, so it gets Ctrl+C itself; this program waits for it to end. A handler
        // is used because it, unlike SetConsoleCtrlHandler's ignore flag, is not inherited.
        Console.CancelKeyPress += (sender, pressed) => pressed.Cancel = true;
        ProcessInfo info;
        if (!CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref startup, out info))
        {
            // Read before Console.Error is first used, which makes Windows calls of its own.
            int error = Marshal.GetLastWin32Error();
            Console.Error.WriteLine("Packdeck did not start: " + new Win32Exception(error).Message);
            return 1;
        }
        WaitForSingleObject(info.process, 0xFFFFFFFF);
        int code;
        return GetExitCodeProcess(info.process, out code) ? code : 1;
    }
}
