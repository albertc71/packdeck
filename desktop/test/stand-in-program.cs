// A stand-in for an installed program on Windows, where Packdeck starts claude.exe and agy.exe and never a script. The
// desktop end-to-end test builds it with the .NET Framework compiler and copies it under the program's name. Each run
// starts the command in "<its own path>.target", one argument per line, with the arguments it was given added, on
// the same standard input, output and error, and with the variables in "<its own path without .exe>.env", one
// NAME=VALUE per line, read afresh each run so a test can change how the stand-in answers between runs.
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;

static class StandInProgram
{
    static int Main(string[] args)
    {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        string[] target = File.ReadAllLines(self + ".target");
        // No standard stream is redirected, so the command inherits this program's own.
        var start = new ProcessStartInfo(target[0]) { UseShellExecute = false };
        start.Arguments = string.Join(" ", target.Skip(1).Concat(args).Select(Quote));
        string variables = Path.ChangeExtension(self, ".env");
        if (File.Exists(variables))
        {
            foreach (string line in File.ReadAllLines(variables))
            {
                int equals = line.IndexOf('=');
                if (equals > 0) start.EnvironmentVariables[line.Substring(0, equals)] = line.Substring(equals + 1);
            }
        }
        using (Process command = Process.Start(start))
        {
            command.WaitForExit();
            return command.ExitCode;
        }
    }

    // Quotes one argument so the command's own C runtime reads it back unchanged, empty and multi-line ones included.
    static string Quote(string argument)
    {
        if (argument.Length > 0 && argument.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return argument;
        var quoted = new StringBuilder("\"");
        for (int i = 0; ; i++)
        {
            int backslashes = 0;
            while (i < argument.Length && argument[i] == '\\') { backslashes++; i++; }
            if (i == argument.Length) { quoted.Append('\\', backslashes * 2); break; }
            if (argument[i] == '"') quoted.Append('\\', backslashes * 2 + 1).Append('"');
            else quoted.Append('\\', backslashes).Append(argument[i]);
        }
        return quoted.Append('"').ToString();
    }
}
