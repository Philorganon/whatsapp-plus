using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Media;
using System.Net;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace WhatsAppLite
{
    public class NotifPopup : Form
    {
        private const int CardW = 360;
        private const int CardH = 76;
        private const int LifeMs = 6000;
        private const int TickMs = 30;

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll")]
        private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool SystemParametersInfo(int action, int param, ref RECT rect,
            int winIni);
        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y,
            int cx, int cy, uint flags);
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hWnd, int attr, ref int value,
            int size);
        [DllImport("shell32.dll")]
        private static extern int SHQueryUserNotificationState(out int state);

        private readonly Timer _timer = new Timer();
        private readonly Dictionary<string, Image> _avatarCache =
            new Dictionary<string, Image>();
        private float _s = 1f;
        private int _remaining;
        private int _slide;
        private int _x, _y, _w, _h;
        private bool _hover;
        private int _count;

        private string _id, _name = "", _body = "", _account = "", _time = "";
        private string _mediaType = "";
        private Image _avatar, _thumb;
        private bool _thumbContain, _hasThumbSlot;

        public string AccountId;
        public string Jid;
        public event EventHandler Opened;

        public NotifPopup()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Color.FromArgb(22, 27, 30);
            Cursor = Cursors.Hand;
            DoubleBuffered = true;
            _timer.Interval = TickMs;
            _timer.Tick += delegate { Tick(); };
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x00000008 | 0x00000080 | 0x08000000;
                return cp;
            }
        }

        private static IntPtr EnterDpi()
        {
            try { return SetThreadDpiAwarenessContext(new IntPtr(-3)); }
            catch { return IntPtr.Zero; }
        }

        private static void LeaveDpi(IntPtr old)
        {
            if (old != IntPtr.Zero) SetThreadDpiAwarenessContext(old);
        }

        public void Notify(string id, string name, string body, string account,
            bool hasThumbSlot, string accountId, string jid, string mediaType)
        {
            int state;
            if (SHQueryUserNotificationState(out state) == 0 && state != 5) return;

            _count = Visible && jid == Jid && accountId == AccountId ? _count + 1 : 1;
            _id = id;
            _name = name;
            _body = body;
            _account = account;
            _time = DateTime.Now.ToString("HH:mm");
            _hasThumbSlot = hasThumbSlot;
            _mediaType = mediaType ?? "";
            AccountId = accountId;
            Jid = jid;
            _avatar = null;
            if (_thumb != null)
            {
                _thumb.Dispose();
                _thumb = null;
            }
            _thumbContain = false;
            _remaining = LifeMs;

            if (!Visible)
            {
                IntPtr old = EnterDpi();
                try
                {
                    IntPtr h = Handle;
                    try { _s = GetDpiForWindow(h) / 96f; }
                    catch { _s = 1f; }
                    RECT wa = new RECT();
                    SystemParametersInfo(0x0030, 0, ref wa, 0);
                    _w = S(CardW);
                    _h = S(CardH);
                    _x = wa.Right - _w - S(16);
                    _y = wa.Bottom - _h - S(16);
                    _slide = S(12);
                    Opacity = 0;
                    Show();
                    Place();
                    RoundCorners();
                }
                finally { LeaveDpi(old); }
                _timer.Start();
            }
            Invalidate();
            PlaySound();
        }

        public void SetMedia(string id, string avatarUrl, string thumbData, bool contain)
        {
            if (id != _id || !Visible) return;
            if (!string.IsNullOrEmpty(thumbData))
            {
                try
                {
                    int comma = thumbData.IndexOf(',');
                    string encoded = comma >= 0 ? thumbData.Substring(comma + 1) : thumbData;
                    byte[] bytes = Convert.FromBase64String(encoded);
                    using (MemoryStream ms = new MemoryStream(bytes))
                    using (Image img = Image.FromStream(ms))
                    {
                        if (_thumb != null) _thumb.Dispose();
                        _thumb = new Bitmap(img);
                    }
                    _thumbContain = contain;
                    Invalidate();
                }
                catch { }
            }
            if (!string.IsNullOrEmpty(avatarUrl)) LoadAvatar(id, avatarUrl);
        }

        private async void LoadAvatar(string id, string url)
        {
            try
            {
                if (!url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
                Image img;
                if (!_avatarCache.TryGetValue(url, out img))
                {
                    ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
                    byte[] bytes;
                    using (WebClient wc = new WebClient())
                    {
                        bytes = await wc.DownloadDataTaskAsync(new Uri(url));
                    }
                    using (MemoryStream ms = new MemoryStream(bytes))
                    using (Image raw = Image.FromStream(ms))
                    {
                        img = new Bitmap(raw, 128, 128);
                    }
                    if (_avatarCache.Count >= 100)
                    {
                        foreach (Image cached in _avatarCache.Values) cached.Dispose();
                        _avatarCache.Clear();
                        _avatar = null;
                    }
                    _avatarCache[url] = img;
                }
                if (id == _id)
                {
                    _avatar = img;
                    Invalidate();
                }
            }
            catch { }
        }

        private static void PlaySound()
        {
            try
            {
                string wav = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                    "Media", "Windows Notify Messaging.wav");
                if (File.Exists(wav)) new SoundPlayer(wav).Play();
                else SystemSounds.Asterisk.Play();
            }
            catch { }
        }

        private int S(float v) { return (int)Math.Round(v * _s); }

        private void Place()
        {
            IntPtr old = EnterDpi();
            try
            {
                SetWindowPos(Handle, new IntPtr(-1), _x, _y + _slide, _w, _h, 0x0010 | 0x0040);
            }
            finally { LeaveDpi(old); }
        }

        private void RoundCorners()
        {
            int border = 0x003A3A3A;
            try { DwmSetWindowAttribute(Handle, 34, ref border, 4); }
            catch { }
            int round = 2;
            int hr = -1;
            try { hr = DwmSetWindowAttribute(Handle, 33, ref round, 4); }
            catch { }
            if (hr != 0)
            {
                using (GraphicsPath p = Rounded(new Rectangle(0, 0, _w, _h), S(12)))
                {
                    Region = new Region(p);
                }
            }
        }

        private void Tick()
        {
            if (Opacity < 0.98) Opacity = Math.Min(0.98, Opacity + 0.14);
            if (_slide > 0)
            {
                _slide = (int)(_slide * 0.7);
                Place();
            }
            IntPtr dpi = EnterDpi();
            try { _hover = Bounds.Contains(Cursor.Position); }
            finally { LeaveDpi(dpi); }
            if (!_hover)
            {
                _remaining -= TickMs;
                if (_remaining <= 0)
                {
                    Dismiss();
                    return;
                }
            }
            Invalidate();
        }

        public void Dismiss()
        {
            _timer.Stop();
            _count = 0;
            if (Visible) Hide();
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            bool close = e.Button != MouseButtons.Left ||
                (e.X >= _w - S(25) && e.Y <= S(23));
            Dismiss();
            if (!close && Opened != null) Opened(this, EventArgs.Empty);
        }

        private static GraphicsPath Rounded(Rectangle r, int radius)
        {
            int d = radius * 2;
            GraphicsPath p = new GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        private void Text_(Graphics g, string text, string family, float px, Color color,
            int x, int y, int w, int h)
        {
            using (Font f = new Font(family, px * _s, GraphicsUnit.Pixel))
            {
                TextRenderer.DrawText(g, text, f, new Rectangle(S(x), S(y), S(w), S(h)),
                    color, TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis |
                    TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding |
                    TextFormatFlags.VerticalCenter);
            }
        }

        private static void FillImage(Graphics g, GraphicsPath shape, Rectangle r, Image img)
        {
            using (Bitmap scaled = new Bitmap(img, r.Width, r.Height))
            using (TextureBrush brush = new TextureBrush(scaled, WrapMode.Clamp))
            {
                brush.TranslateTransform(r.X, r.Y);
                g.FillPath(brush, shape);
            }
        }

        private void DrawMediaGlyph(Graphics g, Rectangle r)
        {
            Color ink = Color.FromArgb(174, 190, 183);
            using (Pen pen = new Pen(ink, S(1.5f)))
            using (SolidBrush fill = new SolidBrush(ink))
            {
                if (_mediaType == "video")
                {
                    Rectangle frame = new Rectangle(r.X + S(12), r.Y + S(12), S(22), S(22));
                    using (GraphicsPath shape = Rounded(frame, S(4)))
                    {
                        g.DrawPath(pen, shape);
                    }
                    Point[] play = new Point[] {
                        new Point(r.X + S(21), r.Y + S(17)),
                        new Point(r.X + S(21), r.Y + S(29)),
                        new Point(r.X + S(30), r.Y + S(23))
                    };
                    g.FillPolygon(fill, play);
                }
                else if (_mediaType == "sticker")
                {
                    Rectangle frame = new Rectangle(r.X + S(13), r.Y + S(11), S(21), S(25));
                    g.DrawRectangle(pen, frame);
                    g.DrawLine(pen, r.X + S(27), r.Y + S(11),
                        r.X + S(34), r.Y + S(18));
                    g.DrawLine(pen, r.X + S(27), r.Y + S(11),
                        r.X + S(27), r.Y + S(18));
                    g.DrawLine(pen, r.X + S(27), r.Y + S(18),
                        r.X + S(34), r.Y + S(18));
                }
                else
                {
                    Rectangle frame = new Rectangle(r.X + S(11), r.Y + S(12), S(26), S(22));
                    g.DrawRectangle(pen, frame);
                    g.DrawEllipse(pen, r.X + S(16), r.Y + S(16), S(5), S(5));
                    Point[] landscape = new Point[] {
                        new Point(r.X + S(13), r.Y + S(31)),
                        new Point(r.X + S(21), r.Y + S(23)),
                        new Point(r.X + S(26), r.Y + S(28)),
                        new Point(r.X + S(30), r.Y + S(24)),
                        new Point(r.X + S(35), r.Y + S(31))
                    };
                    g.DrawLines(pen, landscape);
                }
            }
        }

        private void DrawMediaPreview(Graphics g, Rectangle r)
        {
            using (GraphicsPath shape = Rounded(r, S(8)))
            {
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(43, 51, 54)))
                {
                    g.FillPath(bg, shape);
                }
                if (_thumb != null)
                {
                    if (_thumbContain)
                    {
                        g.DrawImage(_thumb, new Rectangle(r.X + S(1), r.Y + S(1),
                            r.Width - S(2), r.Height - S(2)));
                    }
                    else
                    {
                        FillImage(g, shape, r, _thumb);
                    }
                }
                else
                {
                    DrawMediaGlyph(g, r);
                }
                using (Pen edge = new Pen(Color.FromArgb(74, 194, 207, 200), S(1)))
                {
                    g.DrawPath(edge, shape);
                }
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.Clear(BackColor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            Rectangle card = new Rectangle(S(0), S(0), _w - S(1), _h - S(1));
            using (GraphicsPath shape = Rounded(card, S(12)))
            {
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(31, 38, 41)))
                {
                    g.FillPath(bg, shape);
                }
                using (Pen edge = new Pen(Color.FromArgb(61, 72, 75), S(1)))
                {
                    g.DrawPath(edge, shape);
                }
            }

            using (Pen accent = new Pen(Color.FromArgb(105, 55, 183, 119), S(2)))
            {
                accent.StartCap = LineCap.Round;
                accent.EndCap = LineCap.Round;
                g.DrawLine(accent, S(1), S(25), S(1), S(51));
            }

            Rectangle av = new Rectangle(S(14), S(17), S(42), S(42));
            using (GraphicsPath circle = new GraphicsPath())
            {
                circle.AddEllipse(av);
                if (_avatar != null)
                {
                    FillImage(g, circle, av, _avatar);
                }
                else
                {
                    using (SolidBrush avatarBg = new SolidBrush(Color.FromArgb(53, 72, 64)))
                    {
                        g.FillPath(avatarBg, circle);
                    }
                    string initial = _name.Length == 0 ? "?" :
                        _name.Substring(0, char.IsSurrogatePair(_name, 0) ? 2 : 1).ToUpper();
                    using (Font f = new Font("Segoe UI Semibold", 17 * _s, GraphicsUnit.Pixel))
                    {
                        TextRenderer.DrawText(g, initial, f, av,
                            Color.FromArgb(235, 245, 239),
                            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter |
                            TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
                    }
                }
                using (Pen ring = new Pen(Color.FromArgb(48, 238, 247, 241), S(1)))
                {
                    g.DrawPath(ring, circle);
                }
            }

            int right = _hasThumbSlot ? CardW - 72 : CardW - 14;
            string meta = _time;
            if (_count > 1) meta = _count + " pesan  \u00B7  " + meta;
            if (_account.Length > 0) meta = _account + "  \u00B7  " + meta;

            int metaW;
            using (Font f = new Font("Segoe UI", 10.5f * _s, GraphicsUnit.Pixel))
            {
                metaW = (int)Math.Ceiling(TextRenderer.MeasureText(g, meta, f, Size.Empty,
                    TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix).Width / _s) + 1;
            }
            metaW = Math.Min(metaW, _hasThumbSlot ? 112 : 130);

            int nameW = Math.Max(34, right - 70 - metaW - 9);
            Text_(g, _name, "Segoe UI Semibold", 13.5f, Color.FromArgb(241, 245, 242),
                70, 16, nameW, 20);
            Text_(g, meta, "Segoe UI", 10.5f, Color.FromArgb(143, 157, 151),
                right - metaW, 17, metaW, 18);
            Text_(g, _body, "Segoe UI", 12.5f, Color.FromArgb(202, 211, 206),
                70, 39, right - 70, 20);

            if (_hasThumbSlot)
            {
                Rectangle tr = new Rectangle(S(CardW - 62), S(15), S(46), S(46));
                DrawMediaPreview(g, tr);
            }

            if (_hover)
            {
                Rectangle close = new Rectangle(_w - S(22), S(5), S(16), S(16));
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(222, 47, 55, 58)))
                {
                    g.FillEllipse(bg, close);
                }
                Text_(g, "x", "Segoe UI", 9, Color.FromArgb(218, 226, 221),
                    CardW - 19, 5, 10, 15);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _timer.Dispose();
                if (_thumb != null) _thumb.Dispose();
                foreach (Image cached in _avatarCache.Values) cached.Dispose();
                _avatarCache.Clear();
            }
            base.Dispose(disposing);
        }
    }
}