// "Uninstall SealSVN.exe", written into the program directory by the portable
// launcher. It removes the program directory and the location record only;
// user state (drafts, registry, preferences) stays in its own directory.
//
// Exit codes: 0 removed, 1 failed, 2 cancelled, 3 SealSVN still running.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class PortableUninstaller
{
    private static bool quiet;
    private static string report;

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

    private static int Finish(int code, string outcome, string message, MessageBoxIcon icon)
    {
        if (report != null) {
            try {
                File.WriteAllText(report, new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
                    { "code", code }, { "outcome", outcome }, { "message", message }
                }), new UTF8Encoding(false));
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
        if (!quiet && message != null) MessageBox.Show(message, "SealSVN", MessageBoxButtons.OK, icon);
        return code;
    }

    private static string Running(string target)
    {
        return PortableInstall.InUseText("uninstallRunning", "holders", PortableInstall.DescribeRunningInline(target, Process.GetCurrentProcess().Id));
    }

    private static string Option(string[] args, string name)
    {
        for (int index = 0; index + 1 < args.Length; index++) if (args[index] == name) return args[index + 1];
        return null;
    }

    /// Stage one runs inside the program directory, which it cannot remove while
    /// its own image is mapped. It hands over to a private copy in %TEMP%.
    private static int HandOver(string[] args)
    {
        var directory = PortableInstall.Normalize(AppDomain.CurrentDomain.BaseDirectory);
        if (!PortableInstall.HasMarker(directory)) return Finish(1, "not-installed", PortableInstall.Text("uninstallNotInstalled"), MessageBoxIcon.Error);
        var copy = Path.Combine(Path.GetTempPath(), "sealsvn-uninstall-" + Guid.NewGuid().ToString("N") + ".exe");
        File.Copy(Assembly.GetExecutingAssembly().Location, copy);
        var command = new StringBuilder("--target ").Append(Quote(directory)).Append(" --parent ").Append(Process.GetCurrentProcess().Id);
        if (quiet) command.Append(" --quiet");
        if (report != null) command.Append(" --report ").Append(Quote(report));
        var start = new ProcessStartInfo(copy, command.ToString()) { UseShellExecute = false, WorkingDirectory = Path.GetTempPath() };
        // The user's state directory override must reach the copy for its messages.
        using (Process.Start(start)) { }
        return 0;
    }

    private static void DeleteOwnCopy()
    {
        // A running image cannot delete itself. The copy has a generated name in
        // %TEMP%; the next portable start also removes any leftover copy.
        var self = Assembly.GetExecutingAssembly().Location;
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
            "/d /c ping -n 3 127.0.0.1 >nul & del /f /q " + Quote(self)) {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetTempPath()
        };
        try { using (Process.Start(start)) { } } catch (System.ComponentModel.Win32Exception) { }
    }

    private static int Remove(string target, int parent)
    {
        try {
            if (parent > 0) using (var process = Process.GetProcessById(parent)) process.WaitForExit(30000);
        } catch (ArgumentException) { } // already exited
        target = PortableInstall.Normalize(target);
        if (!PortableInstall.HasMarker(target)) return Finish(1, "not-installed", PortableInstall.Text("uninstallNotInstalled"), MessageBoxIcon.Error);
        var state = PortableInstall.StateDirectory();
        Mutex mutex;
        try { mutex = PortableInstall.Lock(target, 60000); }
        catch (PortableException) { return Finish(3, "running", Running(target), MessageBoxIcon.Warning); }
        try {
            if (PortableInstall.RunningFrom(target, Process.GetCurrentProcess().Id).Count > 0) {
                return Finish(3, "running", Running(target), MessageBoxIcon.Warning);
            }
            if (!quiet && MessageBox.Show(PortableInstall.Text("uninstallConfirm", "path", target, "stateDirectory", state), "SealSVN",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) {
                return Finish(2, "cancelled", null, MessageBoxIcon.None);
            }
            // One rename either detaches the whole tree or changes nothing, so a
            // file still in use never leaves a half-deleted program directory.
            var removing = PortableInstall.SiblingPath(target, "removing");
            try { PortableInstall.MoveDirectory(target, removing); }
            catch (IOException) { return Finish(3, "running", Running(target), MessageBoxIcon.Warning); }
            catch (UnauthorizedAccessException) { return Finish(3, "running", Running(target), MessageBoxIcon.Warning); }
            // A leftover detached sibling is removed by the next portable start.
            PortableInstall.DeleteWithRetry(removing, 50);
            PortableInstall.RemoveAgentSkill();
            // Last, so an empty record home (the default parent) is removed too.
            PortableInstall.DeleteRecordIfFor(target);
            return Finish(0, "removed", PortableInstall.Text("uninstallDone", "stateDirectory", state), MessageBoxIcon.Information);
        } catch (Exception error) {
            return Finish(1, "failed", PortableInstall.Text("uninstallFailed", "message", error.Message), MessageBoxIcon.Error);
        } finally {
            PortableInstall.Release(mutex);
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        quiet = Array.IndexOf(args, "--quiet") >= 0;
        report = Option(args, "--report");
        Application.EnableVisualStyles();
        var target = Option(args, "--target");
        if (target == null) {
            try { return HandOver(args); }
            catch (Exception error) { return Finish(1, "failed", PortableInstall.Text("uninstallFailed", "message", error.Message), MessageBoxIcon.Error); }
        }
        int parent;
        int.TryParse(Option(args, "--parent"), out parent);
        try { return Remove(target, parent); }
        finally { DeleteOwnCopy(); }
    }
}
