package com.spotibai.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import androidx.core.app.ServiceCompat;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground playback service that owns the Android MediaSession + media notification while the
 * actual audio decoding happens inside the WebView. Actions from the notification, lock screen,
 * headsets and Bluetooth are forwarded back to JS via {@link MediaActionSink}.
 */
public class PlaybackService extends Service {

    public interface MediaActionSink {
        void dispatchMediaAction(String action, long positionMs);
    }

    /** Set by ReZeroNativePlugin while the WebView bridge is alive. */
    public static volatile MediaActionSink actionSink;

    public static final String ACTION_UPDATE = "com.spotibai.mobile.action.UPDATE";
    public static final String ACTION_CONTROL = "com.spotibai.mobile.action.CONTROL";

    public static final String EXTRA_CONTROL = "control";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ALBUM = "album";
    public static final String EXTRA_ARTWORK_URL = "artworkUrl";
    public static final String EXTRA_PLAYING = "playing";
    public static final String EXTRA_POSITION_MS = "positionMs";
    public static final String EXTRA_DURATION_MS = "durationMs";
    public static final String EXTRA_PLAYBACK_RATE = "playbackRate";
    public static final String EXTRA_HAS_TRACK = "hasTrack";

    private static final String CHANNEL_ID = "spotibai-playback";
    private static final int NOTIFICATION_ID = 0x5B0B;
    private static final String WAKE_LOCK_TAG = "Spotibai:playback";

    private MediaSession mediaSession;
    private PowerManager.WakeLock wakeLock;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ExecutorService artExecutor;

    private String title = "";
    private String artist = "";
    private String album = "";
    private String artworkUrl = null;
    private boolean playing = false;
    private boolean hasTrack = false;
    private long positionMs = 0L;
    private long durationMs = 0L;
    private float playbackRate = 1f;

