package com.spotibai.mobile;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Downloads an HLS (m3u8) audio playlist and concatenates its init segment + media segments into a
 * single cacheable m4a file that the WebView audio element can seek inside.
 *
 * <p>Mirrors the desktop Kaijin HlsAssembler: pick the highest-bandwidth variant from a master
 * playlist, then append the EXT-X-MAP init segment and every media segment in order.</p>
 */
public final class HlsAssembler {

    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int MAX_ATTEMPTS = 3;

    private HlsAssembler() {}

    public static File assemble(File cacheDir, String playlistUrl, String userAgent, Map<String, String> headers)
            throws IOException {
        File outFile = new File(cacheDir, "hls-" + sha1(playlistUrl).substring(0, 20) + ".m4a");
        if (outFile.exists() && outFile.length() > 0) return outFile;

        String text = fetchText(playlistUrl, userAgent, headers);
        String mediaUrl = playlistUrl;
        if (text.contains("#EXT-X-STREAM-INF:")) {
            String variant = pickBestVariant(text, playlistUrl);
            if (variant == null) throw new IOException("HLS master playlist has no variants");
            mediaUrl = variant;
            text = fetchText(mediaUrl, userAgent, headers);
        }

        List<String> urls = new ArrayList<>();
        String initUrl = null;
        for (String raw : text.split("\r?\n")) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            if (line.startsWith("#EXT-X-MAP:")) {
                String uri = attribute(line, "URI");
                if (uri != null && initUrl == null) initUrl = resolve(mediaUrl, uri);
                continue;
            }
            if (line.startsWith("#")) continue;
            urls.add(resolve(mediaUrl, line));
        }
        if (urls.isEmpty()) throw new IOException("HLS playlist has no segments");
        if (initUrl != null) urls.add(0, initUrl);

        File tmp = new File(outFile.getParentFile(), outFile.getName() + ".part");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            for (String url : urls) {
                byte[] data = fetchBytes(url, userAgent, headers);
                fos.write(data);
            }
            fos.flush();
        }
        if (!tmp.renameTo(outFile)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("Could not finalize assembled HLS stream");
        }
        return outFile;
    }

    private static String pickBestVariant(String master, String baseUrl) {
        String best = null;
        long bestBandwidth = -1;
        long pendingBandwidth = -1;
        for (String raw : master.split("\r?\n")) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            if (line.startsWith("#EXT-X-STREAM-INF:")) {
                pendingBandwidth = 0;
                String bw = attribute(line, "BANDWIDTH");
                if (bw != null) {
                    try {
                        pendingBandwidth = Long.parseLong(bw.trim());
                    } catch (NumberFormatException ignored) {}
                }
                continue;
            }
            if (line.startsWith("#")) continue;
            if (pendingBandwidth >= bestBandwidth) {
                bestBandwidth = pendingBandwidth;
                best = resolve(baseUrl, line);
            }
            pendingBandwidth = -1;
        }
        return best;
    }

    private static String attribute(String line, String name) {
        String marker = name + "=";
        int idx = line.indexOf(marker);
        if (idx < 0) return null;
        int valueStart = idx + marker.length();
        char quote = line.charAt(valueStart);
        if (quote == '"') {
            int end = line.indexOf('"', valueStart + 1);
            return end < 0 ? null : line.substring(valueStart + 1, end);
        }
        int end = line.indexOf(',', valueStart);
        if (end < 0) end = line.length();
        return line.substring(valueStart, end).trim();
    }

    private static String resolve(String baseUrl, String ref) {
        try {
            return new URL(new URL(baseUrl), ref).toString();
        } catch (Exception e) {
            return ref;
        }
    }

    private static HttpURLConnection open(String url, String userAgent, Map<String, String> headers) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty(
                "User-Agent",
                userAgent == null || userAgent.isEmpty()
                        ? "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36"
                        : userAgent);
        conn.setRequestProperty("Accept", "*/*");
        if (headers != null) {
            for (Map.Entry<String, String> e : headers.entrySet()) {
                conn.setRequestProperty(e.getKey(), e.getValue());
            }
        }
        return conn;
    }

    private static String fetchText(String url, String userAgent, Map<String, String> headers) throws IOException {
        byte[] bytes = fetchBytes(url, userAgent, headers);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static byte[] fetchBytes(String url, String userAgent, Map<String, String> headers) throws IOException {
        IOException last = null;
        for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            HttpURLConnection conn = null;
            try {
                conn = open(url, userAgent, headers);
                int status = conn.getResponseCode();
                if (status >= 200 && status < 300) {
                    try (InputStream in = conn.getInputStream()) {
                        return readAll(in);
                    }
                }
                last = new IOException("HLS request HTTP " + status);
                if (status != 403 && status != 410 && status != 429 && status < 500) break;
            } catch (IOException e) {
                last = e;
            } finally {
                if (conn != null) conn.disconnect();
            }
            try {
                Thread.sleep(200L * (attempt + 1));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        throw last != null ? last : new IOException("HLS request failed");
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static String sha1(String value) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] digest = md.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : digest) {
                sb.append(String.format(Locale.ROOT, "%02x", b));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(value.hashCode());
        }
    }
}
