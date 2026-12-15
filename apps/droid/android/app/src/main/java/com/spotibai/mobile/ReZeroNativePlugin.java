package com.spotibai.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.provider.DocumentsContract;
import androidx.activity.result.ActivityResult;
import android.os.Build;
import android.util.Base64;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native Android bridge for the Spotibai WebView shell.
 *
 * <p>Owns the loopback audio proxy (which asks JS to resolve streams on demand) and forwards
 * playback metadata to the {@link PlaybackService} MediaSession.</p>
 */
@CapacitorPlugin(name = "ReZeroNative")
public class ReZeroNativePlugin extends Plugin implements PlaybackService.MediaActionSink {

    private static final String TAG = "SpotibaiNative";
    private static final String DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
    private static final long RESOLVE_TIMEOUT_SECONDS = 30L;

    private StreamProxyServer proxy;
    private final Map<String, CompletableFuture<StreamProxyServer.ResolvedStream>> pendingResolutions =
            new ConcurrentHashMap<>();

    @Override
    public void load() {
        PlaybackService.actionSink = this;
        try {
            File cacheDir = new File(getContext().getCacheDir(), "audio-proxy");
            proxy = new StreamProxyServer(this::resolveFromWebView, cacheDir, getContext());
        } catch (Exception e) {
            proxy = null;
        }
    }

