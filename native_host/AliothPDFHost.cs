using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    internal const string Origin = "http://alioth.localhost";
    internal static Uri Backend;
    internal static string Assets, Profile, Session;
    internal static string LogonSession;
    internal static bool SoftwareRendering;
    internal static CoreWebView2Environment Environment;
    internal static HostContext Context;
    private static readonly object LogLock = new object();
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
    internal static readonly HttpClient Client = new HttpClient(new HttpClientHandler {
        UseProxy = false, AllowAutoRedirect = false, AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
    }) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };

    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length < 4) return 64;
            Uri requested = new Uri(args[0]);
            if (requested.Scheme != "http" || !requested.IsLoopback) return 64;
            Backend = new Uri(requested.GetLeftPart(UriPartial.Authority));
            Profile = Path.GetFullPath(args[1]);
            Assets = Path.GetFullPath(args[2]);
            Session = args[3];
            LogonSession = GetLogonSession();
            SoftwareRendering = System.Environment.GetEnvironmentVariable("ALIOTH_WEBVIEW_SOFTWARE") == "1";
            ServicePointManager.DefaultConnectionLimit = 32;
            CoreWebView2Environment.GetAvailableBrowserVersionString();
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Context = new HostContext();
            Context.Open(requested.PathAndQuery, true);
            Application.Run(Context);
            ReleaseProfileModeLease();
            return 0;
        }
        catch (WebView2RuntimeNotFoundException error) { LogError("runtime-missing", error); return 78; }
        catch (Exception error) { LogError("host-failed", error); return 70; }
    }

    internal static bool IsApp(Uri uri)
    {
        return uri.GetLeftPart(UriPartial.Authority) == Origin ||
            uri.GetLeftPart(UriPartial.Authority) == Backend.GetLeftPart(UriPartial.Authority);
    }

    [StructLayout(LayoutKind.Sequential)] private struct Luid { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)] private struct TokenStatistics {
        public Luid TokenId, AuthenticationId;
        public long ExpirationTime;
        public int TokenType, ImpersonationLevel;
        public uint DynamicCharged, DynamicAvailable, GroupCount, PrivilegeCount;
        public Luid ModifiedId;
    }
    [StructLayout(LayoutKind.Sequential)] private struct LsaString {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }
    [StructLayout(LayoutKind.Sequential)] private struct LogonData {
        public uint Size;
        public Luid LogonId;
        public LsaString UserName, LogonDomain, AuthenticationPackage;
        public uint LogonType, SessionId;
        public IntPtr Sid;
        public long LogonTime;
    }
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int type, out TokenStatistics data, int size, out int needed);
    [DllImport("secur32.dll")] private static extern uint LsaGetLogonSessionData(ref Luid id, out IntPtr data);
    [DllImport("secur32.dll")] private static extern uint LsaFreeReturnBuffer(IntPtr buffer);

    private static string GetLogonSession()
    {
        IntPtr data = IntPtr.Zero;
        try
        {
            using (var identity = WindowsIdentity.GetCurrent())
            {
                TokenStatistics statistics;
                int needed;
                if (!GetTokenInformation(identity.Token, 10, out statistics, Marshal.SizeOf(typeof(TokenStatistics)), out needed)) return null;
                var id = statistics.AuthenticationId;
                if (LsaGetLogonSessionData(ref id, out data) != 0 || data == IntPtr.Zero) return null;
                var logon = (LogonData)Marshal.PtrToStructure(data, typeof(LogonData));
                return id.High.ToString("X8") + id.Low.ToString("X8") + "-" + logon.LogonTime.ToString("X16");
            }
        }
        catch (Exception error) { LogError("logon-session-unavailable", error); return null; }
        finally { if (data != IntPtr.Zero) LsaFreeReturnBuffer(data); }
    }

    internal static void OpenExternal(string uri)
    {
        Uri address;
        if (Uri.TryCreate(uri, UriKind.Absolute, out address) &&
            (address.Scheme == "https" || address.Scheme == "http" || address.Scheme == "mailto"))
            Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
    }

    internal static async Task Ready()
    {
        for (int attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                using (var timeout = new System.Threading.CancellationTokenSource(3000))
                using (var request = new HttpRequestMessage(HttpMethod.Post, new Uri(Backend, "/api/native-host/ready")))
                {
                    request.Headers.TryAddWithoutValidation("Origin", Backend.GetLeftPart(UriPartial.Authority));
                    request.Content = new StringContent(Json.Serialize(new { token = Session, softwareRendering = SoftwareRendering }), Encoding.UTF8, "application/json");
                    using (var response = await Client.SendAsync(request, timeout.Token))
                    {
                        if (response.IsSuccessStatusCode)
                        {
                            var result = Json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
                            if (result.ContainsKey("ok") && result["ok"] is bool && (bool)result["ok"]) return;
                        }
                        Log("ready-rejected", "attempt=" + attempt + ";status=" + (int)response.StatusCode);
                    }
                }
            }
            catch (Exception error) { LogError("ready-failed", error); }
            if (attempt < 3) await Task.Delay(250);
        }
    }

    internal static string BuildBrowserArguments(bool softwareRendering, bool disableAcceleratedCanvas = true)
    {
        var parts = new List<string>();
        if (disableAcceleratedCanvas) parts.Add("--disable-accelerated-2d-canvas");
        if (softwareRendering) parts.Add("--disable-gpu");
#if QA
        parts.Add("--disable-renderer-backgrounding --disable-background-timer-throttling --disable-backgrounding-occluded-windows");
#endif
        return String.Join(" ", parts);
    }

    private static EventHandler<CoreWebView2BrowserProcessExitedEventArgs> environmentExitedHandler;
    private static FileStream profileModeLease;

    private static string ProfileModeLeasePath(bool softwareRendering)
    {
        return Path.Combine(Profile, softwareRendering ? "software-mode.lease" : "gpu-mode.lease");
    }

    internal static void ReleaseProfileModeLease()
    {
        var current = profileModeLease;
        profileModeLease = null;
        if (current != null)
        {
            try { current.Dispose(); } catch { }
        }
    }

    internal static bool IsProfileModeActive(bool softwareRendering)
    {
        if (String.IsNullOrEmpty(Profile)) return false;
        string path = ProfileModeLeasePath(softwareRendering);
        if (!File.Exists(path)) return false;
        try
        {
            using (new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.None))
                return false;
        }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    internal static void HoldProfileModeLease(bool softwareRendering)
    {
        if (String.IsNullOrEmpty(Profile)) return;
        ReleaseProfileModeLease();
        try
        {
            Directory.CreateDirectory(Profile);
            profileModeLease = new FileStream(
                ProfileModeLeasePath(softwareRendering),
                FileMode.OpenOrCreate, FileAccess.Read, FileShare.Read);
        }
        catch { }
    }

    internal static void SyncProfileRenderingMode()
    {
        if (IsProfileModeActive(!SoftwareRendering) && !IsProfileModeActive(SoftwareRendering))
        {
            Log("environment-options-conflict", "software=" + SoftwareRendering + ";source=profile-lease");
            SoftwareRendering = !SoftwareRendering;
            Log("environment-options-adapted", "software=" + SoftwareRendering + ";source=profile-lease");
        }
        HoldProfileModeLease(SoftwareRendering);
    }

    internal static void DetachEnvironment(ref CoreWebView2Environment target)
    {
        var previous = target;
        target = null;
        if (previous != null && environmentExitedHandler != null)
        {
            try { previous.BrowserProcessExited -= environmentExitedHandler; } catch { }
        }
    }

    internal static async Task<CoreWebView2Environment> CreateEnvironment(string arguments = null)
    {
        if (arguments == null)
        {
            SyncProfileRenderingMode();
            arguments = BuildBrowserArguments(SoftwareRendering);
        }
        var options = arguments.Length == 0 ? null : new CoreWebView2EnvironmentOptions(arguments.Trim());
        var created = await CoreWebView2Environment.CreateAsync(null, Profile, options);
        if (environmentExitedHandler == null)
        {
            environmentExitedHandler = delegate(object sender, CoreWebView2BrowserProcessExitedEventArgs e) {
                Log("browser-exited", e.BrowserProcessExitKind.ToString());
                if (e.BrowserProcessExitKind == CoreWebView2BrowserProcessExitKind.Failed && Context != null)
                    Context.BrowserFailed(sender as CoreWebView2Environment);
            };
        }
        created.BrowserProcessExited += environmentExitedHandler;
        return created;
    }

    internal static void LogError(string name, Exception error)
    {
        Log(name, error.GetType().Name + ";code=" + error.HResult.ToString("X8"));
    }

    internal static void Log(string name, string detail)
    {
        try
        {
            if (String.IsNullOrEmpty(Profile)) return;
            lock (LogLock)
            {
                Directory.CreateDirectory(Profile);
                string path = Path.Combine(Profile, "native-host.log");
                if (File.Exists(path) && new FileInfo(path).Length > 1024 * 1024)
                {
                    string previous = path + ".1";
                    if (File.Exists(previous)) File.Delete(previous);
                    File.Move(path, previous);
                }
                File.AppendAllText(path, Json.Serialize(new { timestamp = DateTime.UtcNow.ToString("o"), name, detail }) + System.Environment.NewLine);
            }
        }
        catch { }
    }
}

