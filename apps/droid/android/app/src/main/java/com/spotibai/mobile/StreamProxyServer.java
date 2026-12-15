package com.spotibai.mobile;

import android.content.ContentResolver;
import android.content.Context;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Loopback HTTP server that proxies audio streams for the WebView player.
 *
 * <p>The WebView builds {@code http://127.0.0.1:<port>/api/audio/stream?...} URLs. When a stream is
 * not cached, this server asks the page's mobile engine to resolve the real upstream URL (via
 * {@link StreamResolver}), then proxies the upstream request byte-for-byte, honouring Range
 * requests, CORS, and retrying once with {@code refresh=1} when an upstream URL has expired.
 * HLS playlists are assembled into a single cached m4a file first.</p>
 */
public class StreamProxyServer {

    public static final String TAG = "SpotibaiStreamProxy";
    private static final String DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
    private static final long STREAM_TTL_MS = 15L * 60L * 1000L;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final String EXPOSE_HEADERS =
            "Content-Length, Content-Range, Accept-Ranges, X-Audio-Codec, X-Audio-Bitrate, "
                    + "X-Audio-Sample-Rate, X-Audio-Itag, X-Audio-Loudness-Db";

    /** Resolves an upstream stream for the given query params (blocks while the page works). */
    public interface StreamResolver {
        ResolvedStream resolve(Map<String, String> params) throws ResolveException;
    }

    /** Error carrying an API-style code back to the audio element. */
    public static class ResolveException extends Exception {

        public final String code;

        public ResolveException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    /** A resolved upstream stream (mirrors the JS `ProxyResolvedStream`). */
    public static class ResolvedStream {

        public String url;
        public String userAgent;
        public final Map<String, String> headers = new HashMap<>();
        public String contentType = "audio/webm";
        public String codec;
        public Integer bitrateKbps;
        public Integer sampleRate;
        public Integer itag;
        public Double loudnessDb;
        public Long contentLength;
        public boolean isHls;
        public long expiresAt;

        public static ResolvedStream fromJson(JSONObject o) {
            ResolvedStream s = new ResolvedStream();
            s.url = o.optString("url", null);
            s.userAgent = o.optString("userAgent", null);
            JSONObject headers = o.optJSONObject("headers");
            if (headers != null) {
                java.util.Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    String value = headers.optString(key, null);
                    if (value != null) s.headers.put(key, value);
                }
            }
            s.contentType = o.optString("contentType", "audio/webm");
            s.codec = o.isNull("codec") ? null : o.optString("codec", null);
            s.bitrateKbps = o.isNull("bitrateKbps") ? null : o.optInt("bitrateKbps");
            s.sampleRate = o.isNull("sampleRate") ? null : o.optInt("sampleRate");
            s.itag = o.isNull("itag") ? null : o.optInt("itag");
            s.loudnessDb = o.isNull("loudnessDb") ? null : o.optDouble("loudnessDb");
            s.contentLength = o.isNull("contentLength") ? null : o.optLong("contentLength");
            s.isHls = o.optBoolean("isHls", false);
            s.expiresAt = o.isNull("expiresAt") ? 0L : o.optLong("expiresAt");
            return s;
        }
    }

    private static final class Request {

        String method;
        String path;
        final Map<String, String> headers = new HashMap<>();
        byte[] body = new byte[0];
    }

    private static final class CachedStream {

        final ResolvedStream stream;

        CachedStream(ResolvedStream stream) {
            this.stream = stream;
        }
    }

    private final ServerSocket serverSocket;
    private final ExecutorService executor;
    private final StreamResolver resolver;
    private final File cacheDir;
    private final Context appContext;
    private final Map<String, CachedStream> streamCache = new ConcurrentHashMap<>();
    private final Map<String, File> hlsCache = new ConcurrentHashMap<>();
    private volatile boolean running = true;

