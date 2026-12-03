// Windows-only transport and console host. Business operations remain in TypeScript.
using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

internal static class RuntimeBridge
{
    private const int MaximumLine = 32 * 1024 * 1024;
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
    private static readonly object OutputLock = new object();
    private static readonly ConcurrentDictionary<int, StreamWriter> Writers = new ConcurrentDictionary<int, StreamWriter>();
    private static int Sequence;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint instances,
        uint outputSize, uint inputSize, uint timeout, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Write(string line) { lock (OutputLock) { Console.Out.WriteLine(line); Console.Out.Flush(); } }

    private static string ReadLine(TextReader reader)
    {
        var value = new StringBuilder();
        for (;;) {
            int c = reader.Read();
            if (c < 0) return value.Length == 0 ? null : value.ToString();
            if (c == '\n') return value.ToString().TrimEnd('\r');
            if (value.Length >= MaximumLine) throw new IOException("IPC frame exceeds its limit.");
            value.Append((char)c);
        }
    }

    private static void VerifyPeer(SafePipeHandle pipe, bool server)
    {
        uint pid;
        bool found = server ? GetNamedPipeClientProcessId(pipe, out pid) : GetNamedPipeServerProcessId(pipe, out pid);
        if (!found) throw new Win32Exception(Marshal.GetLastWin32Error());
        using (var peer = Process.GetProcessById((int)pid)) {
            IntPtr token;
            if (!OpenProcessToken(peer.Handle, 8, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            try { using (var identity = new WindowsIdentity(token)) {
                if (!User.Equals(identity.User)) throw new UnauthorizedAccessException("IPC peer belongs to another Windows user.");
            } } finally { CloseHandle(token); }
        }
    }

    private static NamedPipeServerStream CreateListener(string name, bool first)
    {
        var security = new PipeSecurity();
        security.SetAccessRuleProtection(true, false);
        security.SetOwner(User);
        security.AddAccessRule(new PipeAccessRule(User, PipeAccessRights.FullControl, AccessControlType.Allow));
        var descriptor = security.GetSecurityDescriptorBinaryForm();
        var pinned = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
        try {
            var attributes = new SecurityAttributes {
                Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pinned.AddrOfPinnedObject(), Inherit = 0
            };
            // Duplex, overlapped, first-instance election; byte mode, reject remote clients.
            var handle = CreateNamedPipe(@"\\.\pipe\" + name, 3u | 0x40000000u | (first ? 0x80000u : 0u),
                8, 255, 65536, 65536, 0, ref attributes);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        } finally { pinned.Free(); }
    }

    private static void ServePeer(NamedPipeServerStream pipe)
    {
        int id = Interlocked.Increment(ref Sequence);
        try {
            VerifyPeer(pipe.SafePipeHandle, true);
            using (pipe)
            using (var reader = new StreamReader(pipe, Utf8, false, 65536, true))
            using (var writer = new StreamWriter(pipe, Utf8, 65536, true) { AutoFlush = true }) {
                Writers[id] = writer;
                Write("+" + id);
                string line;
                while ((line = ReadLine(reader)) != null) Write(id + "\t" + line);
            }
        } catch (IOException) { } catch (UnauthorizedAccessException) { } catch (Win32Exception) { }
        finally { StreamWriter removed; Writers.TryRemove(id, out removed); pipe.Dispose(); Write("-" + id); }
    }

    private static int Serve(string name)
    {
        var listener = CreateListener(name, true);
        Write("READY");
        var accepting = new Thread(() => {
            try {
                for (;;) {
                    listener.WaitForConnection();
                    var connected = listener;
                    // Keep a listening instance alive before handling/disconnecting a peer.
                    listener = CreateListener(name, false);
                    Task.Run(() => ServePeer(connected));
                }
            } catch (ObjectDisposedException) { } catch (IOException) { }
        }) { IsBackground = true };
        accepting.Start();
        try {
            string line;
            while ((line = ReadLine(Console.In)) != null) {
                int separator = line.IndexOf('\t'), id;
                if (separator < 1 || !int.TryParse(line.Substring(0, separator), out id)) continue;
                StreamWriter writer;
                if (!Writers.TryGetValue(id, out writer)) continue;
                try { lock (writer) { writer.WriteLine(line.Substring(separator + 1)); } }
                catch (IOException) { } catch (ObjectDisposedException) { }
            }
        } finally {
            listener.Dispose();
            foreach (var writer in Writers.Values) { try { writer.Dispose(); } catch (IOException) { } }
        }
        return 0;
    }

    private static int Connect(string name)
    {
        using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification)) {
            try { pipe.Connect(800); } catch (TimeoutException) { return 3; }
            VerifyPeer(pipe.SafePipeHandle, false);
            Write("CONNECTED");
            var outgoing = new Thread(() => {
                try {
                    using (var writer = new StreamWriter(pipe, Utf8, 65536, true) { AutoFlush = true }) {
                        string line;
                        while ((line = ReadLine(Console.In)) != null) writer.WriteLine(line);
                    }
                } catch (IOException) { } catch (ObjectDisposedException) { }
                finally { pipe.Dispose(); }
            }) { IsBackground = true };
            outgoing.Start();
            try {
                using (var reader = new StreamReader(pipe, Utf8, false, 65536, true)) {
                    string line;
                    while ((line = ReadLine(reader)) != null) Write(line);
                }
            } catch (ObjectDisposedException) { } catch (IOException) { }
        }
        return 0;
    }