internal sealed class HostContext : ApplicationContext
{
    private readonly List<HostWindow> windows = new List<HostWindow>();
    private CoreWebView2Environment failedEnvironment;
    internal bool HasSingleWindow { get { return windows.Count == 1; } }
    internal HostWindow Open(string target, bool primary)
    {
        var window = new HostWindow(target, primary);
        windows.Add(window);
        window.FormClosed += delegate { windows.Remove(window); if (windows.Count == 0) ExitThread(); };
#if QA
        if (window.StartupVerification || window.LayoutVerification || window.PdfVerification) { window.ShowInTaskbar = false; window.Opacity = 0; }
#endif
        window.Show();
        return window;
    }

    internal void BrowserFailed(CoreWebView2Environment environment)
    {
        if (failedEnvironment == environment) return;
        failedEnvironment = environment;
        HostWindow selected = null;
        foreach (var window in windows.ToArray())
            if (window.MarkBrowserFailed(environment) && selected == null) selected = window;
        if (selected != null) selected.QueueRecovery("browser", true);
    }
}

internal sealed partial class HostWindow : Form
{
    private const int ErrorInvalidState = unchecked((int)0x8007139F);
    private WebView2 view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(29, 30, 37) };
    private readonly string target;
    private readonly bool primary;
    private bool allowClose, preparingClose, readyNotified;
    private string closeId;
    private readonly System.Windows.Forms.Timer closeTimer = new System.Windows.Forms.Timer { Interval = 15000 };
    private readonly System.Windows.Forms.Timer startupTimer = new System.Windows.Forms.Timer { Interval = 25000 };
    private TaskCompletionSource<bool> startupDeadline;
    private System.Threading.CancellationTokenSource startupRequests;
    private System.Threading.SemaphoreSlim startupSlots;
    private string startupStage;
    private bool startupComplete, startupRetried, startupAssetFailed, splashVisible;
    private bool preferBundledAssets = System.Environment.GetEnvironmentVariable("ALIOTH_BUNDLED_UI") == "1";
    private CoreWebView2Environment environment;
    private Panel recoveryBar;
    private Button recoveryRetry;
    private string recoveryCategory, recoveryTarget, lastPromptCategory;
    private bool recoveryQueued, recoveryDialogOpen, retrying, recreateNeeded, rendererUnavailable;
    private int rendererProbeVersion;
    private bool rendererProbePending;
    private readonly TaskCompletionSource<bool> initialized = new TaskCompletionSource<bool>();
    internal Task<bool> Initialized { get { return initialized.Task; } }

    [DllImport("user32.dll")] private static extern bool ReleaseCapture();
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct MinMaxInfo { public Point Reserved, MaxSize, MaxPosition, MinTrackSize, MaxTrackSize; }

    internal HostWindow(string path, bool initial)
    {
        target = path;
        primary = initial;
        Text = "ALIOTH PDF EDITOR";
        BackColor = Color.FromArgb(29, 30, 37);
        FormBorderStyle = FormBorderStyle.None;
        MinimumSize = new Size(480, 320);
        Size = new Size(1200, 800);
        StartPosition = FormStartPosition.CenterScreen;
        if (initial) WindowState = FormWindowState.Maximized;
        string icon = Path.Combine(Program.Assets, "ICONO 1.ico");
        if (File.Exists(icon)) Icon = new Icon(icon);
        Controls.Add(view);
#if QA
        // Automated verification also runs when started with SW_HIDE.
        Load += async delegate {
#else
        Shown += async delegate {
#endif
            if (primary) BeginStartup();
            bool success = await Initialize();
            initialized.TrySetResult(success);
            if (!success)
            {
                QueueRecovery("initialize", true);
                await NotifyLauncher();
            }
        };
        FormClosing += PrepareClose;
        closeTimer.Tick += CloseTimedOut;
        startupTimer.Tick += StartupTimedOut;
        FormClosed += delegate { CancelStartupRequests(); closeTimer.Dispose(); startupTimer.Dispose(); view.Dispose(); };
    }

    protected override CreateParams CreateParams
    {
        get { var p = base.CreateParams; p.Style |= 0x000F0000; return p; }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int disabled = 1; // DWMWA_NCRENDERING_POLICY: DWMNCRP_DISABLED.
        DwmSetWindowAttribute(Handle, 2, ref disabled, sizeof(int));
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        NotifyWindowFocus(true);
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        NotifyWindowFocus(false);
    }

    private void NotifyWindowFocus(bool active)
    {
        if (view == null || view.IsDisposed || view.CoreWebView2 == null) return;
        try { view.CoreWebView2.PostWebMessageAsJson(Program.Json.Serialize(new { channel = "alioth-window-focus", active })); }
        catch (InvalidOperationException) { }
        catch (COMException) { }
    }

    // Leave a native client border outside WebView2: the child HWND otherwise
    // consumes edge hit tests and mouse events before the form can resize.
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        var border = new Padding(WindowState == FormWindowState.Normal ? 6 : 0);
        if (Padding != border) Padding = border;
    }

    internal static int ResizeHitTest(int x, int y, int width, int height, int border)
    {
        if (x < 0 || y < 0 || x >= width || y >= height) return 0;
        bool left = x < border, right = x >= width - border;
        bool top = y < border, bottom = y >= height - border;
        return top ? (left ? 13 : right ? 14 : 12) :
               bottom ? (left ? 16 : right ? 17 : 15) : left ? 10 : right ? 11 : 0;
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == 0x85) { message.Result = IntPtr.Zero; return; }
        if (message.Msg == 0x86) { message.Result = new IntPtr(1); return; }
        if (message.Msg == 0x84 && WindowState == FormWindowState.Normal)
        {
            long position = message.LParam.ToInt64();
            var point = PointToClient(new System.Drawing.Point((short)(position & 0xffff), (short)((position >> 16) & 0xffff)));
            int hit = ResizeHitTest(point.X, point.Y, ClientSize.Width, ClientSize.Height, 6);
            if (hit != 0) { message.Result = new IntPtr(hit); return; }
        }
        if (message.Msg == 0x83 && message.WParam != IntPtr.Zero) { message.Result = IntPtr.Zero; return; }
        base.WndProc(ref message);
        if (message.Msg == 0x24)
        {
            var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
            if (GetMonitorInfo(MonitorFromWindow(Handle, 2), ref info))
            {
                var limits = (MinMaxInfo)Marshal.PtrToStructure(message.LParam, typeof(MinMaxInfo));
                limits.MaxPosition.X = info.Work.Left - info.Monitor.Left;
                limits.MaxPosition.Y = info.Work.Top - info.Monitor.Top;
                limits.MaxSize.X = info.Work.Right - info.Work.Left;
                limits.MaxSize.Y = info.Work.Bottom - info.Work.Top;
                Marshal.StructureToPtr(limits, message.LParam, false);
            }
        }
    }

    private void CancelStartupRequests()
    {
        if (startupRequests == null) return;
        startupRequests.Cancel();
        startupRequests.Dispose();
        startupRequests = null;
    }

    private void BeginStartup()
    {
        CancelStartupRequests();
        startupRequests = new System.Threading.CancellationTokenSource();
        startupSlots = new System.Threading.SemaphoreSlim(retrying ? 2 : 6);
        startupAssetFailed = false;
        recoveryCategory = null;
        startupDeadline = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        startupStage = "environment";
        startupTimer.Stop();
        startupTimer.Start();
        Program.Log("startup-begin", startupStage);
        view.Enabled = false;
        splashVisible = false;
        if (recoveryBar != null) recoveryBar.Visible = false;
    }

    private async void StartupTimedOut(object sender, EventArgs e)
    {
        startupTimer.Stop();
        if (allowClose || IsDisposed || startupStage == null) return;
        Program.Log("startup-timeout", startupStage);
        startupDeadline.TrySetResult(false);
        ShowRecoveryBar("startup-timeout", true);
        if (!startupRetried && !readyNotified && !retrying && !preparingClose && !recoveryDialogOpen)
        {
            startupRetried = true;
            Program.Log("startup-retry", startupStage);
            await RetryRecovery(trySoftware: !startupAssetFailed);
        }
        else if (!splashVisible) QueueRecovery("startup-timeout", true);
    }

    private async Task NotifyLauncher()
    {
        if (!primary || readyNotified) return;
        readyNotified = true;
        await Program.Ready();
    }

    private WebView2 ReplaceView(WebView2 previous, bool enabled)
    {
        var next = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(29, 30, 37), Enabled = enabled };
        view = next;
        Controls.Add(next);
        if (recoveryBar != null) recoveryBar.BringToFront();
        previous.Dispose();
        return next;
    }

    private void ReleaseCachedEnvironment()
    {
        Program.DetachEnvironment(ref environment);
        Program.DetachEnvironment(ref Program.Environment);
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
    }

    private async Task<WebView2> EnsureCompatibleController(Func<bool> pending, Func<WebView2> replaceInitializingView)
    {
        bool desiredSoftware = Program.SoftwareRendering;
        var candidates = new[] {
            new { Software = desiredSoftware, CanvasFlag = true, DelayMs = 250 },
            new { Software = !desiredSoftware, CanvasFlag = true, DelayMs = 0 },
            new { Software = false, CanvasFlag = false, DelayMs = 0 },
            new { Software = true, CanvasFlag = false, DelayMs = 0 }
        };
        Exception lastConflict = null;
        for (int i = 0; i < candidates.Length; i++)
        {
            var candidate = candidates[i];
            if (candidate.DelayMs > 0) await Task.Delay(candidate.DelayMs);
            if (!pending()) return null;
            var candidateView = replaceInitializingView();
            ReleaseCachedEnvironment();
            CoreWebView2Environment candidateEnv = null;
            string stage = "create-env";
            try
            {
                candidateEnv = await Program.CreateEnvironment(
                    Program.BuildBrowserArguments(candidate.Software, candidate.CanvasFlag));
                if (!pending()) { Program.DetachEnvironment(ref candidateEnv); return null; }
                stage = "ensure-controller";
                await candidateView.EnsureCoreWebView2Async(candidateEnv);
                Program.HoldProfileModeLease(candidate.Software);
                Program.SoftwareRendering = candidate.Software;
                environment = Program.Environment = candidateEnv;
                Program.Log("environment-options-adapted",
                    "software=" + candidate.Software + ";canvasFlag=" + candidate.CanvasFlag);
                return candidateView;
            }
            catch (COMException error) when (error.HResult == ErrorInvalidState)
            {
                Program.DetachEnvironment(ref candidateEnv);
                Program.Log("environment-candidate-rejected",
                    "index=" + i + ";stage=" + stage + ";software=" + candidate.Software + ";canvasFlag=" + candidate.CanvasFlag);
                lastConflict = error;
            }
        }
        throw lastConflict;
    }

    private async Task<bool> Initialize(bool recreateEnvironment = false, bool recovery = false)
    {
        var initializingView = view;
        var deadline = startupDeadline;
        Func<bool> pending = () => !IsDisposed && view == initializingView &&
            (deadline == null || !deadline.Task.IsCompleted);
        Func<WebView2> replaceInitializingView = () => {
            initializingView = ReplaceView(initializingView, initializingView.Enabled);
            return initializingView;
        };
        try
        {
            CoreWebView2Environment nextEnvironment = null;
            try
            {
                nextEnvironment = Program.Environment;
                if (recreateEnvironment || Program.Environment == null)
                    nextEnvironment = await Program.CreateEnvironment();
                if (!pending()) return true;
                environment = Program.Environment = nextEnvironment;
                if (startupStage != null) startupStage = "controller";
                await initializingView.EnsureCoreWebView2Async(environment);
            }
            catch (COMException conflict) when (conflict.HResult == ErrorInvalidState)
            {
                // Another WebView2 controller is active (or finishing shutdown) on the shared
                // profile with different browser arguments. Adapt on a fresh WebView2 control
                // instead of trapping the window in a repeated initialize-failed prompt loop.
                Program.DetachEnvironment(ref nextEnvironment);
                Program.Log("environment-options-conflict", "software=" + Program.SoftwareRendering);
                initializingView = await EnsureCompatibleController(pending, replaceInitializingView);
                if (initializingView == null) return true;
            }
            if (!pending()) return true;
            var core = initializingView.CoreWebView2;
            if (startupStage != null) startupStage = "native-bridge";
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                "if(location.origin==='" + Program.Origin + "') window.__aliothLogonSession=" + Program.Json.Serialize(Program.LogonSession) + ";" + NativeScript);
            if (!pending()) return true;
#if QA
            if (LayoutVerification)
            {
                RequireIsolatedLayoutProfile();
                await core.AddScriptToExecuteOnDocumentCreatedAsync("if(location.origin==='" + Program.Origin + "') localStorage.setItem('alioth_native_storage_ready','1');");
                if (System.Environment.GetCommandLineArgs()[6].StartsWith("stability-chrome")) {
                    await core.Profile.SetPermissionStateAsync(CoreWebView2PermissionKind.LocalFonts, Program.Origin, CoreWebView2PermissionState.Allow);
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(ChromeTimelineScript);
                }
            }
#endif
            if (!pending()) return true;
            if (primary || recovery)
            {
                AttachCoreEvents();
                if (recovery && (recoveryTarget != null || !primary))
                {
                    core.Navigate(recoveryTarget ?? (Program.Origin + (target.StartsWith("/") ? target : "/BASE.html")));
                    return true;
                }
#if QA
                if (LegacyVerification) core.Navigate(new Uri(Program.Backend, target).ToString());
                else
#endif
                core.Navigate(Program.Origin + "/browser-migration.html?mode=import&target=" + Uri.EscapeDataString(target));
            }
            return true;
        }
        catch (Exception error)
        {
            if (!pending()) return true;
            Program.LogError("initialize-failed", error);
            rendererUnavailable = true;
            return false;
        }
    }

    private void AttachCoreEvents()
    {
            var core = view.CoreWebView2;
            core.AddWebResourceRequestedFilter(Program.Origin + "/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += ProxyResource;
            core.WebMessageReceived += MessageReceived;
            core.DocumentTitleChanged += delegate { Text = core.DocumentTitle; };
            core.WindowCloseRequested += delegate { Close(); };
            core.NewWindowRequested += NewWindow;
            core.ProcessFailed += delegate(object sender, CoreWebView2ProcessFailedEventArgs e) {
                if (IsDisposed || allowClose || !Object.ReferenceEquals(view.CoreWebView2, core)) return;
                Program.Log("process-failed", e.ProcessFailedKind + ";reason=" + e.Reason + ";code=" + e.ExitCode);
                if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
                    Program.Context.BrowserFailed(environment);
                else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.GpuProcessExited)
                {
                    try { core.PostWebMessageAsJson("{\"channel\":\"alioth-gpu-recovery\"}"); }
                    catch (Exception error) { Program.LogError("gpu-recovery-message-failed", error); }
                }
                else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
                    CheckRendererResponse(core);
                else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited ||
                         e.ProcessFailedKind == CoreWebView2ProcessFailedKind.FrameRenderProcessExited)
                {
                    rendererProbeVersion++;
                    rendererProbePending = false;
                    rendererUnavailable = rendererUnavailable || e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited;
                    QueueRecovery("renderer", false);
                }
            };
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e) {
                Uri uri;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri)) { e.Cancel = true; return; }
                if (Program.IsApp(uri))
                {
                    if (primary && !startupComplete && uri.AbsolutePath == "/BASE.html" && startupStage == null)
                    {
                        // A visible migration can take longer than the editor bootstrap.
                        view.Enabled = false;
                        startupTimer.Start();
                        splashVisible = false;
                        if (recoveryBar != null) recoveryBar.Visible = false;
                    }
                    if (primary && !startupComplete)
                        startupStage = uri.AbsolutePath == "/BASE.html" ? "editor" : "navigation";
                    recoveryTarget = Program.Origin + uri.PathAndQuery;
#if QA
                    if (LegacyVerification) return;
#endif
                    if (!e.Uri.StartsWith(Program.Origin + "/", StringComparison.OrdinalIgnoreCase))
                    { e.Cancel = true; core.Navigate(Program.Origin + uri.PathAndQuery); }
                }
                else if (uri.Scheme != "blob" && uri.Scheme != "about" && uri.Scheme != "data")
                { e.Cancel = true; Program.OpenExternal(e.Uri); }
            };
            core.NavigationCompleted +=