    public StreamProxyServer(StreamResolver resolver, File cacheDir, Context context) throws IOException {
        this.resolver = resolver;
        this.cacheDir = cacheDir;
        this.appContext = context == null ? null : context.getApplicationContext();
        if (!cacheDir.exists()) cacheDir.mkdirs();
        this.serverSocket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        this.executor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "spotibai-stream-proxy");
            t.setDaemon(true);
            return t;
        });
        Thread acceptThread = new Thread(this::acceptLoop, "spotibai-stream-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public int getPort() {
        return serverSocket.getLocalPort();
    }

    public String getBaseUrl() {
        return "http://127.0.0.1:" + getPort();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket socket = serverSocket.accept();
                executor.execute(() -> handle(socket));
            } catch (IOException e) {
                if (running) {
                    // keep accepting; transient errors are expected on app teardown
                }
            }
        }
    }

    public void close() {
        running = false;
        try {
            serverSocket.close();
        } catch (IOException ignored) {}
        executor.shutdownNow();
    }

    private void handle(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(READ_TIMEOUT_MS);
            InputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = new BufferedOutputStream(s.getOutputStream(), 64 * 1024);

            Request req = readRequest(in);
            if (req == null) return;

            if (!"GET".equals(req.method) && !"HEAD".equals(req.method) && !"POST".equals(req.method) && !"OPTIONS".equals(req.method)) {
                writeError(out, 405, "METHOD_NOT_ALLOWED", "Method not allowed");
                return;
            }

            URI uri = new URI(req.path);

            if ("OPTIONS".equals(req.method)) {
                out.write("HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, POST, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Max-Age: 600\r\nContent-Length: 0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                return;
            }

            if ("/api/fetch".equals(uri.getPath())) {
                if (!"POST".equals(req.method)) {
                    writeError(out, 405, "METHOD_NOT_ALLOWED", "Method not allowed");
                    return;
                }
                handleFetch(out, req.body);
                return;
            }
            if (!"/api/audio/stream".equals(uri.getPath())) {
                writeError(out, 404, "NOT_FOUND", "Not found");
                return;
            }

            Map<String, String> params = parseQuery(uri.getRawQuery());
            String identifier = params.get("identifier");
            String rawUri = params.get("uri");
            if ((identifier == null || identifier.isEmpty()) && (rawUri == null || rawUri.isEmpty())) {
                writeError(out, 400, "INVALID_STREAM_TARGET", "Provide a valid identifier or uri to stream.");
                return;
            }

            String range = req.headers.get("range");
            boolean headOnly = "HEAD".equals(req.method);
            boolean forceRefresh = "1".equals(params.get("refresh")) || "true".equals(params.get("refresh"));
            String cacheKey =
                    (identifier == null ? "" : identifier)
                            + "|"
                            + (rawUri == null ? "" : rawUri)
                            + "|"
                            + (params.get("prefer") == null ? "opus" : params.get("prefer"))
                            + "|"
                            + (params.get("source") == null ? "" : params.get("source"));

            try {
                serveRequest(out, params, cacheKey, range, headOnly, forceRefresh);
            } catch (ResolveException e) {
                writeError(out, 503, e.code, e.getMessage());
            }
        } catch (Exception ignored) {
            // Client disconnected or malformed request: nothing useful to report.
        }
    }

    private void serveRequest(
            OutputStream out,
            Map<String, String> params,
            String cacheKey,
            String range,
            boolean headOnly,
            boolean forceRefresh)
            throws Exception {
        CachedStream cached = forceRefresh ? null : streamCache.get(cacheKey);
        if (cached != null && cached.stream.expiresAt > 0 && cached.stream.expiresAt <= System.currentTimeMillis()) {
            streamCache.remove(cacheKey);
            cached = null;
        }
        ResolvedStream stream = cached != null ? cached.stream : resolver.resolve(params);
        if (stream == null || stream.url == null || stream.url.isEmpty()) {
            throw new ResolveException("AUDIO_STREAM_RESOLVE_FAILED", "Resolved stream was empty");
        }
        if (cached == null) {
            long ttl = STREAM_TTL_MS;
            if (stream.expiresAt > 0) {
                ttl = Math.min(ttl, stream.expiresAt - System.currentTimeMillis());
            }
            if (ttl < 30_000L) ttl = 30_000L;
            stream.expiresAt = System.currentTimeMillis() + ttl;
            streamCache.put(cacheKey, new CachedStream(stream));
        }

        if (stream.url.startsWith("content://") || stream.url.startsWith("file://")) {
            serveLocalUri(out, stream, range, headOnly);
            return;
        }

        if (stream.isHls || stream.url.toLowerCase(Locale.ROOT).matches(".*\\.m3u8($|\\?.*)")) {
            File file = forceRefresh ? null : hlsCache.get(cacheKey);
            if (file == null || !file.exists()) {
                file = HlsAssembler.assemble(cacheDir, stream.url, effectiveUserAgent(stream), stream.headers);
                hlsCache.put(cacheKey, file);
            }
            if (stream.codec == null) stream.codec = "AAC";
            serveFile(out, file, stream.contentType == null ? "audio/mp4" : stream.contentType, stream, range, headOnly);
            return;
        }

        if (proxyOnce(out, stream, range, headOnly)) return;

        // Upstream URL expired: drop the cache entry, force a fresh resolution, retry once.
        streamCache.remove(cacheKey);
        Map<String, String> refreshed = new HashMap<>(params);
        refreshed.put("refresh", "1");
        ResolvedStream next = resolver.resolve(refreshed);
        if (next == null || next.url == null || next.url.isEmpty()) {
            throw new ResolveException("AUDIO_STREAM_RESOLVE_FAILED", "Resolved stream was empty");
        }
        next.expiresAt = System.currentTimeMillis() + STREAM_TTL_MS;
        streamCache.put(cacheKey, new CachedStream(next));
        if (!proxyOnce(out, next, range, headOnly)) {
            throw new ResolveException("UPSTREAM_STREAM_ERROR", "Upstream stream rejected the request");
        }
    }

    private String effectiveUserAgent(ResolvedStream stream) {
        return stream.userAgent == null || stream.userAgent.isEmpty() ? DEFAULT_UA : stream.userAgent;
    }

    /** @return true when the response was delivered; false when the upstream URL looks expired. */
    private boolean proxyOnce(OutputStream out, ResolvedStream stream, String range, boolean headOnly)
            throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(stream.url);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", effectiveUserAgent(stream));
            conn.setRequestProperty("Accept", "*/*");
            conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
            for (Map.Entry<String, String> e : stream.headers.entrySet()) {
                conn.setRequestProperty(e.getKey(), e.getValue());
            }
            if (range != null) conn.setRequestProperty("Range", range);

            int status = conn.getResponseCode();
            if ((status == 403 || status == 410) && range == null) {
                return false;
            }
            if (status == 403 || status == 410) {
                return false;
            }
            if (status >= 400) {
                writeError(out, 502, "UPSTREAM_STREAM_ERROR", "Upstream stream HTTP " + status);
                drainQuietly(conn.getErrorStream());
                return true;
            }

            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
            head.append("Access-Control-Allow-Origin: *\r\n");
            head.append("Access-Control-Expose-Headers: ").append(EXPOSE_HEADERS).append("\r\n");
            head.append("Cache-Control: no-cache\r\n");
            appendHeader(head, "Content-Type", firstNonEmpty(conn.getContentType(), stream.contentType, "audio/webm"));
            appendHeader(head, "Content-Length", conn.getHeaderField("Content-Length"));
            appendHeader(head, "Content-Range", conn.getHeaderField("Content-Range"));
            appendHeader(head, "Accept-Ranges", firstNonEmpty(conn.getHeaderField("Accept-Ranges"), "bytes"));
            appendMeta(head, stream);
            head.append("\r\n");
            out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));

            if (headOnly) {
                out.flush();
                return true;
            }

            InputStream body = conn.getInputStream();
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = body.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            out.flush();
            return true;
        } catch (IOException e) {
            throw e;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void appendMeta(StringBuilder head, ResolvedStream stream) {
        if (stream.codec != null) appendHeader(head, "X-Audio-Codec", stream.codec);
        if (stream.bitrateKbps != null) appendHeader(head, "X-Audio-Bitrate", String.valueOf(stream.bitrateKbps));
        if (stream.sampleRate != null) appendHeader(head, "X-Audio-Sample-Rate", String.valueOf(stream.sampleRate));
        if (stream.itag != null) appendHeader(head, "X-Audio-Itag", String.valueOf(stream.itag));
        if (stream.loudnessDb != null) appendHeader(head, "X-Audio-Loudness-Db", String.valueOf(stream.loudnessDb));
    }

    private void serveFile(
            OutputStream out,
            File file,
            String contentType,
            ResolvedStream stream,
            String range,
            boolean headOnly)
            throws IOException {
        long total = file.length();
        long start = 0;
        long end = total - 1;
        int status = 200;
        if (range != null) {
            String trimmed = range.trim();
            if (!trimmed.startsWith("bytes=")) {
                writeRangeNotSatisfiable(out, total);
                return;
            }
            String spec = trimmed.substring(6);
            int dash = spec.indexOf('-');
            try {
                String startStr = dash >= 0 ? spec.substring(0, dash) : "";
                String endStr = dash >= 0 ? spec.substring(dash + 1) : "";
                start = startStr.isEmpty() ? 0 : Long.parseLong(startStr);
                end = endStr.isEmpty() ? total - 1 : Math.min(total - 1, Long.parseLong(endStr));
            } catch (NumberFormatException e) {
                writeRangeNotSatisfiable(out, total);
                return;
            }
            if (start < 0 || start >= total || start > end) {
                writeRangeNotSatisfiable(out, total);
                return;
            }
            status = 206;
        }
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(status == 206 ? " Partial Content" : " OK").append("\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Expose-Headers: ").append(EXPOSE_HEADERS).append("\r\n");
        head.append("Cache-Control: no-cache\r\n");
        appendHeader(head, "Content-Type", contentType);
        head.append("Accept-Ranges: bytes\r\n");
        if (status == 206) head.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
        head.append("Content-Length: ").append(end - start + 1).append("\r\n");
        appendMeta(head, stream);
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (headOnly) {
            out.flush();
            return;
        }
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            raf.seek(start);
            byte[] buf = new byte[64 * 1024];
            long remaining = end - start + 1;
            while (remaining > 0) {
                int read = raf.read(buf, 0, (int) Math.min(buf.length, remaining));
                if (read <= 0) break;
                out.write(buf, 0, read);
                remaining -= read;
            }
        }
        out.flush();
    }

    /** Serves a local music file picked through Android's folder picker (content:// URI). */
    private void serveLocalUri(
            OutputStream out,
            ResolvedStream stream,
            String range,
            boolean headOnly)
            throws IOException {
        Uri uri = Uri.parse(stream.url);
        ContentResolver cr = appContext == null ? null : appContext.getContentResolver();
        if (cr == null) throw new IOException("Content resolver unavailable");
        long total = -1;
        try (ParcelFileDescriptor pfd = cr.openFileDescriptor(uri, "r")) {
            if (pfd != null) total = pfd.getStatSize();
        } catch (Exception e) {
            total = -1;
        }
        String contentType = firstNonEmpty(stream.contentType, cr.getType(uri), "audio/mpeg");
        if (total < 0) {
            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 200 OK\r\n");
            head.append("Access-Control-Allow-Origin: *\r\n");
            head.append("Access-Control-Expose-Headers: ").append(EXPOSE_HEADERS).append("\r\n");
            head.append("Cache-Control: no-cache\r\n");
            appendHeader(head, "Content-Type", contentType);
            appendMeta(head, stream);
            head.append("Connection: close\r\n\r\n");
            out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (headOnly) {
                out.flush();
                return;
            }
            try (InputStream in = cr.openInputStream(uri)) {
                if (in == null) throw new IOException("Could not open local file");
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            }
            out.flush();
            return;
        }
        long start = 0;
        long end = total - 1;
        int status = 200;
        if (range != null) {
            String trimmed = range.trim();
            if (!trimmed.startsWith("bytes=")) {
                writeRangeNotSatisfiable(out, total);
                return;
            }
            String spec = trimmed.substring(6);
            int dash = spec.indexOf('-');
            try {
                String startStr = dash >= 0 ? spec.substring(0, dash) : "";
                String endStr = dash >= 0 ? spec.substring(dash + 1) : "";
                start = startStr.isEmpty() ? 0 : Long.parseLong(startStr);
                end = endStr.isEmpty() ? total - 1 : Math.min(total - 1, Long.parseLong(endStr));
            } catch (NumberFormatException e) {
                writeRangeNotSatisfiable(out, total);
                return;
            }
            if (start < 0 || start >= total || start > end) {
                writeRangeNotSatisfiable(out, total);
                return;
            }
            status = 206;
        }
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(status == 206 ? " Partial Content" : " OK").append("\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Expose-Headers: ").append(EXPOSE_HEADERS).append("\r\n");
        head.append("Cache-Control: no-cache\r\n");
        appendHeader(head, "Content-Type", contentType);
        head.append("Accept-Ranges: bytes\r\n");
        if (status == 206) head.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
        head.append("Content-Length: ").append(end - start + 1).append("\r\n");
        appendMeta(head, stream);
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (headOnly) {
            out.flush();
            return;
        }
        try (InputStream in = cr.openInputStream(uri)) {
            if (in == null) throw new IOException("Could not open local file");
            long toSkip = start;
            while (toSkip > 0) {
                long skipped = in.skip(toSkip);
                if (skipped <= 0) {
                    if (in.read() == -1) break;
                    skipped = 1;
                }
                toSkip -= skipped;
            }
            byte[] buf = new byte[64 * 1024];
            long remaining = end - start + 1;
            while (remaining > 0) {
                int read = in.read(buf, 0, (int) Math.min(buf.length, remaining));
                if (read <= 0) break;
                out.write(buf, 0, read);
                remaining -= read;
            }
        }
        out.flush();
    }

    private void writeRangeNotSatisfiable(OutputStream out, long total) throws IOException {
        String head = "HTTP/1.1 416 Range Not Satisfiable\r\nAccess-Control-Allow-Origin: *\r\nContent-Range: bytes */"
                + total
                + "\r\nContent-Length: 0\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    private static void appendHeader(StringBuilder sb, String name, String value) {
        if (value == null || value.isEmpty()) return;
        sb.append(name).append(": ").append(value).append("\r\n");
    }

    private static String firstNonEmpty(String... values) {
        for (String v : values) {
            if (v != null && !v.isEmpty()) return v;
        }
        return null;
    }

    private static String reason(int status) {
        switch (status) {
            case 200:
                return "OK";
            case 206:
                return "Partial Content";
            case 301:
                return "Moved Permanently";
            case 302:
                return "Found";
            case 304:
                return "Not Modified";
            default:
                return "Upstream";
        }
    }

    /**
     * CORS-free HTTP relay for the in-WebView mobile engine: POST /api/fetch with
     * {url, method, headers, body} returns {status, headers, bodyBase64}.
     */
    private static void handleFetch(OutputStream out, byte[] requestBody) throws IOException {
        HttpURLConnection conn = null;
        try {
            JSONObject payload = new JSONObject(new String(requestBody, StandardCharsets.UTF_8));
            String targetUrl = payload.optString("url", null);
            if (targetUrl == null || targetUrl.isEmpty()) {
                writeError(out, 400, "BAD_REQUEST", "url is required");
                return;
            }
            String method = payload.optString("method", "GET").toUpperCase(Locale.ROOT);
            JSONObject headersObj = payload.optJSONObject("headers");
            String bodyText = payload.isNull("body") ? null : payload.optString("body", null);

            conn = (HttpURLConnection) new URL(targetUrl).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("GET".equals(method) || "HEAD".equals(method) ? method : "POST");
            if (!"GET".equals(method) && !"HEAD".equals(method)) conn.setDoOutput(true);

            boolean hasAcceptEncoding = false;
            if (headersObj != null) {
                Iterator<String> keys = headersObj.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    String value = headersObj.optString(key, null);
                    if (value == null) continue;
                    if ("accept-encoding".equalsIgnoreCase(key)) hasAcceptEncoding = true;
                    conn.setRequestProperty(key, value);
                }
            }
            if (!hasAcceptEncoding) conn.setRequestProperty("Accept-Encoding", "identity");
            if (conn.getRequestProperty("User-Agent") == null) {
                conn.setRequestProperty("User-Agent", DEFAULT_UA);
            }

            if (bodyText != null && !"GET".equals(method) && !"HEAD".equals(method)) {
                byte[] data = bodyText.getBytes(StandardCharsets.UTF_8);
                try (OutputStream upstream = conn.getOutputStream()) {
                    upstream.write(data);
                }
            }

            int status = conn.getResponseCode();
            JSONObject responseHeaders = new JSONObject();
            for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
                if (entry.getKey() == null || entry.getValue() == null) continue;
                StringBuilder value = new StringBuilder();
                for (String part : entry.getValue()) {
                    if (part == null) continue;
                    if (value.length() > 0) value.append(", ");
                    value.append(part);
                }
                String name = entry.getKey().toLowerCase(Locale.ROOT);
                if ("content-encoding".equals(name) || "content-length".equals(name) || "transfer-encoding".equals(name)) {
                    continue;
                }
                responseHeaders.put(name, value.toString());
            }

            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String encoding = conn.getContentEncoding();
            if (in != null && encoding != null && encoding.toLowerCase(Locale.ROOT).contains("gzip")) {
                in = new java.util.zip.GZIPInputStream(in);
            }
            byte[] responseBody = in == null ? new byte[0] : readAllBytes(in);
            if (in != null) in.close();

            JSONObject resp = new JSONObject();
            resp.put("status", status);
            resp.put("headers", responseHeaders);
            resp.put("bodyBase64", android.util.Base64.encodeToString(responseBody, android.util.Base64.NO_WRAP));
            writeJson(out, resp);
        } catch (Exception e) {
            writeError(out, 502, "FETCH_PROXY_ERROR", e.getMessage() == null ? "Fetch failed" : e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static byte[] readAllBytes(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
        byte[] chunk = new byte[32 * 1024];
        int read;
        while ((read = in.read(chunk)) != -1) {
            buffer.write(chunk, 0, read);
            if (buffer.size() > 24 * 1024 * 1024) break;
        }
        return buffer.toByteArray();
    }

    private static void writeJson(OutputStream out, JSONObject payload) throws IOException {
        byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
        String head =
                "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                        + bytes.length
                        + "\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(bytes);
        out.flush();
    }

    private static void writeError(OutputStream out, int status, String code, String message) throws IOException {
        String body = "{\"error\":{\"code\":" + JSONObject.quote(code) + ",\"message\":" + JSONObject.quote(message) + "}}";
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String reason = status == 400 ? "Bad Request" : status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed" : status == 416 ? "Range Not Satisfiable" : "Service Unavailable";
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Content-Type: application/json; charset=utf-8\r\n");
        head.append("Content-Length: ").append(bytes.length).append("\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.write(bytes);
        out.flush();
    }

    private static Request readRequest(InputStream in) throws IOException {
        BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.ISO_8859_1));
        String requestLine = reader.readLine();
        if (requestLine == null || requestLine.isEmpty()) return null;
        String[] parts = requestLine.split(" ");
        if (parts.length < 2) return null;
        Request req = new Request();
        req.method = parts[0];
        req.path = parts[1];
        String line;
        while ((line = reader.readLine()) != null && !line.isEmpty()) {
            int idx = line.indexOf(':');
            if (idx <= 0) continue;
            req.headers.put(line.substring(0, idx).trim().toLowerCase(Locale.ROOT), line.substring(idx + 1).trim());
        }
        String contentLength = req.headers.get("content-length");
        if (contentLength != null) {
            try {
                int length = Integer.parseInt(contentLength.trim());
                if (length > 0 && length <= 16 * 1024 * 1024) {
                    char[] chars = new char[length];
                    int read = 0;
                    while (read < length) {
                        int n = reader.read(chars, read, length - read);
                        if (n < 0) break;
                        read += n;
                    }
                    req.body = new String(chars, 0, read).getBytes(StandardCharsets.ISO_8859_1);
                }
            } catch (NumberFormatException ignored) {}
        }
        return req;
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> result = new HashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) return result;
        for (String pair : rawQuery.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            try {
                String key = java.net.URLDecoder.decode(eq >= 0 ? pair.substring(0, eq) : pair, "UTF-8");
                String value = eq >= 0 ? java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8") : "";
                if ("token".equals(key) || "__range".equals(key) || value.isEmpty()) continue;
                result.put(key, value);
            } catch (Exception ignored) {}
        }
        return result;
    }

    private static void drainQuietly(InputStream in) {
        if (in == null) return;
        try (InputStream stream = in) {
            byte[] buf = new byte[8192];
            while (stream.read(buf) != -1) {
                // discard
            }
        } catch (IOException ignored) {}
    }
}
