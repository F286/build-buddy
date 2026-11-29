package app.buildbuddy;

// Build Buddy for Android tablets: the same app, in a full-screen web view, with the computer
// at home doing the thinking, listening and talking (see server/tablets.mjs).
//
// The page is opened at http://127.0.0.1:4321 on the tablet (a secure page, so the microphone
// works, and the name the server answers to); a little relay in this app carries each of its
// connections across the Wi-Fi to the computer's tablet door, with the key first.
//
// Grown-ups: tap the top-left corner 5 times quickly for the app's grown-up panel (as Ctrl+Shift+P
// on the computer), or the top-right corner 5 times to change which computer it talks to.

import android.Manifest;
import android.app.Activity;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;

public class MainActivity extends Activity {
    static final int LOCAL_PORT = 4321;
    static final String DEFAULT_HOST_EMULATOR = "10.0.2.2"; // (an emulator's name for the computer it runs on)

    private SharedPreferences prefs;
    private WebView web;
    private PermissionRequest pendingMic;
    private ServerSocket relay;
    private volatile String host = "";
    private volatile int doorPort = 4322;
    private volatile String key = "";
    private final Handler ui = new Handler(Looper.getMainLooper());
    private boolean showingPage = false;
    private boolean loadAfterAsking = false;
    private final Runnable retry = () -> { if (showingPage && web != null) web.loadUrl(pageUrl()); };

    // The page's own scripts can't tell it runs on a tablet; this adds the few tablet touches.
    // The page's own scripts can't tell it runs in this app; this makes Quit close the app.
    private static final String TABLET_JS =
        "(function(){if(window.__bbTablet)return;window.__bbTablet=1;window.close=function(){BuildBuddyTablet.close()};})();";
    private static final String GROWN_UP_PANEL_JS =
        "['keydown','keyup'].forEach(function(k){document.dispatchEvent(new KeyboardEvent(k,{code:'KeyP',key:'P',ctrlKey:true,shiftKey:true,bubbles:true}))})";

    // Grown-up corners: 5 quick taps in a top corner (seen here, before the page or the creation).
    private final long[][] cornerTaps = new long[2][5];
    private final int[] cornerCount = new int[2];