    private final Map<String, Bitmap> artCache =
            new LinkedHashMap<String, Bitmap>(8, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Bitmap> eldest) {
                    return size() > 8;
                }
            };
    private String loadingArtUrl = null;

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        artExecutor = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "spotibai-artwork");
            t.setDaemon(true);
            return t;
        });

        mediaSession = new MediaSession(this, "Spotibai");
        mediaSession.setActive(true);
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                dispatch("toggle");
            }

            @Override
            public void onPause() {
                dispatch("toggle");
            }

            @Override
            public void onSkipToNext() {
                dispatch("next");
            }

            @Override
            public void onSkipToPrevious() {
                dispatch("previous");
            }

            @Override
            public void onSeekTo(long pos) {
                dispatch("seek", pos);
            }

            @Override
            public void onStop() {
                dispatch("stop");
            }
        });

        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG);
            wakeLock.setReferenceCounted(false);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        if (ACTION_CONTROL.equals(action)) {
            String control = intent.getStringExtra(EXTRA_CONTROL);
            if (control != null) {
                if ("seek".equals(control)) {
                    dispatch(control, intent.getLongExtra(EXTRA_POSITION_MS, 0L));
                } else {
                    dispatch(control);
                }
            }
            return START_NOT_STICKY;
        }

        if (ACTION_UPDATE.equals(action)) {
            title = safe(intent.getStringExtra(EXTRA_TITLE));
            artist = safe(intent.getStringExtra(EXTRA_ARTIST));
            album = safe(intent.getStringExtra(EXTRA_ALBUM));
            artworkUrl = intent.getStringExtra(EXTRA_ARTWORK_URL);
            playing = intent.getBooleanExtra(EXTRA_PLAYING, false);
            positionMs = Math.max(0L, intent.getLongExtra(EXTRA_POSITION_MS, 0L));
            durationMs = Math.max(0L, intent.getLongExtra(EXTRA_DURATION_MS, 0L));
            playbackRate = intent.getFloatExtra(EXTRA_PLAYBACK_RATE, 1f);
            if (playbackRate <= 0f) playbackRate = 1f;
            hasTrack = intent.getBooleanExtra(EXTRA_HAS_TRACK, false);

            Notification notification = buildNotification();
            ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    notification,
                    Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0);

            updateSession();
            updateWakeLock();

            if (!hasTrack) {
                stopForeground(true);
                stopSelf();
            }
            return START_NOT_STICKY;
        }
        return START_NOT_STICKY;
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }

    private void dispatch(String action) {
        dispatch(action, 0L);
    }

    private void dispatch(String action, long position) {
        MediaActionSink sink = actionSink;
        if (sink != null) sink.dispatchMediaAction(action, position);
    }

    private void updateSession() {
        if (mediaSession == null) return;
        long actions =
                PlaybackState.ACTION_PLAY
                        | PlaybackState.ACTION_PAUSE
                        | PlaybackState.ACTION_PLAY_PAUSE
                        | PlaybackState.ACTION_SKIP_TO_NEXT
                        | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                        | PlaybackState.ACTION_SEEK_TO
                        | PlaybackState.ACTION_STOP;
        int state = !hasTrack
                ? PlaybackState.STATE_STOPPED
                : playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        mediaSession.setPlaybackState(
                new PlaybackState.Builder()
                        .setActions(actions)
                        .setState(state, positionMs, playbackRate)
                        .build());

        MediaMetadata.Builder meta =
                new MediaMetadata.Builder()
                        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                        .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                        .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
        Bitmap art = artworkUrl == null ? null : artCache.get(artworkUrl);
        if (art != null) {
            meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art);
            meta.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, art);
        }
        mediaSession.setMetadata(meta.build());

        maybeLoadArtwork();
    }

    private void maybeLoadArtwork() {
        final String url = artworkUrl;
        if (url == null || url.isEmpty() || artCache.containsKey(url) || url.equals(loadingArtUrl)) return;
        loadingArtUrl = url;
        artExecutor.execute(() -> {
            Bitmap bitmap = null;
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setInstanceFollowRedirects(true);
                conn.setRequestProperty("User-Agent", "Spotibai/2.0 (Android)");
                conn.setRequestProperty("Accept", "image/*");
                if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 300) {
                    try (InputStream in = conn.getInputStream()) {
                        bitmap = BitmapFactory.decodeStream(in);
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
            final Bitmap result = bitmap;
            mainHandler.post(() -> {
                loadingArtUrl = null;
                if (result != null) {
                    artCache.put(url, result);
                    if (url.equals(artworkUrl) && hasTrack) {
                        updateSession();
                        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                        if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification());
                    }
                }
            });
        });
    }

    private void updateWakeLock() {
        if (wakeLock == null) return;
        if (playing && hasTrack) {
            if (!wakeLock.isHeld()) wakeLock.acquire(6L * 60L * 60L * 1000L);
        } else if (wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    private Notification buildNotification() {
        Intent contentIntent = new Intent(this, MainActivity.class);
        contentIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentPi =
                PendingIntent.getActivity(
                        this,
                        100,
                        contentIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        PendingIntent prevPi = controlPi("previous", 101);
        PendingIntent togglePi = controlPi("toggle", 102);
        PendingIntent nextPi = controlPi("next", 103);

        Notification.Builder builder =
                new Notification.Builder(this, CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.ic_media_play)
                        .setContentTitle(title.isEmpty() ? "SpotiMobai" : title)
                        .setContentText(artist)
                        .setContentIntent(contentPi)
                        .setOnlyAlertOnce(true)
                        .setShowWhen(false)
                        .setOngoing(playing)
                        .setVisibility(Notification.VISIBILITY_PUBLIC)
                        .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_previous, "Previous", prevPi).build())
                        .addAction(
                                new Notification.Action.Builder(
                                                playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                                                playing ? "Pause" : "Play",
                                                togglePi)
                                        .build())
                        .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_next, "Next", nextPi).build());

        Bitmap art = artworkUrl == null ? null : artCache.get(artworkUrl);
        if (art != null) builder.setLargeIcon(art);

        Notification.MediaStyle style = new Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2);
        if (mediaSession != null) style.setMediaSession(mediaSession.getSessionToken());
        builder.setStyle(style);
        return builder.build();
    }

    private PendingIntent controlPi(String control, int requestCode) {
        Intent intent = new Intent(this, PlaybackService.class);
        intent.setAction(ACTION_CONTROL);
        intent.putExtra(EXTRA_CONTROL, control);
        return PendingIntent.getService(
                this,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void createChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel =
                new NotificationChannel(CHANNEL_ID, "Playback", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Now playing controls");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        dispatch("stop");
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
        }
        if (artExecutor != null) artExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
