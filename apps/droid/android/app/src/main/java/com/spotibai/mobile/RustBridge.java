package com.spotibai.mobile;

/**
 * JNI bridge to the native Rust core library ({@code libspotimobai_core.so}).
 *
 * <p>Replaces the legacy Java {@code StreamProxyServer} and {@code HlsAssembler} with an async
 * Tokio + Axum + Reqwest (rustls) streaming proxy, HLS assembler, HTTP relay, and persistent
 * Live Background media server.</p>
 */
public final class RustBridge {

    static {
        System.loadLibrary("spotimobai_core");
    }

    public interface Callback {
        /** Invoked by Rust on a worker thread when a stream URL must be resolved by the WebView. */
        void requestResolveStream(String requestId, String paramsJson);

        /**
         * Invoked by Rust when streaming a local Android SAF {@code content://} URI.
         * Returns JSON {@code {"fd":123,"size":456,"mime":"audio/mpeg"}} with a detached POSIX FD
         * owned by Rust, or {@code null} on failure.
         */
        String openLocalContentFd(String uri);
    }

    private RustBridge() {}

    public static native int nativeStartServer(Callback callback, String cacheDir, String filesDir);

    public static native void nativeStopServer();

    public static native void nativeCompleteStreamResolve(
            String requestId,
            boolean ok,
            String streamJson,
            String errorCode,
            String errorMessage);

    /**
     * Imports a Live Background file (MP4, WebM, GIF, WebP, PNG, JPEG) from a detached POSIX FD.
     * Rust takes ownership of {@code fd} and always closes it.
     */
    public static native String nativeImportLiveBgFd(int fd, String displayName);

    public static native String nativeGetLiveBgMeta();

    public static native boolean nativeClearLiveBg();

    public static native String nativeFetchImageDataUrl(String url);

    public static native String nativeGetEngineMetrics();
}