    private StreamProxyServer.ResolvedStream resolveFromWebView(Map<String, String> params)
            throws StreamProxyServer.ResolveException {
        final String requestId = UUID.randomUUID().toString();
        final CompletableFuture<StreamProxyServer.ResolvedStream> future = new CompletableFuture<>();
        pendingResolutions.put(requestId, future);

        try {
            final String paramsJson = new JSONObject(params).toString();
            getBridge()
                    .getWebView()
                    .post(
                            () ->
                                    getBridge()
                                            .getWebView()
                                            .evaluateJavascript(
                                                    "window.__reZeroResolveStream && window.__reZeroResolveStream("
                                                            + JSONObject.quote(requestId)
                                                            + ","
                                                            + JSONObject.quote(paramsJson)
                                                            + ")",
                                                    null));
            return future.get(RESOLVE_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (TimeoutException e) {
            throw new StreamProxyServer.ResolveException(
                    "AUDIO_STREAM_RESOLVE_FAILED", "Audio stream resolution timed out");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new StreamProxyServer.ResolveException(
                    "AUDIO_STREAM_RESOLVE_FAILED", "Audio stream resolution interrupted");
        } catch (Exception e) {
            if (e.getCause() instanceof StreamProxyServer.ResolveException) {
                throw (StreamProxyServer.ResolveException) e.getCause();
            }
            throw new StreamProxyServer.ResolveException(
                    "AUDIO_STREAM_RESOLVE_FAILED",
                    e.getMessage() == null ? "Could not resolve direct audio stream." : e.getMessage());
        } finally {
            pendingResolutions.remove(requestId);
        }
    }

    @PluginMethod
    public void getRuntimeInfo(PluginCall call) {
        if (proxy == null) {
            call.reject("Audio proxy is not running");
            return;
        }
        JSObject ret = new JSObject();
        String baseUrl = proxy.getBaseUrl();
        ret.put("baseUrl", baseUrl);
        ret.put("host", "127.0.0.1");
        ret.put("port", proxy.getPort());
        ret.put("token", "");
        call.resolve(ret);
    }

    @PluginMethod
    public void resolveStreamResult(PluginCall call) {
        String requestId = call.getString("requestId");
        CompletableFuture<StreamProxyServer.ResolvedStream> future =
                requestId == null ? null : pendingResolutions.get(requestId);
        if (future != null) {
            boolean ok = Boolean.TRUE.equals(call.getBoolean("ok", Boolean.FALSE));
            if (ok) {
                JSObject streamObj = call.getObject("stream");
                if (streamObj == null) {
                    future.completeExceptionally(
                            new StreamProxyServer.ResolveException(
                                    "AUDIO_STREAM_RESOLVE_FAILED", "Resolved stream was empty"));
                } else {
                    future.complete(StreamProxyServer.ResolvedStream.fromJson(streamObj));
                }
            } else {
                String code = call.getString("errorCode", "AUDIO_STREAM_RESOLVE_FAILED");
                String message = call.getString("errorMessage", "Could not resolve direct audio stream.");
                future.completeExceptionally(new StreamProxyServer.ResolveException(code, message));
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void updateNowPlaying(PluginCall call) {
        Intent intent = new Intent(getContext(), PlaybackService.class);
        intent.setAction(PlaybackService.ACTION_UPDATE);
        intent.putExtra(PlaybackService.EXTRA_TITLE, call.getString("title", ""));
        intent.putExtra(PlaybackService.EXTRA_ARTIST, call.getString("artist", ""));
        intent.putExtra(PlaybackService.EXTRA_ALBUM, call.getString("album", ""));
        intent.putExtra(PlaybackService.EXTRA_ARTWORK_URL, call.getString("artworkUrl"));
        intent.putExtra(PlaybackService.EXTRA_PLAYING, Boolean.TRUE.equals(call.getBoolean("playing", Boolean.FALSE)));
        intent.putExtra(PlaybackService.EXTRA_POSITION_MS, call.getLong("positionMs", 0L));
        intent.putExtra(PlaybackService.EXTRA_DURATION_MS, call.getLong("durationMs", 0L));
        Double rate = call.getDouble("playbackRate");
        intent.putExtra(PlaybackService.EXTRA_PLAYBACK_RATE, rate == null ? 1f : rate.floatValue());
        intent.putExtra(PlaybackService.EXTRA_HAS_TRACK, Boolean.TRUE.equals(call.getBoolean("hasTrack", Boolean.FALSE)));
        try {
            ContextCompat.startForegroundService(getContext(), intent);
        } catch (Exception ignored) {
            // Background start restrictions: notification just won't update this time.
        }
        call.resolve();
    }

    @PluginMethod
    public void fetchImageDataUrl(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url is required");
            return;
        }
        new Thread(
                        () -> {
                            String dataUrl = null;
                            HttpURLConnection conn = null;
                            try {
                                conn = (HttpURLConnection) new URL(url).openConnection();
                                conn.setConnectTimeout(15000);
                                conn.setReadTimeout(20000);
                                conn.setInstanceFollowRedirects(true);
                                conn.setRequestProperty("User-Agent", DEFAULT_UA);
                                conn.setRequestProperty("Accept", "image/*");
                                int status = conn.getResponseCode();
                                if (status >= 200 && status < 300) {
                                    String type = conn.getContentType();
                                    if (type == null || !type.startsWith("image/")) type = "image/jpeg";
                                    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                                    try (InputStream in = conn.getInputStream()) {
                                        byte[] chunk = new byte[16 * 1024];
                                        int read;
                                        while ((read = in.read(chunk)) != -1) {
                                            buffer.write(chunk, 0, read);
                                            if (buffer.size() > 6 * 1024 * 1024) break;
                                        }
                                    }
                                    dataUrl =
                                            "data:"
                                                    + type
                                                    + ";base64,"
                                                    + Base64.encodeToString(buffer.toByteArray(), Base64.NO_WRAP);
                                }
                            } catch (Exception ignored) {
                            } finally {
                                if (conn != null) conn.disconnect();
                            }
                            final String result = dataUrl;
                            mainHandler()
                                    .post(
                                            () -> {
                                                JSObject ret = new JSObject();
                                                ret.put("dataUrl", result == null ? JSONObject.NULL : result);
                                                call.resolve(ret);
                                            });
                        },
                        "spotibai-image-fetch")
                .start();
    }

    private android.os.Handler mainHandler() {
        return new android.os.Handler(android.os.Looper.getMainLooper());
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null) {
            call.reject("url is required");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open link", e);
        }
    }

    // --- Local music library (Android Storage Access Framework) ---

    private static final String LOCAL_PREFS = "spotibai_local_music";
    private static final String KEY_TREE_URI = "treeUri";
    private static final String KEY_SCAN_CACHE = "scanCache";
    private static final int MAX_LOCAL_FILES = 5000;
    private static final String[] LOCAL_AUDIO_EXTS = {"mp3", "flac", "wav", "ogg"};

    private SharedPreferences localPrefs() {
        return getContext().getSharedPreferences(LOCAL_PREFS, Context.MODE_PRIVATE);
    }

    private static String localDisplayPath(Uri treeUri) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            if (docId == null || docId.isEmpty()) return treeUri.toString();
            int colon = docId.indexOf(':');
            if (colon >= 0 && "primary".equals(docId.substring(0, colon))) {
                String rest = docId.substring(colon + 1);
                return rest.isEmpty() ? "/storage/emulated/0" : "/storage/emulated/0/" + rest;
            }
            return docId;
        } catch (Exception e) {
            return treeUri.toString();
        }
    }

    private static String localAudioFormat(String filename) {
        if (filename == null) return null;
        int dot = filename.lastIndexOf('.');
        if (dot < 0 || dot == filename.length() - 1) return null;
        String ext = filename.substring(dot + 1).toLowerCase(java.util.Locale.ROOT);
        for (String allowed : LOCAL_AUDIO_EXTS) {
            if (allowed.equals(ext)) return ext;
        }
        return null;
    }

    @PluginMethod
    public void pickMusicFolder(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(call, intent, "pickMusicFolderResult");
        } catch (Exception e) {
            call.reject("Could not open the folder picker: " + e.getMessage());
        }
    }

