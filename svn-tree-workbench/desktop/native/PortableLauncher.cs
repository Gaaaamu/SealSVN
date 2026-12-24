// Single-file Windows entry. It installs the App once into a fixed, recorded
// directory and then starts it from there; business commands stay in the CLI.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

internal static class PortableLauncher
{
    private static readonly Encoding Utf8 = new UTF8Encoding(false);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(uint processId);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(IntPtr handle, byte[] bytes, uint count, out uint written, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, uint size, IntPtr read, out uint available, IntPtr remaining);
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo {
        public int Size; public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short Show, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint Id, ThreadId; }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SecurityAttributes security, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfoEx startup, out ProcessInfo result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);


    private static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
            else { result.Append('\\', slashes); result.Append(c); }
            slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }

    private static string Json(string value)
    {
        var result = new StringBuilder("\"");
        foreach (char c in value) {
            if (c == '"' || c == '\\') result.Append('\\').Append(c);
            else if (c < 32) result.Append("\\u").Append(((int)c).ToString("x4"));
            else result.Append(c);
        }
        return result.Append('"').ToString();
    }

    private static void PrepareConsole()
    {
        // Preserve inherited pipes/files. Only attach for an interactive caller
        // that did not supply stdout; no console is allocated on double-click.
        var output = GetStdHandle(-11);
        if (output == IntPtr.Zero || output == new IntPtr(-1)) AttachConsole(0xffffffff);
        // WinExe processes may have valid redirected handles without a console.
        // Console.InputEncoding would call SetConsoleCP and fail in that case.
        // Forward raw bytes and encode only this launcher's own diagnostics.
    }

    private static void Pump(Stream source, Stream destination)
    {
        var bytes = new byte[65536];
        int count;
        while ((count = source.Read(bytes, 0, bytes.Length)) != 0) {
            destination.Write(bytes, 0, count);
            destination.Flush();
        }
    }

    private static void WriteText(Stream stream, string text)
    {
        try {
            var bytes = Utf8.GetBytes(text + "\n");
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();
        } catch (IOException) { } catch (ObjectDisposedException) { }
    }

    private static void ForwardOutput(Process child, Stream source, int standardHandle)
    {
        try {
            // Framework FileStream treats a broken output pipe as a zero-byte
            // write. Check the native result so an abandoned MCP exits promptly.
            var handle = GetStdHandle(standardHandle);
            var pipe = ((FileStream)source).SafeFileHandle.DangerousGetHandle();
            var bytes = new byte[65536];
            for (;;) {
                uint available;
                if (!PeekNamedPipe(pipe, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero)) {
                    int code = Marshal.GetLastWin32Error();
                    if (code == 109 || code == 232) return; // broken/closed pipe
                    throw new IOException("Adapter output pipe failed: " + code);
                }
                if (available == 0) {
                    if (child.HasExited) {
                        // Check again after exit so a last write racing the first
                        // peek is drained. Descendants may retain inherited pipe
                        // handles; their lifetime must not extend this adapter.
                        if (!PeekNamedPipe(pipe, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero) || available == 0) return;
                    }
                    if (available == 0) { Thread.Sleep(5); continue; }
                }
                int count = source.Read(bytes, 0, (int)Math.Min(available, (uint)bytes.Length));
                if (count == 0) return;
                while (count != 0) {
                    uint written;
                    if (!WriteFile(handle, bytes, (uint)count, out written, IntPtr.Zero))
                        throw new IOException("Caller output pipe failed: " + Marshal.GetLastWin32Error());
                    if (written == 0) throw new IOException("Caller output pipe made no progress.");
                    count -= (int)written;
                    if (count > 0) Buffer.BlockCopy(bytes, (int)written, bytes, 0, count);
                }
            }
        }
        catch {
            // A closed caller pipe must not leave the adapter blocked forever
            // writing into an undrained pipe. The shared runtime has its own life.
            try { if (!child.HasExited) child.Kill(); } catch (InvalidOperationException) { }
            throw;
        }
    }

    private sealed class PipedProcess : IDisposable
    {
        public Process Process;
        public Stream Input, Output, Error;
        public void Dispose() {
            if (Input != null) Input.Dispose();
            if (Output != null) Output.Dispose();
            if (Error != null) Error.Dispose();
            if (Process != null) Process.Dispose();
        }
    }

    private static PipedProcess StartPipedProcess(ProcessStartInfo start)
    {
        // Framework Process.Start inherits unrelated handles as well as stdio.
        // An explicit handle list prevents a shared runtime descendant from
        // retaining the caller's pipes and delaying the caller's close event.
        var security = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Inherit = 1 };
        IntPtr inputRead = IntPtr.Zero, inputWrite = IntPtr.Zero, outputRead = IntPtr.Zero, outputWrite = IntPtr.Zero;
        IntPtr errorRead = IntPtr.Zero, errorWrite = IntPtr.Zero, attributes = IntPtr.Zero, handles = IntPtr.Zero, environment = IntPtr.Zero;
        var information = new ProcessInfo();
        bool initialized = false;
        var result = new PipedProcess();
        try {
            if (!CreatePipe(out inputRead, out inputWrite, ref security, 0)
                || !CreatePipe(out outputRead, out outputWrite, ref security, 0)
                || !CreatePipe(out errorRead, out errorWrite, ref security, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
            foreach (var handle in new[] { inputWrite, outputRead, errorRead })
                if (!SetHandleInformation(handle, 1, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error());
            initialized = true;
            handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handles, 0, inputRead);
            Marshal.WriteIntPtr(handles, IntPtr.Size, outputWrite);
            Marshal.WriteIntPtr(handles, IntPtr.Size * 2, errorWrite);
            if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            var keys = new string[start.EnvironmentVariables.Count];
            start.EnvironmentVariables.Keys.CopyTo(keys, 0);
            Array.Sort(keys, StringComparer.OrdinalIgnoreCase);
            var block = new StringBuilder();
            foreach (var key in keys) block.Append(key).Append('=').Append(start.EnvironmentVariables[key]).Append('\0');
            environment = Marshal.StringToHGlobalUni(block.Append('\0').ToString());
            var startup = new StartupInfoEx { Attributes = attributes };
            startup.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Startup.Flags = 0x100; // STARTF_USESTDHANDLES
            startup.Startup.Input = inputRead; startup.Startup.Output = outputWrite; startup.Startup.Error = errorWrite;
            // Suspended until Process owns an open process handle, avoiding a
            // fast command disappearing before GetProcessById can attach.
            if (!CreateProcess(start.FileName, new StringBuilder(Quote(start.FileName) + " " + start.Arguments), IntPtr.Zero, IntPtr.Zero,
                true, 0x08080404, environment, start.WorkingDirectory, ref startup, out information))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            result.Process = Process.GetProcessById((int)information.Id);
            var ownedProcessHandle = result.Process.Handle;
            result.Input = new FileStream(new SafeFileHandle(inputWrite, true), FileAccess.Write, 1, false); inputWrite = IntPtr.Zero;
            result.Output = new FileStream(new SafeFileHandle(outputRead, true), FileAccess.Read, 1, false); outputRead = IntPtr.Zero;
            result.Error = new FileStream(new SafeFileHandle(errorRead, true), FileAccess.Read, 1, false); errorRead = IntPtr.Zero;
            if (ResumeThread(information.Thread) == uint.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error());
            return result;
        } catch {
            if (information.Process != IntPtr.Zero) TerminateProcess(information.Process, 1);
            result.Dispose();
            throw;
        } finally {
            foreach (var handle in new[] { inputRead, inputWrite, outputRead, outputWrite, errorRead, errorWrite, information.Thread, information.Process })
                if (handle != IntPtr.Zero) CloseHandle(handle);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
            if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
        }
    }

    private enum Mode { Gui, Automation, Cli }

    private static ProcessStartInfo StartInfo(string root, string[] args, bool desktop)
    {
        var command = new StringBuilder();
        foreach (var arg in args) {
            if (command.Length != 0) command.Append(' ');
            command.Append(Quote(arg));
        }
        var start = new ProcessStartInfo(Path.Combine(root, desktop ? "SealSVN.exe" : "sealsvn.com"), command.ToString()) {
            UseShellExecute = false,
            CreateNoWindow = true,
            // CLI --input paths remain relative to the caller, not the program directory.
            WorkingDirectory = desktop ? root : Environment.CurrentDirectory,
        };
        start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        // The shared backend is started from the installed program directory by
        // the App itself; nothing should route it back through this launcher.
        start.EnvironmentVariables.Remove("PORTABLE_EXECUTABLE_FILE");
        start.EnvironmentVariables.Remove("PORTABLE_EXECUTABLE_DIR");
        return start;
    }

    private static int Forward(PipedProcess adapter)
    {
        using (adapter) {
            var child = adapter.Process;
            var input = new Thread(() => {
                try { Pump(Console.OpenStandardInput(), adapter.Input); adapter.Input.Close(); }
                catch (IOException) { } catch (ObjectDisposedException) { }
            }) { IsBackground = true };
            input.Start();
            var output = Task.Run(() => ForwardOutput(child, adapter.Output, -11));
            var error = Task.Run(() => ForwardOutput(child, adapter.Error, -12));
            child.WaitForExit();
            Task.WaitAll(output, error);
            return child.ExitCode;
        }
    }

    private static void Install(string directory, string build)
    {
        var target = PortableInstall.Normalize(directory);
        Directory.CreateDirectory(Path.GetDirectoryName(target));
        // Same-volume sibling, so publishing the finished tree is one rename.
        var staging = PortableInstall.SiblingPath(target, "staging");
        PortableInstall.CreatePrivateDirectory(staging);
        // Windows never renames a process's working directory. The App starts
        // this launcher from inside the program directory, so step out of it.
        var workingDirectory = Environment.CurrentDirectory;
        Environment.CurrentDirectory = Environment.SystemDirectory;
        try {
            var assembly = Assembly.GetExecutingAssembly();
            using (var payload = assembly.GetManifestResourceStream("SealSvnPortableApp")) {
                if (payload == null) throw new InvalidDataException("Portable App payload is missing.");
                PortableInstall.Extract(payload, staging);
            }
            using (var uninstaller = assembly.GetManifestResourceStream("SealSvnPortableUninstaller")) {
                if (uninstaller == null) throw new InvalidDataException("Portable uninstaller is missing.");
                using (var file = new FileStream(Path.Combine(staging, PortableInstall.UninstallerName), FileMode.CreateNew, FileAccess.Write)) uninstaller.CopyTo(file);
            }
            // The marker is the completion flag and is written last.
            PortableInstall.WriteMarker(staging, build);
            if (Directory.Exists(target)) {
                if (PortableInstall.IsEmpty(target)) Directory.Delete(target);
                else {
                    var old = PortableInstall.SiblingPath(target, "old");
                    try { PortableInstall.MoveDirectory(target, old); }
                    catch (IOException) { throw UpdateBlocked(build, target); }
                    catch (UnauthorizedAccessException) { throw UpdateBlocked(build, target); }
                    try { PortableInstall.MoveDirectory(staging, target); }
                    catch { PortableInstall.MoveDirectory(old, target); throw; }
                    PortableInstall.DeleteWithRetry(old, 30);
                    return;
                }
            }
            PortableInstall.MoveDirectory(staging, target);
        } finally {
            if (Directory.Exists(staging)) PortableInstall.DeleteWithRetry(staging, 30);
            // CLI --input paths are relative to the caller's directory.
            try { Environment.CurrentDirectory = workingDirectory; } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    private static PortableException UpdateBlocked(string build, string directory)
    {
        return new PortableException("PORTABLE_UPDATE_BLOCKED", PortableInstall.InUseText("updateBlockedCli",
            "version", PortableInstall.VersionOf(build), "holders", PortableInstall.DescribeRunningInline(directory, -1)));
    }

    /// Earlier releases extracted every call into %TEMP%. Remove only those
    /// exact private directory names and finished uninstaller copies; anything
    /// still in use is left alone.
    private static void CleanupLegacyTemporaryFiles()
    {
        try {
            var temp = Path.GetTempPath();
            var directory = new System.Text.RegularExpressions.Regex("^sealsvn-portable-[0-9a-f]{32}$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            foreach (var candidate in Directory.EnumerateDirectories(temp, "sealsvn-portable-*")) {
                if (!directory.IsMatch(Path.GetFileName(candidate))) continue;
                try { Directory.Delete(candidate, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
            var file = new System.Text.RegularExpressions.Regex("^sealsvn-uninstall-[0-9a-f]{32}\\.exe$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            foreach (var candidate in Directory.EnumerateFiles(temp, "sealsvn-uninstall-*.exe")) {
                if (!file.IsMatch(Path.GetFileName(candidate))) continue;
                try { File.Delete(candidate); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    private static int Start(string directory, string build, string[] args, Mode mode)
    {
        Process desktopChild = null;
        PipedProcess adapter = null;
        var mutex = PortableInstall.Lock(directory, 10 * 60 * 1000);
        try {
            PortableInstall.CleanupSiblings(directory);
            var installed = PortableInstall.InstalledBuild(directory);
            // A newer installation is never replaced by an older portable (for
            // example an Agent configuration still naming a previous EXE): it is
            // simply started. Same version with another build id still updates.
            if (installed != build && !PortableInstall.IsNewerVersion(installed, build)) {
                if (Directory.Exists(directory)) {
                    if (!PortableInstall.HasMarker(directory) && !PortableInstall.IsEmpty(directory)) {
                        throw new PortableException("PORTABLE_INSTALL_UNAVAILABLE", PortableInstall.Text("notEmpty", "path", directory));
                    }
                    // Never replace files under a running old version and never stop it.
                    if (PortableInstall.HasMarker(directory) && PortableInstall.RunningFrom(directory, -1).Count > 0) throw UpdateBlocked(build, directory);
                }
                if (mode == Mode.Gui) PortableDialogs.RunWithProgress(PortableInstall.Text("preparing"), () => Install(directory, build));
                else Install(directory, build);
                CleanupLegacyTemporaryFiles();
            }
            PortableInstall.WriteRecord(directory);
            var start = StartInfo(PortableInstall.Normalize(directory), args, mode != Mode.Cli);
            if (mode != Mode.Cli) desktopChild = Process.Start(start);
            else {
                // Forward through explicit child pipes; do not leak caller handles
                // into descendants (in particular an independently owned backend).
                foreach (int standard in new[] { -10, -11, -12 }) {
                    var handle = GetStdHandle(standard);
                    if (handle != IntPtr.Zero && handle != new IntPtr(-1)
                        && !SetHandleInformation(handle, 1, 0)) throw new IOException("Could not isolate caller pipe: " + Marshal.GetLastWin32Error());
                }
                adapter = StartPipedProcess(start);
            }
        } finally {
            // Children run outside the lock; an updater detects them as running.
            PortableInstall.Release(mutex);
        }
        if (mode == Mode.Gui) { desktopChild.Dispose(); return 0; } // the launcher need not outlive the GUI
        if (mode == Mode.Automation) { using (desktopChild) { desktopChild.WaitForExit(); return desktopChild.ExitCode; } }
        return Forward(adapter);
    }

    /// In-app update: the App started this downloaded launcher and is exiting.
    /// Wait for it and for the program directory to fall quiet (the shared
    /// backend stops shortly after its last client) before the normal start
    /// replaces the installation. Anything still running after that gets the
    /// usual retry dialog; nothing is ever stopped from here.
    private static void WaitForPreviousCopy(int processId)
    {
        try {
            using (var previous = Process.GetProcessById(processId)) previous.WaitForExit(60 * 1000);
        } catch (ArgumentException) { } catch (InvalidOperationException) { } catch (Win32Exception) { }
        string directory = PortableInstall.ReadRecord();
        if (directory == null || !PortableInstall.HasMarker(directory)) return;
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (PortableInstall.RunningFrom(directory, -1).Count > 0 && DateTime.UtcNow < deadline) Thread.Sleep(250);
    }

    /// Declining the in-app update's retry dialog brings back the installed version.
    private static void StartInstalled(string directory)
    {
        try {
            if (PortableInstall.HasMarker(directory)) using (Process.Start(StartInfo(PortableInstall.Normalize(directory), new string[0], true))) { }
        } catch (Win32Exception) { } catch (IOException) { } catch (InvalidOperationException) { }
    }

    private static int Run(string[] args, Mode mode, bool inAppUpdate)
    {
        string build = PortableInstall.ResourceText("SealSvnPortableBuild").Trim();
        string record = PortableInstall.ReadRecord();
        string directory = record ?? PortableInstall.DefaultAppDirectory();
        bool chosenNow = false;
        if (record == null && mode == Mode.Gui) {
            directory = PortableDialogs.ChooseDirectory(directory, null);
            if (directory == null) return 0;
            // The dialog holds no lock. If a CLI/MCP call installed and recorded
            // a directory meanwhile, use it instead of creating a second copy.
            var recordedMeanwhile = PortableInstall.ReadRecord();
            if (recordedMeanwhile != null) { record = recordedMeanwhile; directory = recordedMeanwhile; }
            else chosenNow = true;
        }
        for (;;) {
            // A missing default (or just chosen) directory is created. A
            // recorded custom directory that vanished is not silently recreated.
            bool allowMissing = record == null || chosenNow || PortableInstall.SameDirectory(directory, PortableInstall.DefaultAppDirectory());
            string problem = PortableInstall.LocationProblem(directory, allowMissing);
            if (problem != null) {
                if (mode != Mode.Gui) throw new PortableException("PORTABLE_INSTALL_UNAVAILABLE", PortableInstall.Text("installUnavailable", "path", directory, "reason", problem));
                directory = PortableDialogs.ChooseDirectory(directory, problem);
                if (directory == null) return 0;
                chosenNow = true;
                continue;
            }
            try { return Start(directory, build, args, mode); }
            catch (PortableException error) {
                if (mode != Mode.Gui) throw;
                if (error.Code == "PORTABLE_UPDATE_BLOCKED") {
                    if (PortableDialogs.RetryUpdate(PortableInstall.InUseText("updateBlocked",
                        "version", PortableInstall.VersionOf(build), "holders", PortableInstall.DescribeRunningInline(directory, -1)))) continue;
                    if (inAppUpdate) StartInstalled(directory);
                    return 0;
                }
                if (error.Code != "PORTABLE_INSTALL_UNAVAILABLE") throw;
                directory = PortableDialogs.ChooseDirectory(directory, error.Message);
                if (directory == null) return 0;
                chosenNow = true;
            }
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        int previousProcess = 0;
        bool inAppUpdate = args.Length == 2 && args[0] == "--install-update" && int.TryParse(args[1], out previousProcess) && previousProcess > 0;
        if (inAppUpdate) args = new string[0];
        var mode = args.Length == 0 ? Mode.Gui
            : args[0] == "--desktop-smoke" || args[0] == "--desktop-e2e" ? Mode.Automation : Mode.Cli;
        if (mode == Mode.Cli) PrepareConsole();
        if (mode == Mode.Gui) PortableDialogs.Initialize();
        try {
            if (inAppUpdate) WaitForPreviousCopy(previousProcess);
            return Run(args, mode, inAppUpdate);
        } catch (Exception error) {
            var known = error as PortableException;
            string code = known != null ? known.Code : "PORTABLE_START_FAILED";
            string message = known != null ? error.Message : PortableInstall.Text("startFailed", "message", error.Message);
            if (mode == Mode.Gui) PortableDialogs.Error(message);
            else {
                if (mode == Mode.Cli && args[0] != "mcp") {
                    WriteText(Console.OpenStandardOutput(), "{\"schemaVersion\":1,\"ok\":false,\"error\":{\"code\":" + Json(code) + ",\"message\":" + Json(message) + "}}");
                }
                WriteText(Console.OpenStandardError(), code + ": " + message);
            }
            return 1;
        }
    }
}
