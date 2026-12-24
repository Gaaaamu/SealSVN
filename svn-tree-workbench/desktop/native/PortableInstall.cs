// Fixed-location installation shared by the portable launcher and its uninstaller.
// C# 5 / .NET Framework 4: no string interpolation or null-conditional operators.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class PortableException : Exception
{
    public readonly string Code;
    public PortableException(string code, string message) : base(message) { Code = code; }
}

internal static class PortableInstall
{
    public const string HomeVariable = "SEALSVN_PORTABLE_HOME";
    public const string MarkerName = ".sealsvn-portable.json";
    public const string UninstallerName = "Uninstall SealSVN.exe";
    private const string RecordName = "portable.json";
    private static readonly Encoding Utf8 = new UTF8Encoding(false);
    private static readonly Regex SiblingSuffix = new Regex(@"^\.(staging|old|removing)-[0-9a-f]{32}$", RegexOptions.IgnoreCase);
    private static Dictionary<string, object> strings;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public int Size; public int Usage; public int ProcessId; public IntPtr DefaultHeapId; public int ModuleId;
        public int Threads; public int ParentProcessId; public int BasePriority; public int Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeFile;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, int processId);
    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

    // ---- Locations -------------------------------------------------------

    public static string Home()
    {
        var configured = Environment.GetEnvironmentVariable(HomeVariable);
        if (!string.IsNullOrEmpty(configured)) {
            if (!IsFullyQualified(configured)) throw new PortableException("PORTABLE_START_FAILED", HomeVariable + " must be an absolute local path.");
            return Normalize(configured);
        }
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SealSVN");
    }

    public static string RecordPath() { return Path.Combine(Home(), RecordName); }
    public static string DefaultAppDirectory() { return Path.Combine(Home(), "app"); }

    public static string StateDirectory()
    {
        var configured = Environment.GetEnvironmentVariable("SVN_TREE_WORKBENCH_STATE_DIR");
        if (!string.IsNullOrEmpty(configured)) return Path.GetFullPath(configured);
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SVN Tree Workbench");
    }

    public static bool IsFullyQualified(string value)
    {
        if (string.IsNullOrEmpty(value) || value.IndexOfAny(Path.GetInvalidPathChars()) >= 0) return false;
        if (value.StartsWith(@"\\?\", StringComparison.Ordinal) || value.StartsWith(@"\\.\", StringComparison.Ordinal)) return false;
        return Regex.IsMatch(value, @"^[A-Za-z]:\\") || Regex.IsMatch(value, @"^\\\\[^\\]+\\[^\\]+");
    }

    public static string Normalize(string value) { return Path.GetFullPath(value).TrimEnd('\\'); }

    public static bool SameDirectory(string left, string right)
    {
        return string.Equals(Normalize(left), Normalize(right), StringComparison.OrdinalIgnoreCase);
    }

    // ---- Location record -------------------------------------------------

    public static string ReadRecord()
    {
        try {
            var text = File.ReadAllText(RecordPath(), Utf8);
            var value = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
            object directory;
            if (value != null && value.TryGetValue("appDirectory", out directory) && directory is string
                && IsFullyQualified((string)directory) && Path.GetPathRoot((string)directory).Length < Normalize((string)directory).Length) {
                return Normalize((string)directory);
            }
        } catch (IOException) { } catch (UnauthorizedAccessException) { } catch (ArgumentException) { } catch (InvalidOperationException) { }
        return null; // Missing or unreadable records are treated as a first run.
    }

    public static void WriteRecord(string directory)
    {
        var current = ReadRecord();
        if (current != null && SameDirectory(current, directory)) return;
        var home = Home();
        Directory.CreateDirectory(home);
        var target = RecordPath();
        var temporary = Path.Combine(home, "." + RecordName + "." + Guid.NewGuid().ToString("N") + ".tmp");
        var json = new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
            { "schemaVersion", 1 }, { "appDirectory", Normalize(directory) }
        });
        File.WriteAllText(temporary, json, Utf8);
        try {
            if (File.Exists(target)) File.Replace(temporary, target, null);
            else File.Move(temporary, target);
        } finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    public static void DeleteRecordIfFor(string directory)
    {
        var current = ReadRecord();
        var path = RecordPath();
        if (File.Exists(path) && (current == null || SameDirectory(current, directory))) File.Delete(path);
        try { Directory.Delete(Home()); } catch (IOException) { } catch (UnauthorizedAccessException) { } // only when empty
    }

    /// <summary>
    /// Takes back the Agent skill SealSVN installed (server/src/agent-skill.ts):
    /// the junctions it recorded and its own SKILL.md. Anything else in those
    /// places is left alone, and a failure here never fails the uninstall.
    /// </summary>
    public static void RemoveAgentSkill()
    {
        var record = Path.Combine(StateDirectory(), "agent-skill.json");
        try {
            if (!File.Exists(record)) return;
            var value = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(record, Utf8));
            object links;
            if (value != null && value.TryGetValue("links", out links) && links is System.Collections.ArrayList) {
                foreach (var item in (System.Collections.ArrayList)links) {
                    var link = item as string;
                    if (link == null || !Directory.Exists(link)) continue;
                    if ((File.GetAttributes(link) & FileAttributes.ReparsePoint) == 0) continue;
                    try { Directory.Delete(link); } catch (IOException) { } catch (UnauthorizedAccessException) { } // the link, never its target
                }
            }
            object directoryValue;
            var directory = value != null && value.TryGetValue("skillDirectory", out directoryValue) ? directoryValue as string : null;
            if (directory != null) {
                var file = Path.Combine(directory, "SKILL.md");
                if (File.Exists(file) && Regex.IsMatch(File.ReadAllText(file, Utf8), "^  generator: SealSVN\\r?$", RegexOptions.Multiline)) {
                    File.Delete(file);
                    try { Directory.Delete(directory); } catch (IOException) { } catch (UnauthorizedAccessException) { } // only when empty
                }
            }
            File.Delete(record);
        } catch (Exception) { }
    }

    // ---- Installed build marker ------------------------------------------

    public static string InstalledBuild(string directory)
    {
        try {
            if (!File.Exists(Path.Combine(directory, "SealSVN.exe")) || !File.Exists(Path.Combine(directory, "sealsvn.com"))) return null;
            var value = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(directory, MarkerName), Utf8));
            object build;
            return value != null && value.TryGetValue("build", out build) ? build as string : null;
        } catch (IOException) { } catch (UnauthorizedAccessException) { } catch (ArgumentException) { } catch (InvalidOperationException) { }
        return null;
    }

    public static bool HasMarker(string directory) { return File.Exists(Path.Combine(directory, MarkerName)); }

    /// True only when both builds carry a numeric major.minor.patch version and
    /// the installed one is strictly higher; anything unparsable compares as not newer.
    public static bool IsNewerVersion(string installedBuild, string launcherBuild)
    {
        var installed = ParseVersion(VersionOf(installedBuild));
        var launcher = ParseVersion(VersionOf(launcherBuild));
        if (installed == null || launcher == null) return false;
        for (int index = 0; index < 3; index++) {
            if (installed[index] != launcher[index]) return installed[index] > launcher[index];
        }
        return false;
    }

    private static long[] ParseVersion(string version)
    {
        var match = Regex.Match(version ?? "", @"^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$");
        if (!match.Success) return null;
        return new[] { long.Parse(match.Groups[1].Value), long.Parse(match.Groups[2].Value), long.Parse(match.Groups[3].Value) };
    }

    public static string VersionOf(string build)
    {
        if (build == null) return "";
        int plus = build.IndexOf('+');
        return plus < 0 ? build : build.Substring(0, plus);
    }

    // ---- Lock ------------------------------------------------------------

    public static Mutex Lock(string directory, int timeoutMs)
    {
        string hash;
        using (var sha = SHA256.Create()) {
            var bytes = sha.ComputeHash(Utf8.GetBytes(Normalize(directory).ToLowerInvariant()));
            hash = BitConverter.ToString(bytes, 0, 16).Replace("-", "");
        }
        var mutex = new Mutex(false, @"Local\SealSVN.PortableInstall." + hash);
        try {
            if (!mutex.WaitOne(timeoutMs)) {
                mutex.Dispose();
                throw new PortableException("PORTABLE_BUSY", Text("busy"));
            }
        } catch (AbandonedMutexException) {
            // A crashed holder never published a half-written directory: every
            // install happens in a staging sibling and is cleaned below.
        }
        return mutex;
    }

    public static void Release(Mutex mutex)
    {
        if (mutex == null) return;
        try { mutex.ReleaseMutex(); } catch (ApplicationException) { }
        mutex.Dispose();
    }

    // ---- Processes -------------------------------------------------------

    public static List<int> RunningFrom(string directory, int excludeProcessId)
    {
        var prefix = Normalize(directory) + "\\";
        var result = new List<int>();
        foreach (var process in Process.GetProcesses()) {
            using (process) {
                if (process.Id == excludeProcessId || process.Id == 0) continue;
                var image = ImagePath(process.Id);
                if (image != null && image.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) result.Add(process.Id);
            }
        }
        return result;
    }

    /// What keeps a program directory in use, one line per thing the person
    /// can close: the window, each program calling SealSVN (an Agent's MCP or
    /// a command line), or the background service that exits by itself.
    public static List<string> DescribeRunning(string directory, int excludeProcessId)
    {
        var running = RunningFrom(directory, excludeProcessId);
        var inside = new HashSet<int>(running);
        var parents = ParentProcesses();
        bool window = false, background = false, unknownCaller = false;
        var callers = new List<string>();
        foreach (int id in running) {
            int parent;
            // Helpers of another SealSVN process (renderers, the adapter) go with it.
            if (parents.TryGetValue(id, out parent) && inside.Contains(parent)) continue;
            if (string.Equals(Path.GetFileName(ImagePath(id) ?? ""), "SealSVN.exe", StringComparison.OrdinalIgnoreCase)) {
                if (HasWindow(id)) window = true; else background = true;
                continue;
            }
            var caller = Caller(id, parents);
            if (caller == null) unknownCaller = true;
            else if (!callers.Exists(name => string.Equals(name, caller, StringComparison.OrdinalIgnoreCase))) callers.Add(caller);
        }
        var result = new List<string>();
        if (window) result.Add(Text("holderWindow"));
        foreach (var caller in callers) result.Add(Text("holderProgram", "program", caller));
        if (unknownCaller) result.Add(Text("holderCaller"));
        // The background service serves the window and callers above and exits
        // after them; it is named only when nothing else keeps it running.
        if (background && result.Count == 0) result.Add(Text("holderBackground"));
        // Nothing of SealSVN runs, yet a file could not be moved: another program has it open.
        if (result.Count == 0) result.Add(Text("holderFiles"));
        return result;
    }

    public static string DescribeRunningInline(string directory, int excludeProcessId)
    {
        return string.Join(Text("holderSeparator"), DescribeRunning(directory, excludeProcessId));
    }

    /// A message naming what holds SealSVN, with Latin names spaced the way
    /// Chinese text sets them, a space on each side. These messages hold no paths.
    public static string InUseText(string key, params string[] parameters)
    {
        var text = Text(key, parameters);
        text = Regex.Replace(text, "([\u3400-\u9fff])([A-Za-z0-9])", "$1 $2");
        return Regex.Replace(text, "([A-Za-z0-9.])([\u3400-\u9fff])", "$1 $2");
    }

    private static string ImagePath(int processId)
    {
        var handle = OpenProcess(0x1000, false, processId); // PROCESS_QUERY_LIMITED_INFORMATION
        if (handle == IntPtr.Zero) return null;
        try {
            var name = new StringBuilder(32768);
            int size = name.Capacity;
            return QueryFullProcessImageName(handle, 0, name, ref size) ? name.ToString() : null;
        } finally { CloseHandle(handle); }
    }

    private static Dictionary<int, int> ParentProcesses()
    {
        var result = new Dictionary<int, int>();
        var snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        if (snapshot == new IntPtr(-1)) return result;
        try {
            var entry = new ProcessEntry { Size = Marshal.SizeOf(typeof(ProcessEntry)) };
            for (bool more = Process32First(snapshot, ref entry); more; more = Process32Next(snapshot, ref entry)) {
                result[entry.ProcessId] = entry.ParentProcessId;
            }
        } finally { CloseHandle(snapshot); }
        return result;
    }

    private static bool HasWindow(int processId)
    {
        try { using (var process = Process.GetProcessById(processId)) return process.MainWindowHandle != IntPtr.Zero; }
        catch (Exception) { return false; }
    }

    /// The program that started a SealSVN command, looking through `cmd /c`
    /// and a portable launcher in between. Null when that program has exited.
    private static string Caller(int processId, Dictionary<int, int> parents)
    {
        int current = processId;
        for (int depth = 0; depth < 4; depth++) {
            int parent;
            if (!parents.TryGetValue(current, out parent) || parent <= 0 || !StartedBefore(parent, current)) return null;
            var image = ImagePath(parent);
            if (image == null) return null;
            var name = Path.GetFileName(image);
            if (!string.Equals(name, "cmd.exe", StringComparison.OrdinalIgnoreCase) && !IsSealSvnProgram(image)) return DisplayName(image);
            current = parent;
        }
        return null;
    }

    /// The name a person knows a program by, as Task Manager shows it.
    private static string DisplayName(string image)
    {
        try {
            var description = FileVersionInfo.GetVersionInfo(image).FileDescription;
            if (!string.IsNullOrWhiteSpace(description)) return description.Trim();
        }
        catch (Exception) { }
        return Path.GetFileNameWithoutExtension(image);
    }

    private static bool IsSealSvnProgram(string image)
    {
        try { return string.Equals(FileVersionInfo.GetVersionInfo(image).ProductName, "SealSVN", StringComparison.Ordinal); }
        catch (Exception) { return false; }
    }

    /// A recorded parent id may since belong to an unrelated, newer process.
    private static bool StartedBefore(int parent, int child)
    {
        DateTime parentStart, childStart;
        try { using (var process = Process.GetProcessById(parent)) parentStart = process.StartTime; }
        catch (ArgumentException) { return false; } // exited
        catch (Exception) { return true; } // running, start time not readable
        try { using (var process = Process.GetProcessById(child)) childStart = process.StartTime; }
        catch (Exception) { return true; }
        return parentStart <= childStart;
    }

    // ---- Directory helpers -----------------------------------------------

    public static void CreatePrivateDirectory(string path)
    {
        var security = new DirectorySecurity();
        var user = WindowsIdentity.GetCurrent().User;
        security.SetOwner(user);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        Directory.CreateDirectory(path, security);
    }

    public static bool IsEmpty(string directory)
    {
        using (var entries = Directory.EnumerateFileSystemEntries(directory).GetEnumerator()) return !entries.MoveNext();
    }

    /// Renames a program directory. A scanner can hold a file for a moment
    /// after SealSVN exits or right after extraction, so a refusal is retried
    /// for a few seconds unless SealSVN itself is running from the directory.
    public static void MoveDirectory(string source, string destination)
    {
        for (int attempt = 0; ; attempt++) {
            try { Directory.Move(source, destination); return; }
            catch (DirectoryNotFoundException) { throw; }
            catch (IOException) { if (attempt >= 20 || RunningFrom(source, -1).Count > 0) throw; }
            catch (UnauthorizedAccessException) { if (attempt >= 20 || RunningFrom(source, -1).Count > 0) throw; }
            Thread.Sleep(250);
        }
    }

    public static bool DeleteWithRetry(string directory, int attempts)
    {
        for (int attempt = 0; attempt < attempts; attempt++) {
            try { if (Directory.Exists(directory)) Directory.Delete(directory, true); return true; }
            catch (DirectoryNotFoundException) { return true; }
            catch (IOException) { } catch (UnauthorizedAccessException) { }
            Thread.Sleep(100);
        }
        return !Directory.Exists(directory);
    }

    /// Remove staging/old/removing siblings left by an interrupted process. Caller holds the lock.
    public static void CleanupSiblings(string directory)
    {
        var parent = Path.GetDirectoryName(Normalize(directory));
        var prefix = "." + Path.GetFileName(Normalize(directory)) + ".";
        if (parent == null || !Directory.Exists(parent)) return;
        foreach (var candidate in Directory.EnumerateDirectories(parent, prefix + "*")) {
            var name = Path.GetFileName(candidate);
            if (name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && SiblingSuffix.IsMatch(name.Substring(prefix.Length - 1))) {
                DeleteWithRetry(candidate, 3);
            }
        }
    }

    public static string SiblingPath(string directory, string kind)
    {
        var normalized = Normalize(directory);
        return Path.Combine(Path.GetDirectoryName(normalized), "." + Path.GetFileName(normalized) + "." + kind + "-" + Guid.NewGuid().ToString("N"));
    }

    /// Null when the directory can hold an installation; otherwise a user-facing reason.
    public static string LocationProblem(string directory, bool allowMissing)
    {
        if (!IsFullyQualified(directory)) return Text("invalidPath");
        string normalized;
        try { normalized = Normalize(directory); } catch (Exception) { return Text("invalidPath"); }
        if (Path.GetPathRoot(normalized).TrimEnd('\\').Length >= normalized.Length) return Text("invalidPath");
        if (File.Exists(normalized)) return Text("invalidPath");
        string probeDirectory = normalized;
        if (Directory.Exists(normalized)) {
            if (!HasMarker(normalized) && !IsEmpty(normalized)) return Text("notEmpty", "path", normalized);
        } else {
            if (!allowMissing) return Text("missing", "path", normalized);
            probeDirectory = Path.GetDirectoryName(normalized);
            while (probeDirectory != null && !Directory.Exists(probeDirectory)) probeDirectory = Path.GetDirectoryName(probeDirectory);
            if (probeDirectory == null) return Text("notWritable", "message", normalized);
        }
        try {
            var probe = Path.Combine(probeDirectory, ".sealsvn-write-probe-" + Guid.NewGuid().ToString("N"));
            using (new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose)) { }
        } catch (Exception error) {
            if (error is IOException || error is UnauthorizedAccessException || error is NotSupportedException)
                return Text("notWritable", "message", error.Message);
            throw;
        }
        return null;
    }

    // ---- Payload ---------------------------------------------------------

    public static string ResourceText(string name)
    {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name)) {
            if (stream == null) throw new InvalidDataException("Portable resource is missing: " + name);
            using (var reader = new StreamReader(stream, Utf8)) return reader.ReadToEnd();
        }
    }

    public static void Extract(Stream payload, string root)
    {
        var prefix = Path.GetFullPath(root) + Path.DirectorySeparatorChar;
        using (var archive = new ZipArchive(payload, ZipArchiveMode.Read)) {
            foreach (var entry in archive.Entries) {
                var name = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                if (Path.IsPathRooted(name) || name.IndexOf(':') >= 0) throw new InvalidDataException("Invalid portable payload path.");
                var target = Path.GetFullPath(Path.Combine(root, name));
                if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Portable payload escaped its directory.");
                if (name.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)) { Directory.CreateDirectory(target); continue; }
                if (string.Equals(Path.GetFileName(target), MarkerName, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Portable payload contains a reserved file.");
                Directory.CreateDirectory(Path.GetDirectoryName(target));
                using (var source = entry.Open())
                using (var destination = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) source.CopyTo(destination);
            }
        }
    }

    public static void WriteMarker(string directory, string build)
    {
        var json = new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
            { "schemaVersion", 1 }, { "product", "SealSVN" }, { "build", build }, { "version", VersionOf(build) }
        });
        File.WriteAllText(Path.Combine(directory, MarkerName), json, Utf8);
    }

    // ---- Localized text --------------------------------------------------

    public static string Locale()
    {
        try {
            var text = File.ReadAllText(Path.Combine(StateDirectory(), "ui-preferences.locale.json"), Utf8).Trim();
            if (text == "\"en-US\"") return "en-US";
        } catch (IOException) { } catch (UnauthorizedAccessException) { } catch (ArgumentException) { }
        return "zh-CN"; // Product default locale.
    }

    public static string Text(string key, params string[] parameters)
    {
        if (strings == null) {
            var catalogs = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(ResourceText("SealSvnPortableStrings"));
            object selected;
            if (!catalogs.TryGetValue(Locale(), out selected)) catalogs.TryGetValue("en-US", out selected);
            strings = (Dictionary<string, object>)selected;
        }
        object template;
        var value = strings.TryGetValue(key, out template) ? (string)template : key;
        for (int index = 0; index + 1 < parameters.Length; index += 2) value = value.Replace("{{" + parameters[index] + "}}", parameters[index + 1]);
        return value;
    }
}
