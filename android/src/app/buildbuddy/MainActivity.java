package app.buildbuddy;

// Build Buddy for Android tablets: the same app, in a full-screen web view. Two ways to run it:
//  - on this tablet (OnTablet): the whole Build Buddy runs on the tablet itself and only needs the
//    internet and a Claude subscription (a token from `claude setup-token`);
//  - with the home computer: the computer does the thinking, listening and talking (see
//    server/tablets.mjs), and a little relay in this app carries the page's connections across
//    the Wi-Fi to the computer's tablet door, with the key first.
// Either way the page is opened at http://127.0.0.1:4321 on the tablet (a secure page, so the
// microphone works, and the name the server answers to).
//
// Grown-ups: tap the top-left corner 5 times quickly for the app's grown-up panel (as Ctrl+Shift+P
// on the computer), or the top-right corner 10 times to change which computer it talks to.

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
    private String mode = "";      // "tablet" (Build Buddy runs here) or "computer"
    private String token = "";     // Claude sign-in for "tablet"
    private boolean starting = false;
    private long waitingSince = 0;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private boolean showingPage = false;
    private boolean loadAfterAsking = false;
    private boolean resumed = false;
    private boolean reloadOnResume = false;
    private final Runnable retry = () -> { if (showingPage && web != null) web.loadUrl(pageUrl()); };

    // The page's own scripts can't tell it runs on a tablet; this adds the few tablet touches.
    // The page's own scripts can't tell it runs in this app; this makes Quit close the app.
    private static final String TABLET_JS =
        "(function(){if(window.__bbTablet)return;window.__bbTablet=1;window.close=function(){BuildBuddyTablet.close()};})();";
    private static final String GROWN_UP_PANEL_JS =
        "['keydown','keyup'].forEach(function(k){document.dispatchEvent(new KeyboardEvent(k,{code:'KeyP',key:'P',ctrlKey:true,shiftKey:true,bubbles:true}))})";

    // Grown-up corners: 5 quick taps in a top corner (seen here, before the page or the creation).
    private final long[][] cornerTaps = new long[2][10];
    private final int[] cornerCount = new int[2];

    // Jammed touch: changing the page under a finger that's down can leave the WebView dropping every
    // tap after it until the page is loaded again (reproduced on WebView 145). The page reports each tap
    // it gets (Bridge.touched); two taps in a row that never arrive mean it's jammed, and the page is
    // loaded again - the same creation, with the kid's progress (bbUnfreeze in app.js).
    private volatile long lastHeard = 0;
    // (Armed only once this page has said it got a tap: a page that never tells - an error page, one
    // still starting, an older Build Buddy on a computer - must not be loaded again and again.)
    private volatile boolean armed = false;
    private int unheard = 0;
    private int pageGen = 0;
    private long lastUnfreeze = -5000;
    private void checkHeard(long downAt, int gen) {
        if (gen != pageGen || !showingPage || web == null || !armed) return;
        if (lastHeard >= downAt - 50) { unheard = 0; return; }
        if (++unheard < 2) return;
        unheard = 0;
        long now = android.os.SystemClock.uptimeMillis();
        if (now - lastUnfreeze < 5000) return; // (just did: let the page come back first)
        lastUnfreeze = now;
        android.util.Log.w("BuildBuddy", "taps aren't reaching the page: loading it again");
        web.evaluateJavascript("window.bbUnfreeze ? bbUnfreeze() : location.reload()", null);
        // (If the page can't even run that, its renderer is stuck: the renderer watch handles it.)
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent e) {
        if (showingPage && e.getActionMasked() == MotionEvent.ACTION_DOWN) {
            final long downAt = android.os.SystemClock.uptimeMillis();
            final int gen = pageGen;
            ui.postDelayed(() -> checkHeard(downAt, gen), 1500);
            float zone = 90 * getResources().getDisplayMetrics().density;
            int w = getWindow().getDecorView().getWidth();
            int corner = e.getY() > zone ? -1 : e.getX() < zone ? 0 : e.getX() > w - zone ? 1 : -1;
            if (corner >= 0) {
                long now = System.currentTimeMillis();
                long[] t = cornerTaps[corner];
                int n = cornerCount[corner];
                if (n > 0 && now - t[n - 1] > 700) n = 0; // (quick taps only)
                t[n++] = now;
                if (n >= (corner == 0 ? 5 : 10)) { // (setup, with the sign-ins: 10 taps, out of a kid's reach)
                    n = 0;
                    if (corner == 0) { if (web != null) web.evaluateJavascript(GROWN_UP_PANEL_JS, null); }
                    else showSettings(null);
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
        if (onTablet()) {
            if (token.isEmpty()) {
                // Unpack (and download Claude Code) while the grown-up finds the token.
                OnTablet t = ServerService.tablet(this);
                new Thread(() -> { try { t.install(w -> {}); } catch (Exception e) { t.appendLog("early install: " + e); } }, "early-install").start();
                showSettings(null);
            }
            else startHere();
        } else {
            startRelay();
            if (host.isEmpty() || key.isEmpty()) showSettings(null);
            else showPage();
        }
    }

    private boolean onTablet() { return "tablet".equals(mode); }

    private boolean canRunHere() { return OnTablet.supported() && ServerService.tablet(this).hasRuntime(); }

    // ---- Build Buddy on this tablet ------------------------------------------------------------

    private TextView statusText;

    private void startHere() {
        if (starting) return;
        starting = true;
        showingPage = false;
        unheard = 0;
        pageGen++;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#bfe3ff"));
        TextView face = new TextView(this);
        face.setText("\uD83E\uDD16");
        face.setTextSize(90);
        face.setGravity(Gravity.CENTER);
        box.addView(face);
        statusText = new TextView(this);
        statusText.setTextSize(26);
        statusText.setTextColor(Color.parseColor("#333344"));
        statusText.setGravity(Gravity.CENTER);
        statusText.setPadding(40, 20, 40, 20);
        statusText.setText("Waking up Build Buddy…");
        box.addView(statusText);
        setContentView(box);
        hideBars();
        OnTablet t = ServerService.tablet(this);
        new Thread(() -> {
            try {
                t.install(what -> ui.post(() -> { if (statusText != null) statusText.setText(what); }));
            } catch (Exception e) {
                t.appendLog("install failed: " + e);
                ui.post(() -> {
                    starting = false;
                    showProblem("Build Buddy couldn't get ready: " + e.getMessage() + "\n\nCheck the Wi-Fi, then tap Try again.");
                });
                return;
            }
            ui.post(() -> {
                if (statusText != null) statusText.setText("Waking up Build Buddy…");
                ServerService.start(this, token);
            });
            long began = System.currentTimeMillis();
            while (!t.answering()) {
                if (System.currentTimeMillis() - began > 120_000) {
                    String tail = t.logTail(1500);
                    ui.post(() -> { starting = false; showProblem("Build Buddy didn't start.\n\n" + tail); });
                    return;
                }
                try { Thread.sleep(400); } catch (InterruptedException e) { return; }
            }
            ui.post(() -> { starting = false; showPage(); });
        }, "start-here").start();
    }

    private void showProblem(String text) {
        showingPage = false;
        unheard = 0;
        pageGen++;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(60, 40, 60, 40);
        box.setBackgroundColor(Color.parseColor("#eef4ff"));
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(18);
        t.setTextColor(Color.parseColor("#333344"));
        box.addView(t);
        Button again = new Button(this);
        again.setText("Try again");
        again.setTextSize(22);
        again.setOnClickListener(v -> startHere());
        box.addView(again);
        Button setup = new Button(this);
        setup.setText("Grown-up setup");
        setup.setOnClickListener(v -> showSettings(null));
        box.addView(setup);
        android.widget.ScrollView sv = new android.widget.ScrollView(this);
        sv.addView(box);
        setContentView(sv);
    }

    private void loadPrefs() {
        host = prefs.getString("host", "");
        doorPort = prefs.getInt("port", 4322);
        key = prefs.getString("key", "");
        token = prefs.getString("token", "");
        mode = prefs.getString("mode", "");
        if (mode.isEmpty()) mode = canRunHere() && host.isEmpty() ? "tablet" : "computer";
    }

    private String pageUrl() { return "http://127.0.0.1:" + LOCAL_PORT + "/"; }

    // ---- The relay: 127.0.0.1:4321 on the tablet -> the computer's tablet door ----------------

    private void startRelay() {
        if (relay != null) return;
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
        if (onTablet()) {
            android.webkit.CookieManager cm = android.webkit.CookieManager.getInstance();
            cm.setCookie(pageUrl(), "bbkey=" + ServerService.tablet(this).secret() + "; Path=/; HttpOnly; SameSite=Strict");
            cm.flush();
        }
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
                public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) { armed = false; unheard = 0; pageGen++; }

                @Override
                public void onPageFinished(WebView view, String url) {
                    if (url.startsWith(pageUrl())) waitingSince = 0;
                    view.evaluateJavascript(TABLET_JS, null);
                }

                @Override
                public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                    if (req.isForMainFrame()) waiting();
                }

                // The page's renderer died (out of memory on this small tablet, usually because of a
                // creation): make a fresh web view and load the page again, instead of closing the app.
                @Override
                public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                    if (view == web) {
                        armed = false;
                        unheard = 0;
                        pageGen++;
                        web = null;
                        try { view.destroy(); } catch (Exception ignored) {}
                        // Never recreate the WebView (and open the mic) while the app is in the background.
                        if (resumed) ui.postDelayed(() -> {
                            if (!showingPage || web != null) return;
                            if (resumed) showPage();
                            else reloadOnResume = true;
                        }, 500);
                        else reloadOnResume = true;
                    }
                    return true;
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                    return !req.getUrl().toString().startsWith(pageUrl()); // (stay in Build Buddy)
                }
            });
            // A page that stops answering (a creation stuck in a loop holds up the whole page, buttons
            // and all): after ~15 s of touches going unanswered, start it again (onRenderProcessGone).
            if (Build.VERSION.SDK_INT >= 29) {
                web.setWebViewRenderProcessClient(new android.webkit.WebViewRenderProcessClient() {
                    private int strikes = 0;
                    @Override public void onRenderProcessUnresponsive(WebView v, android.webkit.WebViewRenderProcess p) {
                        if (++strikes < 3 || p == null) return; // (asked about every 5 s while it's stuck)
                        strikes = 0;
                        long now = System.currentTimeMillis();
                        hungAgain = now - hungAt < 60_000; // (stuck again right after: open it without the creation)
                        hungAt = now;
                        p.terminate();
                    }
                    @Override public void onRenderProcessResponsive(WebView v, android.webkit.WebViewRenderProcess p) { strikes = 0; }
                });
            }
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

                // A creation's alert()/confirm()/prompt() would open a system dialog over the kid's
                // screen (and wait for a grown-up): quietly say no instead.
                @Override public boolean onJsAlert(WebView v, String u, String m, android.webkit.JsResult r) { r.cancel(); return true; }
                @Override public boolean onJsConfirm(WebView v, String u, String m, android.webkit.JsResult r) { r.cancel(); return true; }
                @Override public boolean onJsPrompt(WebView v, String u, String m, String d, android.webkit.JsPromptResult r) { r.cancel(); return true; }
                @Override public boolean onJsBeforeUnload(WebView v, String u, String m, android.webkit.JsResult r) { r.confirm(); return true; }
            });
        }
        setContentView(web);
        hideBars();
        pin();
        // The page opens the microphone as it starts, so ask for it first and load the page after.
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            loadAfterAsking = true;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
        } else {
            web.loadUrl(pageUrl() + (hungAgain ? "#hung" : ""));
            hungAgain = false;
        }
    }

    private long hungAt = 0;
    private boolean hungAgain = false;

    // The computer isn't answering (asleep, Build Buddy not started, wrong address): say so
    // gently and keep trying.
    private void waiting() {
        if (onTablet()) {
            // The server on this tablet is starting again (it's kept running by ServerService).
            if (waitingSince == 0) waitingSince = System.currentTimeMillis();
            if (System.currentTimeMillis() - waitingSince > 90_000) { waitingSince = 0; startHere(); return; }
        }
        String html = "<html><body style='margin:0;height:100vh;display:flex;align-items:center;justify-content:center;" +
            "background:linear-gradient(135deg,#bfe3ff,#e2ccff);font-family:sans-serif;color:#334;text-align:center'>" +
            "<div><div style='font-size:96px'>&#129302;&#128164;</div><h1 style='font-size:40px'>Waking up Build Buddy&hellip;</h1>" +
            (onTablet() ? "" : "<p style='font-size:20px;opacity:.7'>Grown-ups: start Build Buddy on the computer with <b>./start.sh --tablets</b>.<br>" +
            "Tap the top-right corner 10 times to check the computer's address and key.</p>") + "</div></body></html>";
        web.loadDataWithBaseURL("about:blank", html, "text/html", "utf-8", null);
        web.evaluateJavascript(TABLET_JS, null);
        ui.removeCallbacks(retry);
        ui.postDelayed(retry, 4000);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        boolean ok = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (!ok && !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) && !micHelpShown) {
            // "Don't ask again": Android won't ask any more, so show the grown-up where to turn it on.
            micHelpShown = true;
            ui.post(this::showMicHelp);
        }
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

    private boolean micHelpShown = false;

    private void showMicHelp() {
        showingPage = false;
        unheard = 0;
        pageGen++;
        unpin(); // (it opens the tablet's settings)
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(60, 60, 60, 60);
        box.setBackgroundColor(Color.parseColor("#eef4ff"));
        box.addView(text("\uD83C\uDFA4 Build Buddy needs the microphone to hear the kids.\n\nGrown-ups: tap the button, then Permissions \u2192 Microphone \u2192 Allow. Then come back.", 22));
        Button open = new Button(this);
        open.setText("Open Build Buddy's settings");
        open.setTextSize(22);
        open.setOnClickListener(v -> {
            try {
                startActivity(new android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {}
        });
        box.addView(open);
        Button go = new Button(this);
        go.setText("Back to Build Buddy");
        go.setTextSize(22);
        go.setOnClickListener(v -> { micHelpShown = false; if (onTablet()) startHere(); else showPage(); });
        box.addView(go);
        setContentView(box);
    }

    class Bridge {
        @JavascriptInterface public void close() {
            ui.post(() -> {
                unpin();
                if (onTablet()) ServerService.stop(MainActivity.this); // (Quit: nothing keeps running)
                finish();
            });
        }
        @JavascriptInterface public void settings() { ui.post(() -> showSettings(null)); }

        // Sparky's "tablet voice": the tablet's own speech engine (Amazon's Ivona on a Fire), much
        // more natural than Piper and instant. The page calls speak(); when the line is over this
        // calls the page's window.bbSaid(id).
        @JavascriptInterface public void speak(String id, String text, String voice, float rate, float pitch) {
            ui.post(() -> {
                final int gen = ttsGen;
                withVoice(() -> {
                    if (gen != ttsGen) return;
                    if (voice != null && !voice.isEmpty()) {
                        for (android.speech.tts.Voice v : voices()) if (v.getName().equals(voice)) { tts.setVoice(v); break; }
                    }
                    tts.setSpeechRate(rate > 0 ? rate : 1f);
                    tts.setPitch(pitch > 0 ? pitch : 1f);
                    if (tts.speak(text, android.speech.tts.TextToSpeech.QUEUE_FLUSH, null, id) != android.speech.tts.TextToSpeech.SUCCESS) said(id);
                }, () -> { if (gen == ttsGen) said(id); });
            });
        }
        @JavascriptInterface public void touched() { lastHeard = android.os.SystemClock.uptimeMillis(); armed = true; }
        @JavascriptInterface public void hush() { ui.post(() -> { ttsGen++; if (tts != null) tts.stop(); }); }
        // English voices, as "name|locale|quality" lines, best first, for the grown-up panel.
        @JavascriptInterface public String voiceList() {
            java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
            StringBuilder out = new StringBuilder();
            ui.post(() -> withVoice(() -> {
                java.util.List<android.speech.tts.Voice> list = new java.util.ArrayList<>();
                for (android.speech.tts.Voice v : voices()) {
                    if (v.getLocale().getLanguage().equals("en") && !v.isNetworkConnectionRequired()) list.add(v);
                }
                list.sort((a, b) -> b.getQuality() - a.getQuality());
                for (android.speech.tts.Voice v : list) out.append(v.getName()).append('|').append(v.getLocale()).append('|').append(v.getQuality()).append('\n');
                done.countDown();
            }, done::countDown));
            try { done.await(8, java.util.concurrent.TimeUnit.SECONDS); } catch (InterruptedException ignored) {}
            return out.toString();
        }
    }

    private android.speech.tts.TextToSpeech tts;
    private boolean ttsReady = false;
    private int ttsGen = 0;
    private final java.util.List<Runnable[]> ttsWaiting = new java.util.ArrayList<>();

    private java.util.Set<android.speech.tts.Voice> voices() {
        try { java.util.Set<android.speech.tts.Voice> v = tts.getVoices(); if (v != null) return v; } catch (Exception ignored) {}
        return java.util.Collections.emptySet();
    }

    private void said(String id) {
        ui.post(() -> { if (web != null) web.evaluateJavascript("window.bbSaid && bbSaid(" + org.json.JSONObject.quote(id) + ")", null); });
    }

    // Runs ok once the speech engine is ready (on the UI thread), or failed if there's none.
    private void withVoice(Runnable ok, Runnable failed) {
        if (ttsReady) { ok.run(); return; }
        ttsWaiting.add(new Runnable[]{ok, failed});
        if (tts != null) return;
        android.speech.tts.TextToSpeech.OnInitListener init = status -> ui.post(() -> {
            ttsReady = status == android.speech.tts.TextToSpeech.SUCCESS;
            if (ttsReady) {
                tts.setLanguage(java.util.Locale.US);
                tts.setOnUtteranceProgressListener(new android.speech.tts.UtteranceProgressListener() {
                    @Override public void onStart(String id) {}
                    @Override public void onDone(String id) { said(id); }
                    @Override public void onError(String id) { said(id); }
                    @Override public void onStop(String id, boolean interrupted) { said(id); }
                });
            } else {
                try { tts.shutdown(); } catch (Exception ignored) {}
                tts = null;
            }
            java.util.List<Runnable[]> w = new java.util.ArrayList<>(ttsWaiting);
            ttsWaiting.clear();
            for (Runnable[] r : w) (ttsReady ? r[0] : r[1]).run();
        });
        // Amazon's engine when it's there (a Fire's default engine setting is often empty).
        boolean ivona = false;
        try { getPackageManager().getPackageInfo("com.ivona.tts.oem", 0); ivona = true; } catch (Exception ignored) {}
        tts = ivona ? new android.speech.tts.TextToSpeech(this, init, "com.ivona.tts.oem") : new android.speech.tts.TextToSpeech(this, init);
    }

    // ---- Grown-up setup ------------------------------------------------------------------------

    private void showSettings(String note) {
        showingPage = false;
        unheard = 0;
        pageGen++;
        unpin(); // (a grown-up is here: they may need to leave, e.g. to the Wi-Fi settings)
        // (Full screen, the on-screen keyboard would cover the fields: settings show the bars.)
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
        ui.removeCallbacks(retry);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(60, 40, 60, 40);
        box.setBackgroundColor(Color.parseColor("#eef4ff"));
        TextView title = new TextView(this);
        title.setText("\uD83E\uDD16 Build Buddy - grown-up setup");
        title.setTextSize(28);
        title.setTextColor(Color.parseColor("#222233"));
        box.addView(title);
        if (note != null) box.addView(text(note, 17));
        final boolean here = canRunHere();
        final String[] chosen = {here ? mode : "computer"};
        LinearLayout hereBox = new LinearLayout(this), compBox = new LinearLayout(this);
        hereBox.setOrientation(LinearLayout.VERTICAL);
        compBox.setOrientation(LinearLayout.VERTICAL);
        EditText tok = null;
        if (here) {
            android.widget.RadioGroup g = new android.widget.RadioGroup(this);
            android.widget.RadioButton r1 = new android.widget.RadioButton(this), r2 = new android.widget.RadioButton(this);
            r1.setText("On this tablet - needs only the internet and a Claude subscription");
            r2.setText("With the home computer - it does the work over the Wi-Fi");
            r1.setTextSize(19); r2.setTextSize(19);
            r1.setTextColor(Color.parseColor("#222233")); r2.setTextColor(Color.parseColor("#222233"));
            r1.setId(View.generateViewId()); r2.setId(View.generateViewId());
            g.addView(r1); g.addView(r2);
            g.check("tablet".equals(chosen[0]) ? r1.getId() : r2.getId());
            box.addView(g);
            g.setOnCheckedChangeListener((gr, id) -> {
                chosen[0] = id == r1.getId() ? "tablet" : "computer";
                hereBox.setVisibility("tablet".equals(chosen[0]) ? View.VISIBLE : View.GONE);
                compBox.setVisibility("tablet".equals(chosen[0]) ? View.GONE : View.VISIBLE);
            });
            hereBox.addView(text("Sign-in for Claude: on any computer with Claude Code, run  claude setup-token  and paste the token it shows (it starts with sk-ant-).", 16));
            // (hidden: the kids can reach this screen)
            tok = field(hereBox, "Claude token", token, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            addGeminiSetup(hereBox);
            box.addView(hereBox);
        }
        compBox.addView(text("On the computer, start Build Buddy with  ./start.sh --tablets\nIt prints the computer's address and a key. Type them here.", 16));
        EditText h = field(compBox, "Computer's address (like 192.168.1.20)", host.isEmpty() && isEmulator() ? DEFAULT_HOST_EMULATOR : host, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        EditText p = field(compBox, "Tablet port", String.valueOf(doorPort), InputType.TYPE_CLASS_NUMBER);
        EditText k = field(compBox, "Key", key, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        box.addView(compBox);
        hereBox.setVisibility("tablet".equals(chosen[0]) ? View.VISIBLE : View.GONE);
        compBox.setVisibility("tablet".equals(chosen[0]) ? View.GONE : View.VISIBLE);
        Button go = new Button(this);
        go.setText("Start Build Buddy");
        go.setTextSize(22);
        final EditText tokF = tok;
        go.setOnClickListener(v -> {
            int port;
            try { port = Integer.parseInt(p.getText().toString().trim()); } catch (Exception e) { port = 4322; }
            String newToken = tokF == null ? token : tokF.getText().toString().replaceAll("\\s+", "");
            boolean wasTablet = onTablet();
            prefs.edit()
                .putString("mode", chosen[0])
                .putString("token", newToken)
                .putString("host", h.getText().toString().trim())
                .putInt("port", port)
                .putString("key", k.getText().toString().trim().toLowerCase())
                .apply();
            boolean tokenChanged = !newToken.equals(token);
            loadPrefs();
            if (web != null) web.clearCache(false);
            if (onTablet()) {
                if (token.isEmpty()) { showSettings("Paste the Claude token first."); return; }
                try { if (relay != null) relay.close(); } catch (Exception ignored) {}
                relay = null; // (the server on this tablet answers on that port now)
                if (tokenChanged || !wasTablet) ServerService.stop(this); // (started again with the new sign-in)
                startHere();
            } else {
                if (wasTablet) ServerService.stop(this);
                startRelay();
                showPage();
            }
        });
        box.addView(go, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        android.widget.ScrollView sv = new android.widget.ScrollView(this);
        sv.setFillViewport(true);
        sv.setBackgroundColor(Color.parseColor("#eef4ff"));
        sv.addView(box);
        setContentView(sv);
    }

    // Gemini (optional): Google's agy, signed in with a Google account, as another brain to pick
    // in the grown-up panel. Google shows a code after sign-in; it's pasted here (or picked up from
    // the clipboard when coming back to the app).
    private TextView geminiStatus;
    private EditText geminiCode;
    private boolean geminiWaiting = false;

    private void addGeminiSetup(LinearLayout box) {
        OnTablet t = ServerService.tablet(this);
        box.addView(text("Gemini (optional): sign in with a Google account to also use Gemini models. Pick the brains in the grown-up panel.", 16));
        geminiStatus = text(t.geminiSignedIn() ? "Gemini: signed in \u2714" : "Gemini: not signed in", 17);
        box.addView(geminiStatus);
        Button signIn = new Button(this);
        signIn.setText(t.geminiSignedIn() ? "Sign in to Google again" : "Sign in to Google for Gemini");
        box.addView(signIn);
        geminiCode = field(box, "Code from Google (after signing in)", "", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        Button finish = new Button(this);
        finish.setText("Finish Google sign-in");
        box.addView(finish);
        signIn.setOnClickListener(v -> {
            geminiStatus.setText("Getting Gemini ready (the first time it downloads, a few minutes)…");
            t.startGeminiSignIn(new OnTablet.SignIn() {
                @Override public void url(String url) {
                    ui.post(() -> {
                        geminiWaiting = true;
                        geminiStatus.setText("Sign in on the page that opened, copy the code Google shows, then come back here. (You have about a minute.)");
                        try {
                            startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url)));
                        } catch (Exception e) {
                            geminiStatus.setText("Couldn't open a browser: " + e.getMessage());
                        }
                    });
                }
                @Override public void done(boolean ok, String message) {
                    ui.post(() -> {
                        geminiWaiting = false;
                        if (geminiStatus != null) geminiStatus.setText(ok ? "Gemini: signed in \u2714" : message);
                        if (ok && onTablet() && !token.isEmpty()) ServerService.restart(MainActivity.this);
                    });
                }
            });
        });
        finish.setOnClickListener(v -> {
            String c = geminiCode.getText().toString().trim();
            if (c.isEmpty()) return;
            geminiStatus.setText(t.sendGeminiCode(c) ? "Checking the code…" : "Tap \u201cSign in to Google\u201d first.");
        });
    }

    // Coming back from the browser with Google's code copied: use it straight away.
    private void pickUpGeminiCode() {
        if (!geminiWaiting || geminiCode == null) return;
        try {
            android.content.ClipboardManager cm = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (cm == null || !cm.hasPrimaryClip() || cm.getPrimaryClip().getItemCount() == 0) return;
            CharSequence c = cm.getPrimaryClip().getItemAt(0).getText();
            if (c == null) return;
            String code = c.toString().trim();
            if (code.matches("4/[0-9A-Za-z_\\-]{20,}")) {
                geminiCode.setText(code);
                if (ServerService.tablet(this).sendGeminiCode(code)) geminiStatus.setText("Checking the code…");
            }
        } catch (Exception ignored) {}
    }

    private TextView text(String s, int size) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(Color.parseColor("#444455"));
        t.setPadding(0, 16, 0, 16);
        return t;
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
        // (setSingleLine swaps the transformation back to plain text: a password field shows dots again.)
        if ((type & InputType.TYPE_MASK_VARIATION) == InputType.TYPE_TEXT_VARIATION_PASSWORD)
            e.setTransformationMethod(android.text.method.PasswordTransformationMethod.getInstance());
        box.addView(e, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return e;
    }

    private static boolean isEmulator() {
        String f = Build.FINGERPRINT + Build.HARDWARE + Build.PRODUCT;
        return f.contains("generic") || f.contains("emulator") || f.contains("ranchu") || f.contains("goldfish") || f.contains("cutf") || f.contains("vsoc");
    }

    // ---- Full screen, and keys ----------------------------------------------------------------

    // Pinned while the kids' page shows (Android's screen pinning): a swipe from the bottom edge can
    // show the system's buttons, and Home sits right under the microphone button. Pinned, Home and
    // Overview do nothing; a grown-up leaves with Quit in the grown-up panel, the setup corner, or by
    // holding Back and Overview together.
    // Asked once each time the app starts: Android shows its own "App is pinned" note (OK / No thanks),
    // and a kid who answers No thanks isn't asked again and again.
    private boolean pinAsked = false;

    private void pin() {
        if (!showingPage || isEmulator() || testing() || pinAsked) return;
        pinAsked = true;
        try {
            android.app.ActivityManager am = (android.app.ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am.getLockTaskModeState() == android.app.ActivityManager.LOCK_TASK_MODE_NONE) startLockTask();
        } catch (Exception ignored) {}
    }

    // (For trying the app out over USB: `adb shell setprop debug.buildbuddy.nopin 1` - gone after a
    // restart - keeps it unpinned, since leaving pinning locks the tablet, e.g. when an update installs.)
    private static boolean testing() {
        try {
            return "1".equals(Class.forName("android.os.SystemProperties").getMethod("get", String.class).invoke(null, "debug.buildbuddy.nopin"));
        } catch (Exception e) {
            return false;
        }
    }

    private void unpin() {
        try { stopLockTask(); } catch (Exception ignored) {}
    }

    // Android's own buttons (back, home, overview) sit right over the microphone. They come back on a
    // swipe from the edge - and on Fire tablets also after a dialog, a toast, the "App is pinned"
    // note or the keyboard, without always going away again. Whenever they show while a creation is
    // up, they're put away again 2 s later (time enough for a grown-up's tap on one).
    private boolean barsWatched = false;
    private final Runnable rehide = () -> { if (showingPage && hasWindowFocus()) hideBars(); };

    private void hideBars() {
        if (!barsWatched) {
            barsWatched = true;
            getWindow().getDecorView().setOnSystemUiVisibilityChangeListener(v -> {
                ui.removeCallbacks(rehide);
                if (showingPage && (v & View.SYSTEM_UI_FLAG_HIDE_NAVIGATION) == 0) ui.postDelayed(rehide, 2000);
            });
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    }

    @Override
    public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        if (showingPage) {
            if (focus) hideBars();
            ui.removeCallbacks(rehide);
            ui.postDelayed(rehide, focus ? 600 : 2000); // (and again once whatever took focus has gone)
        }
    }

    // Back closes whatever is open over the creation (Escape on the computer), never the app.
    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK) {
            if (showingPage && web != null) {
                web.evaluateJavascript("['keydown','keyup'].forEach(function(k){document.dispatchEvent(new KeyboardEvent(k,{code:'Escape',key:'Escape',bubbles:true}))})", null);
            } else if (onTablet() ? !token.isEmpty() : !host.isEmpty() && !key.isEmpty()) {
                if (onTablet()) startHere(); else showPage();
            }
            return true;
        }
        return super.onKeyDown(code, e);
    }

    // Left in the background (the Home button, the tablet put away): after a while the server on this
    // tablet stops, so it doesn't use the battery; it starts again when the app is opened.
    private final Runnable idleStop = () -> { if (onTablet()) ServerService.stop(this); };

    @Override
    protected void onStop() {
        super.onStop();
        if (onTablet() && !isChangingConfigurations()) ui.postDelayed(idleStop, 20 * 60 * 1000L);
    }

    @Override
    protected void onStart() {
        super.onStart();
        ui.removeCallbacks(idleStop);
        // (Asking the server is a network call: Android stops an app that makes one on this thread.)
        if (onTablet() && !token.isEmpty() && !starting && showingPage) {
            OnTablet t = ServerService.tablet(this);
            new Thread(() -> { if (!t.answering()) ui.post(() -> { if (!starting && showingPage) startHere(); }); }, "check-server").start();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        resumed = false;
        unheard = 0;
        pageGen++;
        if (web != null) {
            // The page lets go of the microphone while the app is away (an always-open microphone in the
            // background once crashed the tablet's audio), and opens it again on the way back.
            web.evaluateJavascript("window.bbAway && bbAway(true)", null);
            web.onPause();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        ui.postDelayed(this::pickUpGeminiCode, 300);
        if (reloadOnResume || (showingPage && web == null && !starting)) {
            reloadOnResume = false;
            if (showingPage) { showPage(); return; }
        }
        if (web != null) {
            web.onResume();
            web.evaluateJavascript("window.bbAway && bbAway(false)", null);
        }
        if (showingPage) { hideBars(); pin(); }
    }

    @Override
    protected void onDestroy() {
        try { if (relay != null) relay.close(); } catch (Exception ignored) {}
        if (web != null) web.destroy();
        if (tts != null) tts.shutdown();
        super.onDestroy();
    }
}
