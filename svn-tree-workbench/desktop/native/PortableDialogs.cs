// Interactive (double-click) dialogs of the portable launcher. CLI, MCP and
// automation modes never reach this class and never show a window.
using System;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;

internal static class PortableDialogs
{
    private const string Caption = "SealSVN";

    public static void Initialize()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
    }

    public static void Error(string message)
    {
        MessageBox.Show(message, Caption, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    public static bool RetryUpdate(string message)
    {
        return MessageBox.Show(message, Caption, MessageBoxButtons.RetryCancel, MessageBoxIcon.Warning) == DialogResult.Retry;
    }

    /// Returns the confirmed directory, or null when the user cancels.
    public static string ChooseDirectory(string initial, string problem)
    {
        using (var form = new Form()) {
            form.Text = PortableInstall.Text("chooseTitle");
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.StartPosition = FormStartPosition.CenterScreen;
            form.MaximizeBox = false; form.MinimizeBox = false; form.ShowInTaskbar = true;
            form.AutoScaleMode = AutoScaleMode.Dpi;
            form.AutoSize = true; form.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            form.Padding = new Padding(12);

            var layout = new TableLayoutPanel { ColumnCount = 2, AutoSize = true, Dock = DockStyle.Fill };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            var message = new Label { Text = PortableInstall.Text("chooseMessage", "stateDirectory", PortableInstall.StateDirectory()), AutoSize = true, MaximumSize = new Size(560, 0), Margin = new Padding(0, 0, 0, 10) };
            var error = new Label { Text = problem ?? "", AutoSize = true, MaximumSize = new Size(560, 0), ForeColor = Color.Firebrick, Visible = problem != null, Margin = new Padding(0, 0, 0, 10) };
            var path = new TextBox { Text = initial, Width = 460, Margin = new Padding(0, 0, 8, 0) };
            var browse = new Button { Text = PortableInstall.Text("browse"), AutoSize = true };
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, Dock = DockStyle.Fill, Margin = new Padding(0, 14, 0, 0) };
            var cancel = new Button { Text = PortableInstall.Text("cancel"), DialogResult = DialogResult.Cancel, AutoSize = true };
            var accept = new Button { Text = PortableInstall.Text("ok"), AutoSize = true };
            buttons.Controls.Add(cancel); buttons.Controls.Add(accept);
            layout.Controls.Add(message, 0, 0); layout.SetColumnSpan(message, 2);
            layout.Controls.Add(error, 0, 1); layout.SetColumnSpan(error, 2);
            layout.Controls.Add(path, 0, 2); layout.Controls.Add(browse, 1, 2);
            layout.Controls.Add(buttons, 0, 3); layout.SetColumnSpan(buttons, 2);
            form.Controls.Add(layout);
            form.AcceptButton = accept; form.CancelButton = cancel;

            browse.Click += delegate {
                using (var picker = new FolderBrowserDialog { Description = PortableInstall.Text("browseDescription"), ShowNewFolderButton = true }) {
                    if (picker.ShowDialog(form) != DialogResult.OK) return;
                    // A picked parent folder gets its own product subfolder.
                    var picked = picker.SelectedPath;
                    path.Text = PortableInstall.HasMarker(picked) ? picked : System.IO.Path.Combine(picked, "SealSVN");
                }
            };
            string chosen = null;
            accept.Click += delegate {
                var candidate = path.Text.Trim().Trim('"');
                var reason = PortableInstall.LocationProblem(candidate, true);
                if (reason != null) { error.Text = reason; error.Visible = true; return; }
                chosen = PortableInstall.Normalize(candidate);
                form.DialogResult = DialogResult.OK;
            };
            return form.ShowDialog() == DialogResult.OK ? chosen : null;
        }
    }

    /// Runs work on a background thread while a small progress window is shown.
    public static void RunWithProgress(string text, Action work)
    {
        Exception failure = null;
        using (var form = new Form()) {
            form.Text = Caption;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.StartPosition = FormStartPosition.CenterScreen;
            form.ControlBox = false; form.ShowInTaskbar = true;
            form.AutoScaleMode = AutoScaleMode.Dpi;
            form.ClientSize = new Size(360, 90);
            form.Controls.Add(new Label { Text = text, AutoSize = true, Location = new Point(16, 16) });
            form.Controls.Add(new ProgressBar { Style = ProgressBarStyle.Marquee, Location = new Point(16, 48), Size = new Size(328, 18) });
            form.Shown += delegate {
                var worker = new Thread(() => {
                    try { work(); } catch (Exception error) { failure = error; }
                    form.BeginInvoke(new Action(form.Close));
                }) { IsBackground = true };
                worker.Start();
            };
            form.ShowDialog();
        }
        if (failure != null) throw failure;
    }
}