    @Override
    public boolean dispatchTouchEvent(MotionEvent e) {
        if (showingPage && e.getActionMasked() == MotionEvent.ACTION_DOWN) {
            float zone = 90 * getResources().getDisplayMetrics().density;
            int w = getWindow().getDecorView().getWidth();
            int corner = e.getY() > zone ? -1 : e.getX() < zone ? 0 : e.getX() > w - zone ? 1 : -1;
            if (corner >= 0) {
                long now = System.currentTimeMillis();
                long[] t = cornerTaps[corner];
                int n = cornerCount[corner];
                if (n > 0 && now - t[n - 1] > 700) n = 0; // (quick taps only)
                t[n++] = now;
                if (n >= 5) {
                    n = 0;
                    if (corner == 0) { if (web != null) web.evaluateJavascript(GROWN_UP_PANEL_JS, null); }
                    else showSettings("Change which computer Build Buddy talks to.");
                }
                cornerCount[corner] = n;
            } else {
                cornerCount[0] = cornerCount[1] = 0;
            }
        }
        return super.dispatchTouchEvent(e);
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences("buildbuddy", MODE_PRIVATE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        if (Build.VERSION.SDK_INT >= 28) {
            getWindow().getAttributes().layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        loadPrefs();
        startRelay();
        if (host.isEmpty() || key.isEmpty()) showSettings(null);
        else showPage();
    }

    private void loadPrefs() {
        host = prefs.getString("host", "");
        doorPort = prefs.getInt("port", 4322);
        key = prefs.getString("key", "");
    }

    private String pageUrl() { return "http://127.0.0.1:" + LOCAL_PORT + "/"; }

    // ---- The relay: 127.0.0.1:4321 on the tablet -> the computer's tablet door ----------------

    private void startRelay() {
        Thread t = new Thread(() -> {
            try {
                relay = new ServerSocket();
                relay.setReuseAddress(true);
                relay.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), LOCAL_PORT));
                while (true) {
                    Socket local = relay.accept();
                    new Thread(() -> carry(local)).start();
                }
            } catch (Exception ignored) {
            }
        }, "relay");
        t.setDaemon(true);
        t.start();
    }

    private void carry(Socket local) {
        Socket remote = new Socket();
        try {
            local.setTcpNoDelay(true);
            remote.setTcpNoDelay(true);
            remote.connect(new InetSocketAddress(host, doorPort), 4000);
            OutputStream ro = remote.getOutputStream();
            ro.write(("KIDBUILD " + key + "\n").getBytes("ISO-8859-1"));
            ro.flush();
            Thread up = new Thread(() -> pipe(local, remote));
            up.start();
            pipe(remote, local);
            up.join();
        } catch (Exception ignored) {
        } finally {
            try { local.close(); } catch (Exception ignored) {}
            try { remote.close(); } catch (Exception ignored) {}
        }
    }

    private static void pipe(Socket from, Socket to) {
        byte[] buf = new byte[65536];
        try {
            InputStream in = from.getInputStream();
            OutputStream out = to.getOutputStream();
            int n;
            while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); out.flush(); }
        } catch (Exception ignored) {
        } finally {
            try { to.shutdownOutput(); } catch (Exception ignored) {}
        }
    }

    // ---- The page -------------------------------------------------------------------------------

    private void showPage() {
        showingPage = true;
        if (web == null) {
            WebView.setWebContentsDebuggingEnabled(true);
            web = new WebView(this);
            web.setBackgroundColor(Color.parseColor("#bfe3ff"));
            WebSettings s = web.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setDatabaseEnabled(true);
            s.setMediaPlaybackRequiresUserGesture(false);
            s.setCacheMode(WebSettings.LOAD_DEFAULT);
            s.setSupportZoom(false);
            s.setBuiltInZoomControls(false);
            s.setUseWideViewPort(true);
            s.setLoadWithOverviewMode(true);
            s.setTextZoom(100);
            web.setOverScrollMode(View.OVER_SCROLL_NEVER);
            web.setLongClickable(false);
            web.setOnLongClickListener(v -> true); // (no text-selection menus for little fingers)
            web.addJavascriptInterface(new Bridge(), "BuildBuddyTablet");
            web.setWebViewClient(new WebViewClient() {
                @Override
                public void onPageFinished(WebView view, String url) {
                    view.evaluateJavascript(TABLET_JS, null);
                }

                @Override
                public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                    if (req.isForMainFrame()) waiting();
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                    return !req.getUrl().toString().startsWith(pageUrl()); // (stay in Build Buddy)
                }
            });
            web.setWebChromeClient(new WebChromeClient() {
                @Override
                public void onPermissionRequest(PermissionRequest req) {
                    ui.post(() -> {
                        for (String r : req.getResources()) {
                            if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) continue;
                            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                                req.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                            } else {
                                pendingMic = req;
                                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
                            }
                            return;
                        }
                        req.deny();
                    });
                }

                @Override
                public void onCloseWindow(WebView w) { finish(); }
            });
        }
        setContentView(web);
        hideBars();
        // The page opens the microphone as it starts, so ask for it first and load the page after.
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            loadAfterAsking = true;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
        } else {
            web.loadUrl(pageUrl());
        }
    }

    // The computer isn't answering (asleep, Build Buddy not started, wrong address): say so
    // gently and keep trying.
    private void waiting() {
        String html = "<html><body style='margin:0;height:100vh;display:flex;align-items:center;justify-content:center;" +
            "background:linear-gradient(135deg,#bfe3ff,#e2ccff);font-family:sans-serif;color:#334;text-align:center'>" +
            "<div><div style='font-size:96px'>&#129302;&#128164;</div><h1 style='font-size:40px'>Waking up Build Buddy&hellip;</h1>" +
            "<p style='font-size:20px;opacity:.7'>Grown-ups: start Build Buddy on the computer with <b>./start.sh --tablets</b>.<br>" +
            "Tap the top-right corner 5 times to check the computer's address and key.</p></div></body></html>";
        web.loadDataWithBaseURL("about:blank", html, "text/html", "utf-8", null);
        web.evaluateJavascript(TABLET_JS, null);
        ui.removeCallbacks(retry);
        ui.postDelayed(retry, 4000);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        boolean ok = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (loadAfterAsking) {
            loadAfterAsking = false;
            if (showingPage && web != null) web.loadUrl(pageUrl());
        }
        if (pendingMic != null) {
            if (ok) pendingMic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            else pendingMic.deny();
            pendingMic = null;
        }
    }

    class Bridge {
        @JavascriptInterface public void close() { ui.post(MainActivity.this::finish); }
        @JavascriptInterface public void settings() { ui.post(() -> showSettings("Change which computer Build Buddy talks to.")); }
    }

    // ---- Grown-up setup ------------------------------------------------------------------------

    private void showSettings(String note) {
        showingPage = false;
        ui.removeCallbacks(retry);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(60, 40, 60, 40);
        box.setBackgroundColor(Color.parseColor("#eef4ff"));
        TextView title = new TextView(this);
        title.setText("🤖 Build Buddy - grown-up setup");
        title.setTextSize(28);
        title.setTextColor(Color.parseColor("#222233"));
        box.addView(title);
        TextView help = new TextView(this);
        help.setText((note != null ? note + "\n\n" : "") +
            "On the computer, start Build Buddy with  ./start.sh --tablets\n" +
            "It prints this computer's address and a key. Type them here.");
        help.setTextSize(17);
        help.setTextColor(Color.parseColor("#444455"));
        help.setPadding(0, 20, 0, 20);
        box.addView(help);
        EditText h = field(box, "Computer's address (like 192.168.1.20)", host.isEmpty() && isEmulator() ? DEFAULT_HOST_EMULATOR : host, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        EditText p = field(box, "Tablet port", String.valueOf(doorPort), InputType.TYPE_CLASS_NUMBER);
        EditText k = field(box, "Key", key, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        Button go = new Button(this);
        go.setText("Start Build Buddy");
        go.setTextSize(22);
        go.setOnClickListener(v -> {
            int port;
            try { port = Integer.parseInt(p.getText().toString().trim()); } catch (Exception e) { port = 4322; }
            prefs.edit()
                .putString("host", h.getText().toString().trim())
                .putInt("port", port)
                .putString("key", k.getText().toString().trim().toLowerCase())
                .apply();
            loadPrefs();
            if (web != null) web.clearCache(false);
            showPage();
        });
        box.addView(go, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        android.widget.ScrollView sv = new android.widget.ScrollView(this);
        sv.setFillViewport(true);
        sv.setBackgroundColor(Color.parseColor("#eef4ff"));
        sv.addView(box);
        setContentView(sv);
    }

    private EditText field(LinearLayout box, String label, String value, int type) {
        TextView l = new TextView(this);
        l.setText(label);
        l.setTextSize(16);
        l.setTextColor(Color.parseColor("#333344"));
        box.addView(l);
        EditText e = new EditText(this);
        e.setText(value);
        e.setInputType(type);
        e.setTextSize(22);
        e.setSingleLine(true);
        box.addView(e, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return e;
    }

    private static boolean isEmulator() {
        String f = Build.FINGERPRINT + Build.HARDWARE + Build.PRODUCT;
        return f.contains("generic") || f.contains("emulator") || f.contains("ranchu") || f.contains("goldfish") || f.contains("cutf") || f.contains("vsoc");
    }

    // ---- Full screen, and keys ----------------------------------------------------------------

    private void hideBars() {
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    }

    @Override
    public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        if (focus && showingPage) hideBars();
    }

    // Back closes whatever is open over the creation (Escape on the computer), never the app.
    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK) {
            if (showingPage && web != null) {
                web.evaluateJavascript("['keydown','keyup'].forEach(function(k){document.dispatchEvent(new KeyboardEvent(k,{code:'Escape',key:'Escape',bubbles:true}))})", null);
            } else if (!host.isEmpty() && !key.isEmpty()) {
                showPage();
            }
            return true;
        }
        return super.onKeyDown(code, e);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (web != null) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        if (showingPage) hideBars();
    }

    @Override
    protected void onDestroy() {
        try { if (relay != null) relay.close(); } catch (Exception ignored) {}
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