    // CommandLineToArgvW / CRT escaping, without cmd.exe interpolation.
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
        result.Append('\\', slashes * 2); result.Append('"'); return result.ToString();
    }

    private static void Pump(Stream source, Stream destination)
    {
        var buffer = new byte[65536];
        int count;
        while ((count = source.Read(buffer, 0, buffer.Length)) != 0) {
            destination.Write(buffer, 0, count);
            // MCP peers keep stdin open. A small request/response must not wait
            // for the FileStream buffer to fill or for the sender to reach EOF.
            destination.Flush();
        }
    }

    private static int Launch(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        bool mcp = args.Length > 0 && args[0] == "mcp";
        string entry = Path.Combine(root, "resources", "app.asar.unpacked", "server", "dist", mcp ? "mcp.mjs" : "cli.mjs");
        var arguments = new StringBuilder(Quote(entry));
        for (int i = mcp ? 1 : 0; i < args.Length; i++) arguments.Append(" ").Append(Quote(args[i]));
        var start = new ProcessStartInfo(Path.Combine(root, "SealSVN.exe"), arguments.ToString()) {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
        using (var child = Process.Start(start)) {
            var input = new Thread(() => {
                try { Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream); child.StandardInput.Close(); }
                catch (IOException) { } catch (ObjectDisposedException) { }
            }) { IsBackground = true };
            input.Start();
            var output = Task.Run(() => Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput()));
            var error = Task.Run(() => Pump(child.StandardError.BaseStream, Console.OpenStandardError()));
            child.WaitForExit(); Task.WaitAll(output, error); return child.ExitCode;
        }
    }

    private static void ListLegacyDesktop()
    {
        foreach (var process in Process.GetProcessesByName("SealSVN")) {
            using (process) {
                try {
                    IntPtr token;
                    if (!OpenProcessToken(process.Handle, 8, out token)) continue;
                    bool sameUser;
                    try { using (var identity = new WindowsIdentity(token)) sameUser = User.Equals(identity.User); }
                    finally { CloseHandle(token); }
                    if (!sameUser) continue;
                    string root = Path.GetDirectoryName(process.MainModule.FileName);
                    if (!File.Exists(Path.Combine(root, "resources", "app.asar.unpacked", "server", "dist", "runtime-bridge.exe"))) {
                        Write(process.Id.ToString());
                    }
                } catch (Win32Exception) { } catch (InvalidOperationException) { }
            }
        }
    }

    public static int Main(string[] args)
    {
        Console.InputEncoding = Utf8; Console.OutputEncoding = Utf8;
        try {
            if (string.Equals(Path.GetExtension(Environment.GetCommandLineArgs()[0]), ".com", StringComparison.OrdinalIgnoreCase)) return Launch(args);
            if (args.Length == 1 && args[0] == "--identity") { Write(User.Value); return 0; }
            if (args.Length == 1 && args[0] == "--legacy-desktop") { ListLegacyDesktop(); return 0; }
            if (args.Length == 2 && args[0] == "--server") return Serve(args[1]);
            if (args.Length == 2 && args[0] == "--client") return Connect(args[1]);
            return Launch(args);
        } catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
