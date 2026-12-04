package app.buildbuddy;

// Build Buddy running on the tablet itself, with no computer: the app's assets carry a tiny Linux
// (run by proot), Node, the Build Buddy server and its speech engines; Claude Code is Anthropic's
// own release, downloaded on first start. The server is kept running, and started again if it
// ever stops.
//   files/rt/    the runtime from the app's assets: replaced as a whole when the app is updated
//   files/keep/  what must survive updates, shown inside the runtime by proot: data/ (the kids'
//                creations) at /bb/data, claude/ and agy/ (downloads) at /opt/claude and /opt/agy,
//                home/ (sign-ins, settings) at /home, config.json (grown-up panel settings)

import android.content.Context;
import android.content.res.AssetManager;
import android.system.Os;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

class OnTablet {
    interface Progress { void say(String what); }

    static final int PORT = 4321;
    private static final String CLAUDE_PKG = "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64";

    private final Context ctx;
    private final String runtimeVersion;
    final File rt, root, bin, log, keep;
    private volatile Process server;
    private volatile boolean keepRunning;
    private volatile String token = "";
    private Thread keeper;

    OnTablet(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        rt = new File(this.ctx.getFilesDir(), "rt");
        root = new File(rt, "root");
        runtimeVersion = assetText("runtime.version").trim();
        bin = new File(rt, "bin");
        keep = new File(this.ctx.getFilesDir(), "keep");
        log = new File(this.ctx.getFilesDir(), "server.log");
        token = prefs().getString("token", "");
    }

    // Only this app's web view may use the server: other apps on the tablet can reach 127.0.0.1 too,
    // so the page carries a secret cookie the server checks (server/main.mjs).
    String secret() {
        String k = prefs().getString("secret", "");
        if (k.isEmpty()) {
            byte[] b = new byte[24];
            new java.security.SecureRandom().nextBytes(b);
            k = android.util.Base64.encodeToString(b, android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING);
            prefs().edit().putString("secret", k).commit();
        }
        return k;
    }

    private android.content.SharedPreferences prefs() { return ctx.getSharedPreferences("buildbuddy", Context.MODE_PRIVATE); }

    boolean hasRuntime() { return !runtimeVersion.isEmpty(); }

    private String assetText(String name) {
        try (InputStream in = ctx.getAssets().open(name)) {
            byte[] b = new byte[256];
            int n = in.read(b);
            return n > 0 ? new String(b, 0, n, "UTF-8") : "";
        } catch (IOException e) {
            return "";
        }
    }

    static boolean supported() {
        for (String abi : android.os.Build.SUPPORTED_ABIS) if ("arm64-v8a".equals(abi)) return true;
        return false;
    }

    boolean installed() { return new File(rt, ".runtime-" + runtimeVersion).exists() && claudeBin().canExecute(); }
    File claudeBin() { return new File(keep, "claude/claude"); }

    // ---- Installing (first start, and after an app update) ------------------------------------

    private final Object installing = new Object();

    void install(Progress p) throws IOException {
        synchronized (installing) {
            keep.mkdirs();
            migrateOldLayout();
            // (an update that was interrupted, or an old runtime that couldn't be removed last time)
            deleteTree(new File(ctx.getFilesDir(), "rt.old"));
            File mark = new File(rt, ".runtime-" + runtimeVersion);
            if (!mark.exists()) {
                p.say("Unpacking Build Buddy (a few minutes, only the first time)…");
                long need = 2_000_000_000L;
                if (ctx.getFilesDir().getUsableSpace() < need) throw new IOException("the tablet needs about 2 GB free (it has " + (ctx.getFilesDir().getUsableSpace() >> 20) + " MB)");
                // Unpacked beside the old one, then swapped in: an interrupted unpack just starts again.
                File fresh = new File(ctx.getFilesDir(), "rt.new"), old = new File(ctx.getFilesDir(), "rt.old");
                deleteTree(fresh);
                deleteTree(old);
                fresh.mkdirs();
                try (InputStream in = new GZIPInputStream(new BufferedInputStream(ctx.getAssets().open("runtime.tar.gz"), 1 << 16), 1 << 16)) {
                    untar(in, fresh, p, "Unpacking Build Buddy");
                }
                new File(fresh, "root/tmp").mkdirs();
                new FileOutputStream(new File(fresh, ".runtime-" + runtimeVersion)).close();
                if (rt.exists() && !rt.renameTo(old)) throw new IOException("can't replace the old Build Buddy");
                if (!fresh.renameTo(rt)) throw new IOException("can't put Build Buddy in place");
                deleteTree(old);
            }
            for (String d : new String[]{"data", "claude", "agy", "home"}) new File(keep, d).mkdirs();
            File cfg = new File(keep, "config.json");
            if (!cfg.exists()) copy(new File(root, "opt/kidbuild/config.json"), cfg); // (the tablet's settings to start with)
            if (!claudeBin().canExecute()) downloadClaude(p);
        }
    }