    @ActivityCallback
    private void pickMusicFolderResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        if (result == null
                || result.getResultCode() != Activity.RESULT_OK
                || result.getData() == null
                || result.getData().getData() == null) {
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        Uri uri = result.getData().getData();
        try {
            int flags = result.getData().getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION;
            getContext()
                    .getContentResolver()
                    .takePersistableUriPermission(
                            uri, flags != 0 ? flags : Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) {
            // Some providers do not offer persistable grants; playback still works this session.
        }
        localPrefs().edit().putString(KEY_TREE_URI, uri.toString()).remove(KEY_SCAN_CACHE).apply();
        ret.put("cancelled", false);
        ret.put("musicDir", localDisplayPath(uri));
        ret.put("name", localDisplayPath(uri));
        call.resolve(ret);
    }

    @PluginMethod
    public void scanLocalFiles(PluginCall call) {
        final boolean force = Boolean.TRUE.equals(call.getBoolean("force", Boolean.FALSE));
        new Thread(
                        () -> {
                            JSObject ret = new JSObject();
                            try {
                                String treeRaw = localPrefs().getString(KEY_TREE_URI, null);
                                if (treeRaw == null || treeRaw.isEmpty()) {
                                    ret.put("files", new JSONArray());
                                    ret.put("musicDir", JSONObject.NULL);
                                    mainHandler().post(() -> call.resolve(ret));
                                    return;
                                }
                                Uri treeUri = Uri.parse(treeRaw);
                                String musicDir = localDisplayPath(treeUri);
                                if (!force) {
                                    String cached = localPrefs().getString(KEY_SCAN_CACHE, null);
                                    if (cached != null && !cached.isEmpty()) {
                                        try {
                                            ret.put("files", new JSONArray(cached));
                                            ret.put("musicDir", musicDir);
                                            mainHandler().post(() -> call.resolve(ret));
                                            return;
                                        } catch (Exception ignored) {
                                            // Corrupt cache: rescan below
                                        }
                                    }
                                }
                                JSONArray files = scanTree(treeUri);
                                localPrefs().edit().putString(KEY_SCAN_CACHE, files.toString()).apply();
                                ret.put("files", files);
                                ret.put("musicDir", musicDir);
                            } catch (Exception e) {
                                ret.put("files", new JSONArray());
                                ret.put("musicDir", JSONObject.NULL);
                            }
                            mainHandler().post(() -> call.resolve(ret));
                        },
                        "spotibai-local-scan")
                .start();
    }

    private JSONArray scanTree(Uri treeUri) {
        JSONArray out = new JSONArray();
        ContentResolver cr = getContext().getContentResolver();
        String rootId = DocumentsContract.getTreeDocumentId(treeUri);
        if (rootId == null) return out;
        scanFolder(cr, treeUri, rootId, "", out, 0);
        return out;
    }

    private void scanFolder(
            ContentResolver cr,
            Uri treeUri,
            String documentId,
            String relativeDir,
            JSONArray out,
            int depth) {
        if (depth > 12 || out.length() >= MAX_LOCAL_FILES) return;
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, documentId);
        String[] projection = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        };
        try (Cursor cursor = cr.query(childrenUri, projection, null, null, null)) {
            if (cursor == null) return;
            while (cursor.moveToNext() && out.length() < MAX_LOCAL_FILES) {
                String childId = cursor.getString(0);
                String name = cursor.getString(1);
                String mime = cursor.getString(2);
                long size = cursor.isNull(3) ? 0L : cursor.getLong(3);
                if (childId == null || name == null) continue;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    scanFolder(
                            cr,
                            treeUri,
                            childId,
                            relativeDir.isEmpty() ? name : relativeDir + "/" + name,
                            out,
                            depth + 1);
                    continue;
                }
                String format = localAudioFormat(name);
                if (format == null) continue;
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId);
                try {
                    out.put(buildLocalFile(cr, docUri, name, format, size));
                } catch (Exception ignored) {
                    // Skip unreadable or corrupt files
                }
            }
        } catch (Exception ignored) {
            // Provider error on this folder: leave it out
        }
    }

    private JSONObject buildLocalFile(
            ContentResolver cr, Uri docUri, String filename, String format, long sizeBytes) {
        String title = null;
        String artist = null;
        String album = null;
        long durationMs = 0L;
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(getContext(), docUri);
            title = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE);
            artist = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
            album = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM);
            String duration = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (duration != null) {
                try {
                    durationMs = Long.parseLong(duration.trim());
                } catch (NumberFormatException ignored) {
                    durationMs = 0L;
                }
            }
        } catch (Exception ignored) {
            // Metadata unavailable: fall back to filename
        } finally {
            try {
                mmr.release();
            } catch (Exception ignored) {
            }
        }
        if (title == null || title.trim().isEmpty()) {
            int dot = filename.lastIndexOf('.');
            title = dot > 0 ? filename.substring(0, dot) : filename;
        }
        if (artist == null) artist = "";
        JSONObject obj = new JSONObject();
        try {
            obj.put("id", "local:" + docUri);
            obj.put("filename", filename);
            obj.put("relativePath", docUri.toString());
            obj.put("title", title);
            obj.put("artist", artist);
            obj.put("album", album == null || album.trim().isEmpty() ? JSONObject.NULL : album);
            obj.put("durationMs", durationMs);
            obj.put("format", format);
            obj.put("sizeBytes", sizeBytes);
            obj.put("artworkUrl", JSONObject.NULL);
        } catch (Exception ignored) {
        }
        return obj;
    }

    @PluginMethod
    public void setTheme(PluginCall call) {
        // The renderer already drives the DOM theme; native chrome follows the app's dark class.
        call.resolve();
    }

    @PluginMethod
    public void moveToBackground(PluginCall call) {
        if (getActivity() != null) {
            getActivity().moveTaskToBack(true);
        }
        call.resolve();
    }

    @PluginMethod
    public void requestNotificationsPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getActivity() != null) {
            if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                        getActivity(), new String[] {Manifest.permission.POST_NOTIFICATIONS}, 4711);
            }
        }
        call.resolve();
    }

    @Override
    public void dispatchMediaAction(String action, long positionMs) {
        final String js =
                "window.__reZeroNativeMediaAction && window.__reZeroNativeMediaAction("
                        + JSONObject.quote(action)
                        + ","
                        + positionMs
                        + ")";
        getBridge().getWebView().post(() -> getBridge().getWebView().evaluateJavascript(js, null));
    }

    @Override
    protected void handleOnDestroy() {
        if (PlaybackService.actionSink == this) PlaybackService.actionSink = null;
        if (proxy != null) {
            proxy.close();
            proxy = null;
        }
        super.handleOnDestroy();
    }
}