#if QA
            async
#endif
            delegate(object sender, CoreWebView2NavigationCompletedEventArgs e) {
                if (IsDisposed || allowClose || !Object.ReferenceEquals(view.CoreWebView2, core)) return;
                if (!e.IsSuccess || e.HttpStatusCode >= 400)
                {
                    if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled && !allowClose && !IsDisposed)
                    {
                        Program.Log("navigation-failed", e.WebErrorStatus + ";status=" + e.HttpStatusCode);
                        QueueRecovery("navigation", false);
                    }
                    return;
                }
                rendererUnavailable = false;
                rendererProbeVersion++;
                rendererProbePending = false;
                recreateNeeded = false;
                lastPromptCategory = null;
                if ((!primary || startupComplete) && recoveryBar != null) recoveryBar.Visible = false;
#if QA
                if (e.IsSuccess) await VerifyInterface();
#endif
            };
    }

    private async void ProxyResource(object sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var source = view;
        using (var deferred = e.GetDeferral())
        {
            try
            {
                var uri = new Uri(e.Request.Uri);
                if (uri.AbsolutePath == "/api/tab-events")
                {
                    e.Response = Program.Environment.CreateWebResourceResponse(null, 307, "Temporary Redirect",
                        "Location: " + new Uri(Program.Backend, uri.PathAndQuery) + "\r\nCache-Control: no-store\r\n");
                    return;
                }
                using (var request = new HttpRequestMessage(new HttpMethod(e.Request.Method), new Uri(Program.Backend, uri.PathAndQuery)))
                {
                    if (e.Request.Content != null) request.Content = new StreamContent(e.Request.Content);
                    foreach (var header in e.Request.Headers)
                    {
                        if (String.Equals(header.Key, "Host", StringComparison.OrdinalIgnoreCase) ||
                            String.Equals(header.Key, "Origin", StringComparison.OrdinalIgnoreCase) ||
                            String.Equals(header.Key, "Referer", StringComparison.OrdinalIgnoreCase)) continue;
                        if (!request.Headers.TryAddWithoutValidation(header.Key, header.Value) && request.Content != null)
                            request.Content.Headers.TryAddWithoutValidation(header.Key, header.Value);
                    }
                    request.Headers.TryAddWithoutValidation("Origin", Program.Backend.GetLeftPart(UriPartial.Authority));
                    request.Headers.TryAddWithoutValidation("Referer", Program.Backend + "/BASE.html");
                    bool startupAsset = primary && !startupComplete && request.Method == HttpMethod.Get &&
                        request.Content == null && IsStartupAsset(uri.AbsolutePath);
                    using (var response = await (startupAsset ? FetchStartupAsset(request) :
                        Program.Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead)))
                    {
                        if (source != view || source.IsDisposed) return;
                        var headers = new StringBuilder();
                        foreach (var header in response.Headers)
                            if (!String.Equals(header.Key, "Transfer-Encoding", StringComparison.OrdinalIgnoreCase))
                                headers.Append(header.Key + ": " + String.Join(", ", header.Value) + "\r\n");
                        foreach (var header in response.Content.Headers)
                            headers.Append(header.Key + ": " + String.Join(", ", header.Value) + "\r\n");
                        var content = await response.Content.ReadAsByteArrayAsync();
                        if (source != view || source.IsDisposed) return;
                        e.Response = Program.Environment.CreateWebResourceResponse(new MemoryStream(content),
                            (int)response.StatusCode, response.ReasonPhrase, headers.ToString());
                    }
                }
            }
            catch (Exception error)
            {
                if (source != view || source.IsDisposed) return;
                Program.LogError("resource-failed", error);
                try
                {
                    e.Response = Program.Environment.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes("Local server unavailable")),
                        503, "Service Unavailable", "Content-Type: text/plain; charset=utf-8\r\n");
                }
                catch (Exception responseError) { Program.LogError("resource-response-failed", responseError); }
            }
        }
    }

    private static bool IsStartupAsset(string path)
    {
        return path == "/BASE.html" || path == "/browser-migration.html" ||
            path.StartsWith("/js/", StringComparison.Ordinal) || path.StartsWith("/css/", StringComparison.Ordinal) ||
            path.StartsWith("/libs/", StringComparison.Ordinal) || path.StartsWith("/fonts/", StringComparison.Ordinal) ||
            path.StartsWith("/ICONOS/", StringComparison.Ordinal);
    }

    private static void LogStartupAsset(string name, HttpRequestMessage request, int attempt,
        Stopwatch timer, int status = 0, Exception error = null)
    {
        string outcome = error == null ? "status=" + status :
            error.GetType().Name + ";code=" + error.HResult.ToString("X8");
        Program.Log(name, "path=" + request.RequestUri.AbsolutePath + ";attempt=" + attempt +
            ";elapsedMs=" + timer.ElapsedMilliseconds + ";" + outcome);
    }

    private static async Task<HttpResponseMessage> ReadBundledAsset(string path, System.Threading.CancellationToken token)
    {
        // The local server also prepares the PDF.js viewer and worker. Never bypass it on first load.
        if (String.Equals(path, "/js/preferences.js", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(path, "/libs/pdf.js", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(path, "/libs/pdf.worker.js", StringComparison.OrdinalIgnoreCase) ||
            (path != "/fonts/fontkit.umd.min.js" && !System.Text.RegularExpressions.Regex.IsMatch(path,
                @"\A/(?:js|libs|css)/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:js|css)\z"))) return null;
        try
        {
            var file = Path.Combine(Program.Assets, path.Substring(1));
            var bytes = await Task.Run(() => File.ReadAllBytes(file), token);
            token.ThrowIfCancellationRequested();
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) };
            response.Content.Headers.TryAddWithoutValidation("Content-Type",
                path.EndsWith(".css", StringComparison.Ordinal) ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8");
            response.Headers.TryAddWithoutValidation("Cache-Control", "no-store");
            return response;
        }
        catch (Exception error) when (error is IOException || error is UnauthorizedAccessException)
        {
            Program.LogError("startup-bundle-unavailable", error);
            return null;
        }
    }

    private async Task<HttpResponseMessage> FetchStartupAsset(HttpRequestMessage request)
    {
        var slots = startupSlots;
        var token = startupRequests.Token;
        await slots.WaitAsync(token);
        try
        {
            bool triedBundle = false;
            for (int attempt = 1; ; attempt++)
            {
                token.ThrowIfCancellationRequested();
                if (preferBundledAssets && !triedBundle)
                {
                    triedBundle = true;
                    var bundled = await ReadBundledAsset(request.RequestUri.AbsolutePath, token);
                    if (bundled != null) return bundled;
                    token.ThrowIfCancellationRequested();
                }
                var timer = Stopwatch.StartNew();
                using (var deadline = System.Threading.CancellationTokenSource.CreateLinkedTokenSource(token))
                using (var fetch = new HttpRequestMessage(HttpMethod.Get, request.RequestUri))
                {
                    foreach (var header in request.Headers) fetch.Headers.TryAddWithoutValidation(header.Key, header.Value);
                    deadline.CancelAfter(attempt == 1 ? 4000 : 8000);
                    HttpResponseMessage response;
                    try
                    {
                        response = await Program.Client.SendAsync(fetch, HttpCompletionOption.ResponseContentRead, deadline.Token);
                    }
                    catch (Exception error)
                    {
                        token.ThrowIfCancellationRequested();
                        bool retry = attempt == 1 && (error is HttpRequestException || error is OperationCanceledException);
                        LogStartupAsset(retry ? "startup-resource-retry" : "startup-resource-failed", request, attempt, timer, error: error);
                        if (retry) { preferBundledAssets = true; continue; }
                        startupAssetFailed = true;
                        throw;
                    }
                    if (token.IsCancellationRequested)
                    {
                        response.Dispose();
                        token.ThrowIfCancellationRequested();
                    }
                    int status = (int)response.StatusCode;
                    if (attempt == 1 && (status == 502 || status == 503 || status == 504))
                    {
                        response.Dispose();
                        preferBundledAssets = true;
                        LogStartupAsset("startup-resource-retry", request, attempt, timer, status);
                        continue;
                    }
                    if (status >= 500) startupAssetFailed = true;
                    if (status >= 400 || attempt > 1)
                        LogStartupAsset(status >= 400 ? "startup-resource-failed" : "startup-resource-recovered", request, attempt, timer, status);
                    return response;
                }
            }
        }
        finally { slots.Release(); }
    }

    private async void NewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        Uri uri;
        if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri)) { e.Handled = true; return; }
        if (!Program.IsApp(uri) && uri.Scheme != "blob" && uri.Scheme != "about")
        { e.Handled = true; Program.OpenExternal(e.Uri); return; }
        using (var deferred = e.GetDeferral())
        {
            HostWindow child = null;
            try
            {
                child = Program.Context.Open(uri.PathAndQuery, false);
                if (await child.Initialized && !child.IsDisposed && child.view.CoreWebView2 != null)
                {
                    e.NewWindow = child.view.CoreWebView2;
                    child.AttachCoreEvents();
                }
            }
            catch (Exception error)
            {
                Program.LogError("new-window-failed", error);
                if (child != null && !child.IsDisposed) child.QueueRecovery("initialize", true);
            }
            e.Handled = true;
        }
    }


    private async void MessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        Uri source;
        if (!Object.ReferenceEquals(sender, view.CoreWebView2) || !Uri.TryCreate(e.Source, UriKind.Absolute, out source) ||
            source.GetLeftPart(UriPartial.Authority) != Program.Origin) return;
        try
        {
            var data = Program.Json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
            object channel;
            if (data.TryGetValue("channel", out channel) && Object.Equals(channel, "alioth-startup"))
            {
                string state = Convert.ToString(data["state"]);
                if (e.Source == view.CoreWebView2.Source &&
                    (primary && !startupComplete || state == "splash-visible" || state == "splash-finished"))
                    await HandleStartupMessage(source.AbsolutePath, state);
                return;
            }
            if (data.ContainsKey("channel") && Convert.ToString(data["channel"]) == "alioth-file-paths")
            {
                // Only DOM File objects explicitly supplied by this local page can reveal a path.
                var paths = new List<string>();
                foreach (var item in e.AdditionalObjects)
                {
                    var file = item as CoreWebView2File;
                    paths.Add(file == null ? null : file.Path);
                }
                view.CoreWebView2.PostWebMessageAsJson(Program.Json.Serialize(new {
                    channel = "alioth-file-paths", id = Convert.ToString(data["id"]), paths
                }));
                return;
            }
            if (!data.ContainsKey("channel") || (string)data["channel"] != "alioth-window") return;
            string action = Convert.ToString(data["action"]);
            if (action == "init-frameless") await view.CoreWebView2.ExecuteScriptAsync(NativeScript);
            if (action == "close-ready")
            {
                if (!preparingClose || Convert.ToString(data["id"]) != closeId) return;
                closeTimer.Stop();
                preparingClose = false;
                closeId = null;
                if (data.ContainsKey("ok") && (bool)data["ok"]) { allowClose = true; Close(); }
                return;
            }
            if (action == "minimize") WindowState = FormWindowState.Minimized;
            else if (action == "toggle-maximize") WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
            else if (action == "close") Close();
            else if (action == "drag" || action == "resize")
            {
                if ((GetAsyncKeyState(1) & 0x8000) != 0)
                {
                    int hit = action == "drag" ? 2 : Convert.ToInt32(data["edge"]);
                    if (hit == 2 || hit >= 10 && hit <= 17)
                    {
                        Point location = new Point { X = Cursor.Position.X, Y = Cursor.Position.Y };
                        ReleaseCapture();
                        PostMessage(Handle, 0xA1, new IntPtr(hit), new IntPtr((location.Y << 16) | (location.X & 0xffff)));
                    }
                }
            }
            else if (action == "restore-placement" && data.ContainsKey("body"))
            {
                var placement = (Dictionary<string, object>)data["body"];
                var raw = (System.Collections.IList)placement["rect"];
                if (raw.Count == 4)
                {
                    int x = Convert.ToInt32(raw[0]), y = Convert.ToInt32(raw[1]);
                    int width = Convert.ToInt32(raw[2]) - x, height = Convert.ToInt32(raw[3]) - y;
                    var rect = new Rectangle(x, y, width, height);
                    bool visible = false;
                    foreach (var screen in Screen.AllScreens)
                    { var overlap = Rectangle.Intersect(screen.WorkingArea, rect); if (overlap.Width >= 100 && overlap.Height >= 60) visible = true; }
                    bool maximize = placement.ContainsKey("maximized") && placement["maximized"] is bool && (bool)placement["maximized"];
                    if (visible && width >= MinimumSize.Width && height >= MinimumSize.Height && width < 20000 && height < 20000)
                    {
                        if (!maximize || Screen.FromRectangle(rect).DeviceName != Screen.FromControl(this).DeviceName)
                            WindowState = FormWindowState.Normal;
                        Bounds = rect;
                    }
                    if (maximize && WindowState != FormWindowState.Maximized)
                        WindowState = FormWindowState.Maximized;
                }
            }
            var bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            view.CoreWebView2.PostWebMessageAsJson(Program.Json.Serialize(new {
                channel = "alioth-window", id = data["id"], ok = true,
                is_active = Form.ActiveForm == this,
                is_maximized = WindowState == FormWindowState.Maximized,
                placement = new { maximized = WindowState == FormWindowState.Maximized, rect = new[] { bounds.Left, bounds.Top, bounds.Right, bounds.Bottom } }
            }));
        }
        catch (Exception error) { Program.LogError("window-message-failed", error); }
    }

    private async Task HandleStartupMessage(string path, string state)
    {
        if (path == "/BASE.html" && state == "splash-visible")
        {
            splashVisible = true;
            ShowRecoveryActions(recoveryCategory != null);
            return;
        }
        if (path == "/BASE.html" && state == "splash-finished")
        {
            splashVisible = false;
            if (recoveryBar != null) recoveryBar.Visible = false;
            await view.CoreWebView2.ExecuteScriptAsync("window.__aliothDismissSplash?.();");
            return;
        }
        if (path == "/BASE.html" && state == "editor-failed")
        {
            startupTimer.Stop();
            Program.Log("startup-failed", "editor");
            if (splashVisible) ShowRecoveryBar("startup-timeout", true);
            else QueueRecovery("startup-timeout", true);
            return;
        }
        bool editorReady = path == "/BASE.html" && state == "editor-ready";
        if (!editorReady && !(path == "/browser-migration.html" && state == "migration-visible")) return;
        startupComplete = editorReady;
        splashVisible = false;
        startupStage = null;
        startupTimer.Stop();
        view.Enabled = true;
        if (recoveryCategory == "startup-timeout") recreateNeeded = false;
        recoveryCategory = null;
        if (recoveryBar != null) recoveryBar.Visible = false;
        Program.Log("startup-progress", state);
        await NotifyLauncher();
    }

    internal bool MarkBrowserFailed(CoreWebView2Environment failed)
    {
        if (environment != failed || allowClose || IsDisposed) return false;
        rendererUnavailable = true;
        rendererProbeVersion++;
        rendererProbePending = false;
        recreateNeeded = true;
        ShowRecoveryBar("browser", true);
        return true;
    }

    private async void CheckRendererResponse(CoreWebView2 core)
    {
        if (rendererProbePending || rendererUnavailable || allowClose || IsDisposed) return;
        rendererProbePending = true;
        int version = ++rendererProbeVersion;
        try
        {
            // PDF/font work can temporarily occupy the renderer. A response proves it
            // recovered without reloading the page or discarding in-memory edits.
            var response = core.ExecuteScriptAsync("'alioth-responsive'");
            if (await Task.WhenAny(response, Task.Delay(15000)) != response &&
                version == rendererProbeVersion && !IsDisposed && !allowClose &&
                Object.ReferenceEquals(view.CoreWebView2, core))
                ShowRecoveryBar("unresponsive", false);
            await response;
            if (version == rendererProbeVersion && !IsDisposed && !allowClose &&
                !rendererUnavailable && Object.ReferenceEquals(view.CoreWebView2, core))
            {
                if (recoveryCategory == "unresponsive" && recoveryBar != null) recoveryBar.Visible = false;
                if (lastPromptCategory == "unresponsive") lastPromptCategory = null;
                Program.Log("renderer-responsive", "recovered-without-reload");
            }
        }
        catch (Exception error) { Program.LogError("renderer-probe-failed", error); }
        finally { if (version == rendererProbeVersion) rendererProbePending = false; }
    }

    private void ShowRecoveryBar(string category, bool recreate)
    {
        if (allowClose || IsDisposed) return;
        recoveryCategory = category;
        recreateNeeded = recreateNeeded || recreate;
        ShowRecoveryActions(true);
    }

    private void ShowRecoveryActions(bool canRetry)
    {
        if (!splashVisible && !(canRetry && primary && !startupComplete))
        {
            if (recoveryBar != null) recoveryBar.Visible = false;
            return;
        }
        if (recoveryBar == null)
        {
            recoveryBar = new Panel {
                Height = 36, BackColor = Color.FromArgb(18, 16, 31),
                Anchor = AnchorStyles.Bottom | AnchorStyles.Right,
                Top = ClientSize.Height - 50
            };
            recoveryRetry = CreateSplashButton("Reintentar", 100);
            recoveryRetry.Dock = DockStyle.Left;
            var close = CreateSplashButton("Cancelar", 92);
            close.Dock = DockStyle.Right;
            recoveryRetry.Click += delegate { OfferRecovery(); };
            close.Click += delegate { Close(); };
            recoveryBar.Controls.Add(recoveryRetry);
            recoveryBar.Controls.Add(close);
            Controls.Add(recoveryBar);
        }
        recoveryRetry.Visible = canRetry;
        recoveryBar.Width = canRetry ? 200 : 92;
        recoveryBar.Left = ClientSize.Width - recoveryBar.Width - 14;
        recoveryBar.Visible = true;
        recoveryBar.BringToFront();
    }

    private static Button CreateSplashButton(string text, int width)
    {
        var font = new Font("Segoe UI", 10, FontStyle.Regular);
        var button = new Button {
            Text = text, AccessibleName = text, Width = width, Height = 36,
            FlatStyle = FlatStyle.Flat, UseVisualStyleBackColor = false,
            BackColor = Color.FromArgb(48, 46, 66), ForeColor = Color.White,
            Font = font, Cursor = Cursors.Hand
        };
        button.FlatAppearance.BorderSize = 0;
        button.FlatAppearance.MouseOverBackColor = Color.FromArgb(66, 63, 90);
        button.FlatAppearance.MouseDownBackColor = Color.FromArgb(80, 76, 108);
        EventHandler roundButton = delegate {
            if (button.Width < 20 || button.Height < 20) return;
            using (var path = new GraphicsPath())
            {
                path.AddArc(0, 0, 20, 20, 180, 90);
                path.AddArc(button.Width - 20, 0, 20, 20, 270, 90);
                path.AddArc(button.Width - 20, button.Height - 20, 20, 20, 0, 90);
                path.AddArc(0, button.Height - 20, 20, 20, 90, 90);
                path.CloseFigure();
                var previous = button.Region;
                button.Region = new Region(path);
                if (previous != null) previous.Dispose();
            }
        };
        button.Resize += roundButton;
        roundButton(button, EventArgs.Empty);
        button.Disposed += delegate { font.Dispose(); };
        return button;
    }

    internal void QueueRecovery(string category, bool recreate)
    {
        if (allowClose || IsDisposed) return;
        if (!startupComplete) startupTimer.Stop();
        ShowRecoveryBar(category, recreate);
        if (preparingClose || recoveryQueued || recoveryDialogOpen || retrying || lastPromptCategory == category) return;
        recoveryQueued = true;
        try
        {
            BeginInvoke(new Action(delegate {
                recoveryQueued = false;
                if (!allowClose && !IsDisposed && !preparingClose && recoveryCategory != null) OfferRecovery();
            }));
        }
        catch (InvalidOperationException error) { recoveryQueued = false; Program.LogError("recovery-queue-failed", error); }
    }

    private DialogResult RecoveryPrompt(string category, string message, MessageBoxButtons buttons)
    {
#if QA
        return VerifyRecoveryPrompt(category, message, buttons);
#else
        return MessageBox.Show(this, message, "ALIOTH PDF EDITOR", buttons, MessageBoxIcon.Warning,
            buttons == MessageBoxButtons.RetryCancel ? MessageBoxDefaultButton.Button2 : MessageBoxDefaultButton.Button1);
#endif
    }

    private async void OfferRecovery()
    {
        if (preparingClose || recoveryDialogOpen || retrying || allowClose || IsDisposed) return;
        recoveryDialogOpen = true;
        string category = recoveryCategory ?? "renderer";
        lastPromptCategory = category;
        DialogResult decision;
        try
        {
            decision = RecoveryPrompt(category,
                "La vista de Alioth no pudo continuar. Puedes cancelar y esperar o reintentar.\n\nReintentar volverá a cargar la vista y puede perder los cambios que todavía no se hayan guardado. Los datos guardados se conservan.",
                MessageBoxButtons.RetryCancel);
        }
        catch (Exception error) { Program.LogError("recovery-prompt-failed", error); return; }
        finally { recoveryDialogOpen = false; }
        if (decision != DialogResult.Retry || allowClose || IsDisposed || recoveryCategory != category)
        {
            if (decision == DialogResult.Cancel && category == "initialize" && !startupComplete && view.CoreWebView2 == null)
            {
                allowClose = true;
                Close();
            }
            return;
        }
        await RetryRecovery();
    }

    private async Task RetryRecovery(bool trySoftware = false)
    {
        if (preparingClose || retrying || allowClose || IsDisposed) return;
        retrying = true;
        bool failed = false;
        try
        {
            lastPromptCategory = null;
            bool starting = primary && !startupComplete;
            if (starting) BeginStartup();
            if (starting || recreateNeeded || view.CoreWebView2 == null)
            {
                var previous = view;
                view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(29, 30, 37) };
                view.Enabled = !starting;
                Controls.Add(view);
                if (trySoftware && !Program.SoftwareRendering && Program.Context.HasSingleWindow)
                    await SwitchToSoftwareRendering(previous);
                else previous.Dispose();
                if (IsDisposed || allowClose) return;
                var initialization = Initialize(recreateNeeded || Program.Environment == null, true);
                var completion = starting ? await Task.WhenAny(initialization, startupDeadline.Task) : initialization;
                if (completion == initialization) failed = !await initialization;
                if (recoveryBar != null) recoveryBar.BringToFront();
            }
            else view.CoreWebView2.Reload();
        }
        catch (Exception error) { Program.LogError("recovery-failed", error); failed = true; }
        finally { retrying = false; }
        if (failed) QueueRecovery("initialize", true);
    }

    private async Task SwitchToSoftwareRendering(WebView2 previous)
    {
        // A shared profile cannot change browser options until its last controller exits.
        var previousEnvironment = environment ?? Program.Environment;
        var processExited = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        EventHandler<CoreWebView2BrowserProcessExitedEventArgs> onExited = (sender, args) => processExited.TrySetResult(true);
        if (previousEnvironment != null) previousEnvironment.BrowserProcessExited += onExited;
        try
        {
            Program.ReleaseProfileModeLease();
            previous.Dispose();
            if ((previousEnvironment == null ||
                await Task.WhenAny(processExited.Task, Task.Delay(3500)) == processExited.Task) &&
                !Program.IsProfileModeActive(false))
            {
                Program.SoftwareRendering = true;
                ReleaseCachedEnvironment();
                Program.HoldProfileModeLease(true);
                Program.Log("startup-software-rendering", "enabled");
            }
            else
            {
                Program.HoldProfileModeLease(Program.SoftwareRendering);
                Program.Log("startup-software-rendering", "profile-still-in-use");
            }
        }
        finally
        {
            if (previousEnvironment != null) previousEnvironment.BrowserProcessExited -= onExited;
        }
    }

    private void PrepareClose(object sender, FormClosingEventArgs e)
    {
        if (allowClose || view.CoreWebView2 == null) return;
        e.Cancel = true;
        if (preparingClose) return;
        preparingClose = true;
        closeId = Guid.NewGuid().ToString("N");
        closeTimer.Start();
        try
        {
            if (rendererUnavailable) { BeginInvoke(new Action(delegate { CloseTimedOut(null, EventArgs.Empty); })); return; }
            view.CoreWebView2.PostWebMessageAsJson(Program.Json.Serialize(new { channel = "alioth-close", id = closeId }));
        }
        catch (Exception error)
        {
            Program.LogError("close-request-failed", error);
            BeginInvoke(new Action(delegate { CloseTimedOut(null, EventArgs.Empty); }));
        }
    }

    private void CloseTimedOut(object sender, EventArgs e)
    {
        if (allowClose || IsDisposed) return;
        closeTimer.Stop();
        if (!preparingClose) return;
        Program.Log("close-timeout", "waiting-for-save");
        DialogResult decision;
        try
        {
            decision = RecoveryPrompt("close-timeout",
                "La vista todavía no confirmó el guardado.\n\nSí: seguir esperando.\nNo: cerrar de todos modos; podrían perderse los cambios sin guardar.\nCancelar: volver a la aplicación sin cerrarla.",
                MessageBoxButtons.YesNoCancel);
        }
        catch (Exception error)
        {
            Program.LogError("close-prompt-failed", error);
            preparingClose = false;
            closeId = null;
            return;
        }
        if (!preparingClose || allowClose || IsDisposed) return;
        if (decision == DialogResult.Yes) closeTimer.Start();
        else
        {
            preparingClose = false;
            closeId = null;
            if (decision == DialogResult.No) { allowClose = true; Close(); }
        }
    }

    private const string NativeScript = @"