    // Before keep/ existed, everything lived inside the runtime folder.
    private void migrateOldLayout() {
        String[][] moves = {{"rt/root/bb/data", "keep/data"}, {"rt/root/opt/claude", "keep/claude"}, {"rt/root/opt/agy", "keep/agy"}, {"rt/root/home", "keep/home"}};
        for (String[] m : moves) {
            File from = new File(ctx.getFilesDir(), m[0]), to = new File(ctx.getFilesDir(), m[1]);
            if (from.isDirectory() && !isSymlinkQuiet(from)) {
                String[] in = to.list();
                if (in == null || in.length == 0) { deleteTree(to); from.renameTo(to); }
            }
        }
        File oldLog = new File(rt, "server.log");
        if (oldLog.exists()) oldLog.delete();
    }

    private static boolean isSymlinkQuiet(File f) {
        try { return isSymlink(f); } catch (IOException e) { return false; }
    }

    private void downloadClaude(Progress p) throws IOException {
        p.say("Downloading Claude Code from Anthropic…");
        String meta = readUrl(CLAUDE_PKG + "/latest");
        Matcher m = Pattern.compile("\"tarball\"\\s*:\\s*\"(https://registry\\.npmjs\\.org/[^\"]+)\"").matcher(meta);
        Matcher sum = Pattern.compile("\"integrity\"\\s*:\\s*\"sha512-([^\"]+)\"").matcher(meta);
        if (!m.find() || !sum.find()) throw new IOException("no Claude Code release found");
        File dir = new File(keep, "claude");
        File part = new File(keep, "claude.part");
        deleteTree(part);
        part.mkdirs();
        File tgz = new File(part, "claude.tgz");
        HttpURLConnection c = open(m.group(1));
        java.security.MessageDigest md;
        try { md = java.security.MessageDigest.getInstance("SHA-512"); } catch (Exception e) { throw new IOException(e); }
        try (InputStream in = new CountingStream(c.getInputStream(), c.getContentLengthLong(), p, "Downloading Claude Code");
             OutputStream o = new FileOutputStream(tgz)) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) { md.update(buf, 0, n); o.write(buf, 0, n); }
        }
        // npm's own checksum of the package: a broken or tampered download isn't used.
        if (!android.util.Base64.encodeToString(md.digest(), android.util.Base64.NO_WRAP).equals(sum.group(1))) {
            deleteTree(part);
            throw new IOException("the Claude Code download didn't check out - try again");
        }
        p.say("Unpacking Claude Code…");
        try (InputStream in = new GZIPInputStream(new BufferedInputStream(new java.io.FileInputStream(tgz), 1 << 16), 1 << 16)) {
            untar(in, part, null, null);
        }
        tgz.delete();
        File exe = new File(part, "package/claude");
        if (!exe.isFile() || exe.length() < 10_000_000) throw new IOException("the Claude Code download was incomplete");
        exe.setExecutable(true, false);
        deleteTree(dir);
        if (!new File(part, "package").renameTo(dir)) throw new IOException("can't put Claude Code in place");
        deleteTree(part);
    }

    // ---- Running ------------------------------------------------------------------------------

    // The Claude sign-in is kept in the app's settings, so a server Android starts again by itself
    // (after it was stopped to free memory) still has it. A new token starts the server afresh.
    void setToken(String t) {
        String n = t == null ? "" : t.trim();
        if (n.equals(token)) return;
        token = n;
        prefs().edit().putString("token", n).apply();
        if (keepRunning) { stop(); start(); }
    }

    private int generation = 0;

    // Keeps the server running: started again at once if it ran a while, with growing pauses if it
    // keeps failing. Each start/stop begins a new generation; an older keeper just ends.
    synchronized void start() {
        if (keepRunning && keeper != null && keeper.isAlive()) return;
        keepRunning = true;
        final int gen = ++generation;
        keeper = new Thread(() -> {
            long backoff = 1000;
            while (alive(gen)) {
                long began = System.currentTimeMillis();
                try {
                    Process pr = launch();
                    synchronized (this) {
                        if (!alive(gen)) { pr.destroy(); break; }
                        server = pr;
                    }
                    pr.waitFor();
                } catch (InterruptedException e) {
                    break;
                } catch (Exception e) {
                    appendLog("could not start: " + e);
                }
                if (!alive(gen)) break;
                backoff = System.currentTimeMillis() - began > 60_000 ? 1000 : Math.min(backoff * 2, 30_000);
                try { Thread.sleep(backoff); } catch (InterruptedException e) { break; }
            }
        }, "buildbuddy-server");
        keeper.setDaemon(true);
        keeper.start();
    }

    private synchronized boolean alive(int gen) { return keepRunning && gen == generation; }

    synchronized void stop() {
        keepRunning = false;
        generation++;
        Process p = server;
        server = null;
        if (p != null) {
            p.destroy(); // (proot --kill-on-exit takes Node, Claude and the speech engines with it)
            new Thread(() -> {
                try { if (!p.waitFor(4, java.util.concurrent.TimeUnit.SECONDS)) p.destroyForcibly(); } catch (InterruptedException ignored) {}
            }, "stop-server").start();
        }
        if (keeper != null) keeper.interrupt();
        keeper = null;
    }

    boolean answering() {
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress("127.0.0.1", PORT), 500);
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    // Anything left running from an earlier server (if the app was killed hard, its children can
    // outlive it): stopped before a new one starts, so they don't hold the port or the memory.
    private void killLeftovers() {
        int me = android.os.Process.myPid(), uid = android.os.Process.myUid();
        File[] procs = new File("/proc").listFiles();
        if (procs == null) return;
        for (File d : procs) {
            int pid;
            try { pid = Integer.parseInt(d.getName()); } catch (NumberFormatException e) { continue; }
            if (pid == me) continue;
            try {
                if (Os.stat(d.getPath()).st_uid != uid) continue;
                String cmd = new String(java.nio.file.Files.readAllBytes(new File(d, "cmdline").toPath()), "UTF-8");
                if (cmd.startsWith("app.buildbuddy")) continue; // (this app's own processes)
                android.os.Process.killProcess(pid);
            } catch (Exception ignored) {}
        }
    }

    private Process launch() throws IOException {
        if (server == null) killLeftovers();
        ProcessBuilder pb = inRuntime("/opt/kidbuild", "/opt/node/bin/node", "/opt/kidbuild/server/main.mjs", "--no-browser");
        Map<String, String> env = pb.environment();
        env.put("KIDBUILD_DATA", "/bb/data");
        env.put("KIDBUILD_ON_TABLET", "1");
        env.put("KIDBUILD_SECRET", secret());
        if (!token.isEmpty()) env.put("CLAUDE_CODE_OAUTH_TOKEN", token);
        pb.redirectErrorStream(true);
        rotateLog();
        pb.redirectOutput(ProcessBuilder.Redirect.appendTo(log));
        appendLog("---- starting " + new java.util.Date());
        return pb.start();
    }

    // A command run inside the tablet's little Linux (proot), with what it needs to reach the internet.
    ProcessBuilder inRuntime(String cwd, String... command) {
        List<String> cmd = new ArrayList<>();
        cmd.add(new File(bin, "proot").getAbsolutePath());
        cmd.add("--kill-on-exit");
        cmd.add("-r"); cmd.add(root.getAbsolutePath());
        for (String b : new String[]{"/dev", "/proc", "/sys", "/system", "/apex", "/linkerconfig", "/vendor"}) {
            if (new File(b).exists()) { cmd.add("-b"); cmd.add(b); }
        }
        cmd.add("-b"); cmd.add("/system/bin/sh:/bin/sh");
        String k = keep.getAbsolutePath();
        cmd.add("-b"); cmd.add(k + "/data:/bb/data");
        cmd.add("-b"); cmd.add(k + "/claude:/opt/claude");
        cmd.add("-b"); cmd.add(k + "/agy:/opt/agy");
        cmd.add("-b"); cmd.add(k + "/home:/home");
        cmd.add("-b"); cmd.add(k + "/config.json:/opt/kidbuild/config.json");
        cmd.add("-w"); cmd.add(cwd);
        for (String c : command) cmd.add(c);
        writeResolvConf();
        ProcessBuilder pb = new ProcessBuilder(cmd);
        Map<String, String> env = pb.environment();
        env.put("LD_LIBRARY_PATH", bin.getAbsolutePath());
        env.put("PROOT_LOADER", new File(bin, "loader").getAbsolutePath());
        env.put("PROOT_TMP_DIR", new File(root, "tmp").getAbsolutePath());
        env.put("HOME", "/home");
        env.put("TMPDIR", "/tmp");
        env.put("PATH", "/opt/claude:/opt/agy:/opt/node/bin:/usr/bin:/bin:/system/bin");
        env.put("SHELL", "/bin/sh");
        env.put("LANG", "C.UTF-8");
        env.put("NODE_EXTRA_CA_CERTS", "/etc/ca-certificates.crt");
        env.put("SSL_CERT_FILE", "/etc/ca-certificates.crt");
        env.put("DISABLE_AUTOUPDATER", "1");
        env.put("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
        // The tablet's proxy, if the Wi-Fi has one (Linux programs don't see Android's own setting).
        String ph = System.getProperty("https.proxyHost", System.getProperty("http.proxyHost", ""));
        String pp = System.getProperty("https.proxyPort", System.getProperty("http.proxyPort", ""));
        if (!ph.isEmpty()) {
            String proxy = "http://" + ph + (pp.isEmpty() ? "" : ":" + pp);
            env.put("HTTPS_PROXY", proxy); env.put("https_proxy", proxy);
            env.put("HTTP_PROXY", proxy); env.put("http_proxy", proxy);
            env.put("NO_PROXY", "127.0.0.1,localhost"); env.put("no_proxy", "127.0.0.1,localhost");
        }
        return pb;
    }

    // ---- Gemini (Google's agy CLI), optional -------------------------------------------------

    private static final String AGY_MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json";

    File agyBin() { return new File(keep, "agy/agy"); }

    boolean geminiSignedIn() { return new File(keep, "home/.gemini/jetski-standalone-oauth-token").length() > 0 || new File(keep, "home/.buildbuddy-gemini-ok").exists(); }

    synchronized void downloadAgy(Progress p) throws IOException {
        if (agyBin().canExecute()) return;
        p.say("Downloading Gemini (agy) from Google…");
        String meta = readUrl(AGY_MANIFEST);
        Matcher u = Pattern.compile("\"url\"\\s*:\\s*\"([^\"]+)\"").matcher(meta);
        Matcher h = Pattern.compile("\"sha512\"\\s*:\\s*\"([0-9a-f]+)\"").matcher(meta);
        if (!u.find() || !h.find()) throw new IOException("no Gemini release found");
        File part = new File(keep, "agy.part");
        deleteTree(part);
        part.mkdirs();
        File tgz = new File(part, "agy.tar.gz");
        HttpURLConnection c = open(u.group(1));
        java.security.MessageDigest md;
        try { md = java.security.MessageDigest.getInstance("SHA-512"); } catch (Exception e) { throw new IOException(e); }
        try (InputStream in = new CountingStream(c.getInputStream(), c.getContentLengthLong(), p, "Downloading Gemini");
             OutputStream o = new FileOutputStream(tgz)) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) { md.update(buf, 0, n); o.write(buf, 0, n); }
        }
        StringBuilder hex = new StringBuilder();
        for (byte x : md.digest()) hex.append(String.format("%02x", x));
        if (!hex.toString().equals(h.group(1))) throw new IOException("the Gemini download didn't check out");
        try (InputStream in = new GZIPInputStream(new java.io.FileInputStream(tgz), 1 << 16)) { untar(in, part, null, null); }
        tgz.delete();
        File exe = new File(part, "antigravity");
        if (!exe.isFile()) { File[] fs = part.listFiles(); if (fs != null) for (File f : fs) if (f.isFile() && f.length() > 10_000_000) exe = f; }
        if (!exe.isFile()) throw new IOException("the Gemini download was incomplete");
        File dir = new File(keep, "agy");
        deleteTree(dir);
        dir.mkdirs();
        if (!exe.renameTo(agyBin())) throw new IOException("can't put Gemini in place");
        agyBin().setExecutable(true, false);
        deleteTree(part);
    }

    // Google sign-in for agy: it prints a web address to open, then reads the code Google shows.
    interface SignIn { void url(String url); void done(boolean ok, String message); }
    private volatile Process signIn;

    void startGeminiSignIn(SignIn cb) {
        new Thread(() -> {
            try {
                downloadAgy(what -> {});
                cancelGeminiSignIn();
                // (in a terminal of its own - with its input from a pipe, agy won't offer to sign in)
                ProcessBuilder pb = inRuntime("/home", "/usr/bin/script", "-qfec", "/opt/agy/agy -p 'Reply with just the word ok.'", "/dev/null");
                pb.environment().put("TERM", "dumb");
                pb.redirectErrorStream(true);
                Process pr = pb.start();
                signIn = pr;
                java.io.BufferedReader r = new java.io.BufferedReader(new java.io.InputStreamReader(pr.getInputStream(), "UTF-8"));
                String line;
                StringBuilder all = new StringBuilder();
                boolean sent = false;
                while ((line = r.readLine()) != null) {
                    all.append(line).append('\n');
                    String t = line.replaceAll("\u001B\\[[0-9;?]*[A-Za-z]", "").trim();
                    if (!sent && t.startsWith("https://accounts.google.com/")) { sent = true; cb.url(t); }
                }
                int code = pr.waitFor();
                signIn = null;
                // (agy keeps its sign-in itself; this mark only tells the setup screen it worked)
                boolean ok = code == 0;
                if (ok) new FileOutputStream(new File(keep, "home/.buildbuddy-gemini-ok")).close();
                appendLog("gemini sign-in exit " + code + ": " + all.toString().replaceAll("https://\\S+", "<url>"));
                cb.done(ok, ok ? "Gemini is signed in." : all.toString().contains("timed out") ? "That took too long - tap Sign in again." : "Gemini sign-in didn't finish.");
            } catch (Exception e) {
                cb.done(false, "Gemini sign-in failed: " + e.getMessage());
            }
        }, "gemini-sign-in").start();
    }

    boolean sendGeminiCode(String code) {
        Process p = signIn;
        if (p == null) return false;
        try {
            OutputStream o = p.getOutputStream();
            o.write((code.trim() + "\n").getBytes("UTF-8"));
            o.flush();
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    void cancelGeminiSignIn() {
        Process p = signIn;
        if (p != null) p.destroy();
        signIn = null;
    }

    // Linux programs ask the DNS servers in /etc/resolv.conf; Android keeps its own list, so it's
    // written there before each start (with public ones after, in case).
    void writeResolvConf() {
        StringBuilder b = new StringBuilder();
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            android.net.Network n = cm.getActiveNetwork();
            android.net.LinkProperties lp = n == null ? null : cm.getLinkProperties(n);
            if (lp != null) for (java.net.InetAddress a : lp.getDnsServers()) {
                if (a instanceof java.net.Inet4Address) b.append("nameserver ").append(a.getHostAddress()).append('\n');
            }
        } catch (Exception ignored) {}
        b.append("nameserver 1.1.1.1\nnameserver 8.8.8.8\noptions timeout:3 attempts:2\n");
        try (FileOutputStream o = new FileOutputStream(new File(root, "etc/resolv.conf"))) { o.write(b.toString().getBytes("UTF-8")); } catch (IOException ignored) {}
    }

    private void rotateLog() {
        if (log.length() > 2_000_000) {
            File old = new File(ctx.getFilesDir(), "server.log.1");
            old.delete();
            log.renameTo(old);
        }
    }

    void appendLog(String line) {
        try (FileOutputStream o = new FileOutputStream(log, true)) { o.write((line + "\n").getBytes("UTF-8")); } catch (IOException ignored) {}
    }

    String logTail(int bytes) {
        try (java.io.RandomAccessFile f = new java.io.RandomAccessFile(log, "r")) {
            long start = Math.max(0, f.length() - bytes);
            f.seek(start);
            byte[] b = new byte[(int) (f.length() - start)];
            f.readFully(b);
            return new String(b, "UTF-8");
        } catch (IOException e) {
            return "";
        }
    }

    // ---- Small helpers ------------------------------------------------------------------------

    private static HttpURLConnection open(String url) throws IOException {
        for (int hops = 0; hops < 5; hops++) {
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(20_000);
            c.setReadTimeout(60_000);
            c.setInstanceFollowRedirects(true);
            int code = c.getResponseCode();
            if (code / 100 == 3 && c.getHeaderField("Location") != null) { url = c.getHeaderField("Location"); continue; }
            if (code != 200) throw new IOException("HTTP " + code + " from " + url);
            return c;
        }
        throw new IOException("too many redirects");
    }

    private static String readUrl(String url) throws IOException {
        try (InputStream in = open(url).getInputStream()) {
            java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            return b.toString("UTF-8");
        }
    }

    static void deleteTree(File f) {
        if (f == null) return;
        if (java.nio.file.Files.isSymbolicLink(f.toPath())) { f.delete(); return; } // (even one pointing nowhere)
        if (!f.exists()) return;
        if (f.isDirectory()) f.setWritable(true, true);
        // (symlinks are deleted, not followed)
        try {
            if (f.isDirectory() && !isSymlink(f)) {
                File[] kids = f.listFiles();
                if (kids != null) for (File k : kids) deleteTree(k);
            }
        } catch (IOException ignored) {}
        f.delete();
    }

    private static boolean isSymlink(File f) throws IOException {
        return java.nio.file.Files.isSymbolicLink(f.toPath());
    }

    // A small reader for (GNU) tar: files, folders, symlinks, hard links, long names, modes.
    static void untar(InputStream in, File dest, Progress p, String label) throws IOException {
        byte[] h = new byte[512];
        String longName = null, longLink = null;
        long count = 0;
        String destPath = dest.getCanonicalPath();
        while (true) {
            if (!readFully(in, h)) break;
            if (allZero(h)) break;
            String name = longName != null ? longName : str(h, 0, 100);
            String prefix = str(h, 345, 155);
            if (longName == null && !prefix.isEmpty()) name = prefix + "/" + name;
            String link = longLink != null ? longLink : str(h, 157, 100);
            longName = null; longLink = null;
            int mode = (int) octal(h, 100, 8);
            long size = octal(h, 124, 12);
            char type = (char) h[156];
            if (type == 'L' || type == 'K') {
                byte[] b = new byte[(int) size];
                readFully(in, b);
                skip(in, pad(size));
                String s = new String(b, "UTF-8");
                int z = s.indexOf(0);
                if (z >= 0) s = s.substring(0, z);
                if (type == 'L') longName = s; else longLink = s;
                continue;
            }
            if (type == 'x' || type == 'g') { skip(in, size + pad(size)); continue; }
            while (name.startsWith("./")) name = name.substring(2);
            if (name.isEmpty() || name.equals(".")) { skip(in, size + pad(size)); continue; }
            File out = new File(dest, name);
            if (!out.getCanonicalPath().startsWith(destPath) && !isUnder(out, dest)) throw new IOException("bad path in archive: " + name);
            if (type == '5') {
                out.mkdirs();
                chmod(out, mode);
            } else if (type == '2') {
                out.getParentFile().mkdirs();
                out.delete();
                try { Os.symlink(link, out.getAbsolutePath()); } catch (Exception e) { throw new IOException("symlink " + name + ": " + e); }
            } else if (type == '1') {
                out.getParentFile().mkdirs();
                out.delete();
                File target = new File(dest, link);
                try { Os.link(target.getAbsolutePath(), out.getAbsolutePath()); } catch (Exception e) { copy(target, out); }
            } else if (type == '0' || type == 0 || type == '7') {
                out.getParentFile().mkdirs();
                try (OutputStream o = new FileOutputStream(out)) {
                    byte[] buf = new byte[1 << 16];
                    long left = size;
                    while (left > 0) {
                        int n = in.read(buf, 0, (int) Math.min(buf.length, left));
                        if (n < 0) throw new IOException("archive ended early");
                        o.write(buf, 0, n);
                        left -= n;
                    }
                }
                skip(in, pad(size));
                chmod(out, mode);
                if (p != null && ++count % 200 == 0) p.say(label + "… (" + count + " files)");
            } else {
                skip(in, size + pad(size));
            }
        }
    }

    private static boolean isUnder(File f, File dir) {
        String a = f.getAbsolutePath(), d = dir.getAbsolutePath();
        return a.startsWith(d + "/") && !a.contains("/../");
    }

    private static void copy(File from, File to) throws IOException {
        try (InputStream i = new java.io.FileInputStream(from); OutputStream o = new FileOutputStream(to)) {
            byte[] b = new byte[1 << 16];
            int n;
            while ((n = i.read(b)) > 0) o.write(b, 0, n);
        }
        to.setExecutable(from.canExecute(), false);
    }

    private static void chmod(File f, int mode) {
        try { Os.chmod(f.getAbsolutePath(), mode & 0777); } catch (Exception ignored) {}
    }

    private static long pad(long size) { return (512 - size % 512) % 512; }

    private static boolean readFully(InputStream in, byte[] b) throws IOException {
        int off = 0;
        while (off < b.length) {
            int n = in.read(b, off, b.length - off);
            if (n < 0) { if (off == 0) return false; throw new IOException("archive ended early"); }
            off += n;
        }
        return true;
    }

    private static void skip(InputStream in, long n) throws IOException {
        byte[] b = new byte[8192];
        while (n > 0) {
            int r = in.read(b, 0, (int) Math.min(b.length, n));
            if (r < 0) throw new IOException("archive ended early");
            n -= r;
        }
    }

    private static boolean allZero(byte[] b) { for (byte x : b) if (x != 0) return false; return true; }

    private static String str(byte[] b, int off, int len) throws IOException {
        int end = off;
        while (end < off + len && b[end] != 0) end++;
        return new String(b, off, end - off, "UTF-8");
    }

    private static long octal(byte[] b, int off, int len) {
        if ((b[off] & 0x80) != 0) { // (GNU base-256 for big sizes)
            long v = b[off] & 0x7f;
            for (int i = 1; i < len; i++) v = (v << 8) | (b[off + i] & 0xff);
            return v;
        }
        long v = 0;
        for (int i = off; i < off + len; i++) {
            int c = b[i];
            if (c == ' ' || c == 0) { if (v > 0 || i > off) { if (c == 0) break; else continue; } continue; }
            if (c < '0' || c > '7') break;
            v = v * 8 + (c - '0');
        }
        return v;
    }

    static class CountingStream extends java.io.FilterInputStream {
        private final long total;
        private final Progress p;
        private final String label;
        private long seen, lastSaid;

        CountingStream(InputStream in, long total, Progress p, String label) {
            super(in);
            this.total = total;
            this.p = p;
            this.label = label;
        }

        @Override public int read() throws IOException { int c = super.read(); if (c >= 0) note(1); return c; }
        @Override public int read(byte[] b, int off, int len) throws IOException { int n = super.read(b, off, len); if (n > 0) note(n); return n; }

        private void note(long n) {
            seen += n;
            if (seen - lastSaid > 2_000_000) {
                lastSaid = seen;
                p.say(label + "… " + (total > 0 ? (seen * 100 / total) + "%" : (seen >> 20) + " MB"));
            }
        }
    }
}
