using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace WhatsAppLite
{
    internal static class NativeMethods
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetDllDirectory(string lpPathName);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    }

    internal static class Program
    {
        private const string MutexName = "Local\\WhatsAppLite_SingleInstance_Mutex_v1";
        private const string ShowEventName = "Local\\WhatsAppLite_ShowWindow_Event_v1";
        private const string QuitEventName = "Local\\WhatsAppLite_Quit_Event_v1";

        [STAThread]
        private static void Main(string[] cmdArgs)
        {
            if (cmdArgs != null && cmdArgs.Length > 0 && string.Equals(cmdArgs[0], "--quit", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    using (EventWaitHandle qev = EventWaitHandle.OpenExisting(QuitEventName))
                    {
                        qev.Set();
                    }
                }
                catch { }
                return;
            }

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string libDir = Path.Combine(baseDir, "desktop", "lib");
            if (Directory.Exists(libDir))
            {
                NativeMethods.SetDllDirectory(libDir);
            }

            AppDomain.CurrentDomain.AssemblyResolve += delegate (object sender, ResolveEventArgs args)
            {
                string name = new AssemblyName(args.Name).Name + ".dll";
                string candidate = Path.Combine(libDir, name);
                if (File.Exists(candidate))
                {
                    return Assembly.LoadFrom(candidate);
                }
                return null;
            };

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    try
                    {
                        using (EventWaitHandle ev = EventWaitHandle.OpenExisting(ShowEventName))
                        {
                            ev.Set();
                        }
                    }
                    catch { }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm(baseDir, ShowEventName, QuitEventName));
            }
        }
    }

    public class MainForm : Form
    {
        private const string AppUrl = "http://127.0.0.1:62579";
        private const string HealthUrl = "http://127.0.0.1:62579/api/health";
        private const string RunRegKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
        private const string RunValueName = "WhatsAppLite";

        private readonly string _baseDir;
        private readonly EventWaitHandle _showEvent;
        private readonly EventWaitHandle _quitEvent;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        private WebView2 _webView;
        private NotifyIcon _trayIcon;
        private ToolStripMenuItem _startupMenuItem;
        private Label _loadingLabel;
        private Process _nodeProcess;
        private bool _allowExit = false;
        private bool _isClosing = false;

        private string _lastNotifAccountId = null;
        private string _lastNotifJid = null;
        private readonly NotifPopup _popup = new NotifPopup();

        public MainForm(string baseDir, string showEventName, string quitEventName)
        {
            _baseDir = baseDir;
            _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, showEventName);
            _quitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, quitEventName);

            this.Text = "WhatsApp Lite";
            this.Width = 1120;
            this.Height = 740;
            this.MinimumSize = new Size(760, 520);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.WindowState = FormWindowState.Maximized;
            this.BackColor = Color.FromArgb(22, 23, 23);

            Icon appIcon = LoadAppIcon();
            if (appIcon != null)
            {
                this.Icon = appIcon;
            }

            _loadingLabel = new Label();
            _loadingLabel.Text = "Memulai WhatsApp Lite...";
            _loadingLabel.ForeColor = Color.FromArgb(233, 237, 239);
            _loadingLabel.Font = new Font("Segoe UI", 12f, FontStyle.Regular);
            _loadingLabel.AutoSize = false;
            _loadingLabel.TextAlign = ContentAlignment.MiddleCenter;
            _loadingLabel.Dock = DockStyle.Fill;
            this.Controls.Add(_loadingLabel);

            SetupTray(appIcon);
            StartShowEventListener();

            AppDomain.CurrentDomain.ProcessExit += delegate
            {
                try
                {
                    if (_trayIcon != null)
                    {
                        _trayIcon.Visible = false;
                        _trayIcon.Dispose();
                    }
                }
                catch { }
            };

            this.Shown += OnFormShown;
            this.FormClosing += OnFormClosing;
        }

        private Icon LoadAppIcon()
        {
            try
            {
                string icoPath = Path.Combine(_baseDir, "desktop", "app.ico");
                if (File.Exists(icoPath))
                {
                    return new Icon(icoPath);
                }
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                return SystemIcons.Application;
            }
        }

        private void SetupTray(Icon appIcon)
        {
            ContextMenuStrip menu = new ContextMenuStrip();

            ToolStripMenuItem openItem = new ToolStripMenuItem("Buka WhatsApp Lite");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { ShowAndFocus(); };
            menu.Items.Add(openItem);

            _startupMenuItem = new ToolStripMenuItem("Jalankan saat Startup Windows");
            _startupMenuItem.CheckOnClick = true;
            _startupMenuItem.Checked = IsStartupEnabled();
            _startupMenuItem.Click += delegate { SetStartupEnabled(_startupMenuItem.Checked); };
            menu.Items.Add(_startupMenuItem);

            ToolStripMenuItem restartItem = new ToolStripMenuItem("Restart Engine");
            restartItem.Click += delegate { RestartBackendAsync(); };
            menu.Items.Add(restartItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Keluar (Exit)");
            exitItem.Click += delegate { ExitApp(); };
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon();
            _trayIcon.Icon = appIcon ?? SystemIcons.Application;
            _trayIcon.Text = "WhatsApp Lite";
            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.Visible = true;

            _trayIcon.MouseClick += delegate (object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    ShowAndFocus();
                }
            };

            _popup.Opened += delegate
            {
                ShowAndFocus();
                _lastNotifAccountId = _popup.AccountId;
                _lastNotifJid = _popup.Jid;
                if (!string.IsNullOrEmpty(_lastNotifAccountId) && _webView != null && _webView.CoreWebView2 != null)
                {
                    Dictionary<string, object> payload = new Dictionary<string, object>();
                    payload["type"] = "focus_chat";
                    payload["accountId"] = _lastNotifAccountId;
                    payload["jid"] = _lastNotifJid ?? "";
                    try
                    {
                        _webView.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
                    }
                    catch { }
                }
            };
        }

        private void StartShowEventListener()
        {
            WaitHandle[] handles = new WaitHandle[] { _showEvent, _quitEvent };
            Thread t = new Thread(delegate ()
            {
                while (!_isClosing)
                {
                    int idx = WaitHandle.WaitAny(handles, 500);
                    if (_isClosing) break;
                    if (idx == 0)
                    {
                        try
                        {
                            this.BeginInvoke((Action)delegate { ShowAndFocus(); });
                        }
                        catch { }
                    }
                    else if (idx == 1)
                    {
                        try
                        {
                            this.BeginInvoke((Action)delegate { ExitApp(); });
                        }
                        catch { }
                        break;
                    }
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private async void OnFormShown(object sender, EventArgs e)
        {
            await EnsureBackendRunningAsync();
            await InitializeWebViewAsync();
        }

        private async Task EnsureBackendRunningAsync()
        {
            if (IsBackendHealthy()) return;

            StartNodeBackend();

            for (int i = 0; i < 150; i++)
            {
                if (IsBackendHealthy()) return;
                await Task.Delay(100);
            }
        }

        private void StartNodeBackend()
        {
            try
            {
                StopNodeBackend();
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "node";
                psi.Arguments = "src/index.js";
                psi.WorkingDirectory = _baseDir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;

                _nodeProcess = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Gagal menjalankan Node.js backend:\n" + ex.Message + "\n\nPastikan Node.js sudah terinstal.",
                    "WhatsApp Lite",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private void StopNodeBackend()
        {
            try
            {
                if (_nodeProcess != null && !_nodeProcess.HasExited)
                {
                    _nodeProcess.Kill();
                    _nodeProcess.WaitForExit(2000);
                }
            }
            catch { }
            finally
            {
                _nodeProcess = null;
            }
        }

        private bool IsBackendHealthy()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(HealthUrl);
                req.Timeout = 500;
                req.Method = "GET";
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private async void RestartBackendAsync()
        {
            StopNodeBackend();
            await Task.Delay(400);
            await EnsureBackendRunningAsync();
            if (_webView != null && _webView.CoreWebView2 != null)
            {
                _webView.CoreWebView2.Reload();
            }
        }

        private async Task InitializeWebViewAsync()
        {
            try
            {
                string userDataDir = Path.Combine(_baseDir, "desktop", "webview2-cache");
                Directory.CreateDirectory(userDataDir);

                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userDataDir, null);

                _webView = new WebView2();
                _webView.Dock = DockStyle.Fill;
                _webView.DefaultBackgroundColor = Color.FromArgb(11, 20, 26);

                await _webView.EnsureCoreWebView2Async(env);

                _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
                _webView.CoreWebView2.Settings.AreDevToolsEnabled = false;
                _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _webView.CoreWebView2.WebMessageReceived += OnWebMessageReceived;

                _webView.CoreWebView2.PermissionRequested += delegate (object s, CoreWebView2PermissionRequestedEventArgs args)
                {
                    if (args.PermissionKind == CoreWebView2PermissionKind.Microphone ||
                        args.PermissionKind == CoreWebView2PermissionKind.Notifications ||
                        args.PermissionKind == CoreWebView2PermissionKind.ClipboardRead)
                    {
                        args.State = CoreWebView2PermissionState.Allow;
                    }
                };

                // Tautan http/https dibuka di browser default Windows.
                _webView.CoreWebView2.NewWindowRequested += delegate (object s, CoreWebView2NewWindowRequestedEventArgs args)
                {
                    Uri target;
                    if (Uri.TryCreate(args.Uri, UriKind.Absolute, out target) &&
                        (target.Scheme == Uri.UriSchemeHttp || target.Scheme == Uri.UriSchemeHttps))
                    {
                        args.Handled = true;
                        try { Process.Start(target.AbsoluteUri); }
                        catch (Exception ex) { MessageBox.Show("Gagal membuka tautan: " + ex.Message); }
                    }
                };

                this.Controls.Add(_webView);
                _webView.BringToFront();
                _loadingLabel.Visible = false;

                _webView.Source = new Uri(AppUrl);
            }
            catch (Exception ex)
            {
                _loadingLabel.Text = "Gagal memuat WebView2:\n" + ex.Message;
            }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                Dictionary<string, object> data = _json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
                if (data == null || !data.ContainsKey("type")) return;
                string type = Convert.ToString(data["type"]);

                if (type == "notify")
                {
                    string title = data.ContainsKey("title") ? Convert.ToString(data["title"]) : "WhatsApp Lite";
                    string body = data.ContainsKey("body") ? Convert.ToString(data["body"]) : "Pesan baru";
                    string account = data.ContainsKey("account") ? Convert.ToString(data["account"]) : "";
                    string id = data.ContainsKey("id") ? Convert.ToString(data["id"]) : "";
                    bool hasThumb = data.ContainsKey("hasThumb") && Convert.ToBoolean(data["hasThumb"]);
                    string accountId = data.ContainsKey("accountId") ? Convert.ToString(data["accountId"]) : null;
                    string jid = data.ContainsKey("jid") ? Convert.ToString(data["jid"]) : null;
                    string mediaType = data.ContainsKey("mediaType")
                        ? Convert.ToString(data["mediaType"]) : "";

                    bool isForeground = this.Visible && this.WindowState != FormWindowState.Minimized &&
                        Form.ActiveForm == this;
                    if (!isForeground)
                    {
                        if (body.Length > 200) body = body.Substring(0, 197) + "...";
                        _popup.Notify(id, title, body, account, hasThumb, accountId, jid, mediaType);
                    }
                }
                else if (type == "notify_media")
                {
                    _popup.SetMedia(
                        data.ContainsKey("id") ? Convert.ToString(data["id"]) : "",
                        data.ContainsKey("avatar") ? Convert.ToString(data["avatar"]) : null,
                        data.ContainsKey("thumb") ? Convert.ToString(data["thumb"]) : null,
                        data.ContainsKey("contain") && Convert.ToBoolean(data["contain"]));
                }
                else if (type == "unread")
                {
                    int total = 0;
                    if (data.ContainsKey("total")) int.TryParse(Convert.ToString(data["total"]), out total);
                    this.Text = total > 0 ? "(" + total + ") WhatsApp Lite" : "WhatsApp Lite";
                    string tip = total > 0 ? "WhatsApp Lite (" + total + " belum dibaca)" : "WhatsApp Lite";
                    _trayIcon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
                }
            }
            catch { }
        }

        private void ShowAndFocus()
        {
            if (!this.Visible)
            {
                this.Show();
            }
            if (this.WindowState == FormWindowState.Minimized)
            {
                this.WindowState = FormWindowState.Maximized;
                NativeMethods.ShowWindow(this.Handle, 3); // SW_MAXIMIZE
            }
            this.Activate();
            NativeMethods.SetForegroundWindow(this.Handle);
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!_allowExit && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                this.Hide();
                return;
            }
            _isClosing = true;
            _showEvent.Set();
            _quitEvent.Set();
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
                _trayIcon = null;
            }
            StopNodeBackend();
        }

        private void ExitApp()
        {
            _allowExit = true;
            this.Close();
            Application.Exit();
        }

        private bool IsStartupEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegKey, false))
                {
                    return key != null && key.GetValue(RunValueName) != null;
                }
            }
            catch
            {
                return false;
            }
        }

        private void SetStartupEnabled(bool enable)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
                {
                    if (key == null) return;
                    if (enable)
                    {
                        key.SetValue(RunValueName, "\"" + Application.ExecutablePath + "\"");
                    }
                    else
                    {
                        key.DeleteValue(RunValueName, false);
                    }
                }
            }
            catch { }
        }
    }
}