if (window.top === window && location.origin === 'http://alioth.localhost' && !window.__aliothNativeHost) {
    window.__aliothNativeHost = true;
    const pathRequests = new Map();
    let pathSequence = 0;
    window.__aliothResolveNativePaths = files => {
        const list = Array.from(files || []);
        if (!list.length || typeof chrome.webview.postMessageWithAdditionalObjects !== 'function') return;
        const id = 'files_' + (++pathSequence);
        let complete;
        const result = new Promise(resolve => { complete = resolve; });
        const timer = setTimeout(() => { pathRequests.delete(id); complete([]); }, 5000);
        pathRequests.set(id, paths => { clearTimeout(timer); complete(paths); });
        list.forEach((file, index) => {
            file._aliothOriginPromise = result.then(paths => {
                const path = paths[index] || null;
                if (path) file._aliothSourcePath = path;
                return path;
            });
        });
        try { chrome.webview.postMessageWithAdditionalObjects({channel:'alioth-file-paths',id}, list); }
        catch (_) { pathRequests.delete(id); clearTimeout(timer); complete([]); }
    };
    // Capture before app handlers start hashing or opening the dropped files.
    window.addEventListener('drop', event => window.__aliothResolveNativePaths(event.dataTransfer?.files), true);
    window.addEventListener('change', event => {
        if (event.target?.type === 'file') window.__aliothResolveNativePaths(event.target.files);
    }, true);
    chrome.webview.addEventListener('message', async event => {
        const message = event.data;
        if (message.channel === 'alioth-file-paths') {
            const complete = pathRequests.get(message.id);
            if (complete) { pathRequests.delete(message.id); complete(message.paths || []); }
            return;
        }
        if (message.channel !== 'alioth-close') return;
        let ok = true;
        try {
            if (window.app) {
                await app.waitForDocumentOperations?.();
                for (const doc of app.docs || []) await app.flushDocumentEdits?.(doc.id, {blur: doc.id === app.activeDocId});
                await app.waitForDocumentOperations?.();
                if (app.db) ok = await app.saveSession();
                if (ok !== false) await app.releaseClosedTabs?.();
            }
            window.dispatchEvent(new Event('alioth:before-close'));
            await window.aliothPreferences?.flush();
            if (ok === false) throw new Error('SESSION_SAVE_FAILED');
        } catch (_) { ok = false; window.app?.showToast('No se pudo guardar la sesión. Reintenta cerrar.'); }
        chrome.webview.postMessage({channel:'alioth-window',action:'close-ready',id:message.id,ok});
    });
}";
}

