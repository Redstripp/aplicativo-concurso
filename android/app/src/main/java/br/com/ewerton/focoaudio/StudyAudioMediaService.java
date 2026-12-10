package br.com.ewerton.focoaudio;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.util.UnstableApi;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * StudyAudioMediaService.java
 * ============================================================================
 * CAMADA NATIVA ANDROID — Media3 / ExoPlayer + MediaSessionService
 * ============================================================================
 * Executa de forma totalmente independente da thread JavaScript da WebView:
 * - Reprodução contínua da fila com tela bloqueada e AudioFocus nativo.
 * - Loop A-B executado diretamente sobre ExoPlayer (sem depender da WebView).
 * - Temporizador de sono (tempo fixo ou fim da faixa) com pausa nativa no ExoPlayer.
 * - Pomodoro tático (foco/pausa) persistido em SharedPreferences e pausando o ExoPlayer
 *   mesmo com a WebView suspensa.
 */
public class StudyAudioMediaService extends MediaSessionService {

    private static final String TIMERS_PREFS = "StudyAudioNativeTimersPrefs";
    private static final String SESSION_CHECKPOINT_PREFS = "StudyAudioNativeSessionCheckpoint";
    private static final String KEY_PERSISTED_QUEUE_JSON = "persistedQueueJson";
    private static final String TRACK_POSITIONS_PREFS = "StudyAudioPerTrackPositionsPrefs";
    private static final java.util.regex.Pattern SAFE_AUDIO_REL_PATH_PATTERN =
            java.util.regex.Pattern.compile("^audios/[A-Za-z0-9._-]{1,160}\\.(mp3|m4a|aac|wav|ogg|flac|webm|opus)$", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final String TAG = "StudyAudioMediaService";
    public static final Object TELEMETRY_LOCK = new Object();
    private static final String TELEMETRY_PREFS = "StudyAudioNativeTelemetryPrefs";
    private static final String NATIVE_INTERVALS_PREFS = "StudyAudioNativeIntervalsPrefs";
    private static final String KEY_NATIVE_INTERVALS_JSON = "native_intervals_map_json";
    private static final double NATIVE_MERGE_EPSILON_SEC = 0.25;
    private static final String KEY_PENDING_EVENTS = "pending_events_json";
    private static final String KEY_NEXT_SEQ_ID = "next_seq_id";
    private static final int MAX_PENDING_TELEMETRY_EVENTS = 500;
    private static final double TICK_COALESCE_TOLERANCE_SEC = 0.35;
    private static final long PROGRESS_TICK_INTERVAL_MS = 500L;
    private static final long LOOP_AB_TICK_INTERVAL_MS = 250L;
    private static final long CHECKPOINT_THROTTLE_MS = 5000L;
    private long lastCheckpointSavedAtMs = 0L;

    public interface NativePlaybackTelemetryListener {
        void onPlaybackProgressTick(String audioId, double startSec, double endSec, float playbackRate, double wallClockDeltaSec);
        void onTrackNaturalEnded(String audioId, double finalPositionSec, double durationSec);
        void onTrackManualSkipped(String previousAudioId, String nextAudioId, double stoppedPositionSec);
        void onAudioFocusInterruption(String state, double pausedAtSec);
        void onPlaybackStateChanged(String audioId, boolean isPlaying, double currentPositionSec);
        void onNativeTimerEvent(String eventType, String audioId, double positionSec, String phase, long phaseEndsAtMs);
    }

    private ExoPlayer player;
    private MediaSession mediaSession;
    private final Handler progressHandler = new Handler(Looper.getMainLooper());
    private double lastRecordedPositionSec = 0.0;
    private double currentTrackDurationSec = 0.0;
    private String lastAutoEndedAudioId = null;
    private double lastAutoEndedPosSec = 0.0;
    private double lastAutoEndedDurSec = 0.0;
    private String currentActiveAudioId = null;
    private String pendingRestoreAudioId = null;
    private long pendingRestorePosMs = -1L;
    private long lastTickWallClockMs = 0L;

    private static volatile StudyAudioMediaService activeInstance = null;
    private static volatile boolean autoPlayNextEnabled = true;
    private static NativePlaybackTelemetryListener telemetryListener;

    // Estado nativo de Loop A-B (executado diretamente no ExoPlayer)
    private static volatile String loopAudioId = null;
    private static volatile double loopPointASec = -1.0;
    private static volatile double loopPointBSec = -1.0;

    // Estado nativo de Temporizador de Sono ("off" | "timed" | "end_track")
    private static volatile String sleepTimerMode = "off";
    private static volatile long sleepTimerExpiresAtMs = 0L;

    // Estado nativo de Pomodoro ("focus" | "break")
    private static volatile boolean pomodoroActive = false;
    private static volatile String pomodoroPhase = "focus";
    private static volatile int pomodoroFocusMin = 25;
    private static volatile int pomodoroBreakMin = 5;
    private static volatile long pomodoroPhaseEndsAtMs = 0L;

    public static void setTelemetryListener(NativePlaybackTelemetryListener listener) {
        telemetryListener = listener;
    }

    private static boolean isCriticalTelemetryType(String type) {
        return "naturalEnded".equals(type)
                || "audioFocusInterruption".equals(type)
                || "manualSkipped".equals(type)
                || "sleepTimerTriggered".equals(type)
                || "pomodoroPhaseChanged".equals(type);
    }

    private static JSONArray compactAndBoundTelemetryQueue(JSONArray arr, JSONObject incoming) throws JSONException {
        int len = arr.length();
        String incomingType = incoming.optString("type", "");
        if ("tick".equals(incomingType) && len > 0) {
            JSONObject last = arr.optJSONObject(len - 1);
            if (last != null && "tick".equals(last.optString("type", ""))) {
                String lastAudio = last.optString("audioId", "");
                String incAudio = incoming.optString("audioId", "");
                double lastRate = last.optDouble("playbackRate", 1.0);
                double incRate = incoming.optDouble("playbackRate", 1.0);
                double lastEnd = last.optDouble("endSec", -1.0);
                double incStart = incoming.optDouble("startSec", -1.0);
                double incEnd = incoming.optDouble("endSec", -1.0);
                double incWall = Math.max(0.25, Math.min(3600.0, incoming.optDouble("wallClockDeltaSec", 1.15)));
                double maxSingleStep = (Math.max(1.15, incWall) * Math.max(0.5, incRate)) + 0.25;
                if (lastAudio.equals(incAudio)
                        && Math.abs(lastRate - incRate) < 0.01
                        && incStart >= 0.0
                        && incEnd >= lastEnd
                        && (incEnd - incStart) <= maxSingleStep
                        && Math.abs(incStart - lastEnd) <= TICK_COALESCE_TOLERANCE_SEC) {
                    last.put("endSec", incEnd);
                    last.put("coalescedTicks", last.optInt("coalescedTicks", 1) + incoming.optInt("coalescedTicks", 1));
                    last.put("wallClockDeltaSec", last.optDouble("wallClockDeltaSec", 1.05) + incWall);
                    last.put("seqId", incoming.optLong("seqId"));
                    last.put("eventId", incoming.optString("eventId"));
                    last.put("emittedAtMs", incoming.optLong("emittedAtMs"));
                    return arr;
                }
            }
        }
        arr.put(incoming);
        if (arr.length() <= MAX_PENDING_TELEMETRY_EVENTS) {
            return arr;
        }
        JSONArray bounded = new JSONArray();
        int excess = arr.length() - MAX_PENDING_TELEMETRY_EVENTS;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item == null) continue;
            if (excess > 0 && !isCriticalTelemetryType(item.optString("type", ""))) {
                excess--;
                continue;
            }
            bounded.put(item);
        }
        while (bounded.length() > MAX_PENDING_TELEMETRY_EVENTS) {
            JSONArray trimmed = new JSONArray();
            for (int i = bounded.length() - MAX_PENDING_TELEMETRY_EVENTS; i < bounded.length(); i++) {
                trimmed.put(bounded.optJSONObject(i));
            }
            bounded = trimmed;
        }
        return bounded;
    }

    private static JSONArray mergeIntervalsNative(JSONArray existing, double startSec, double endSec) throws JSONException {
        List<double[]> list = new ArrayList<>();
        if (existing != null) {
            for (int i = 0; i < existing.length(); i++) {
                JSONArray pair = existing.optJSONArray(i);
                if (pair != null && pair.length() == 2) {
                    double s = pair.optDouble(0, -1.0);
                    double e = pair.optDouble(1, -1.0);
                    if (s >= 0.0 && e > s) {
                        list.add(new double[]{s, e});
                    }
                }
            }
        }
        if (startSec >= 0.0 && endSec > startSec) {
            list.add(new double[]{Math.max(0.0, startSec), endSec});
        }
        if (list.isEmpty()) return new JSONArray();
        java.util.Collections.sort(list, (a, b) -> Double.compare(a[0], b[0]));
        List<double[]> merged = new ArrayList<>();
        merged.add(new double[]{list.get(0)[0], list.get(0)[1]});
        for (int i = 1; i < list.size(); i++) {
            double[] prev = merged.get(merged.size() - 1);
            double[] curr = list.get(i);
            if (curr[0] <= prev[1] + NATIVE_MERGE_EPSILON_SEC) {
                prev[1] = Math.max(prev[1], curr[1]);
            } else {
                merged.add(new double[]{curr[0], curr[1]});
            }
        }
        JSONArray out = new JSONArray();
        for (double[] pair : merged) {
            JSONArray p = new JSONArray();
            p.put(Math.round(pair[0] * 1000.0) / 1000.0);
            p.put(Math.round(pair[1] * 1000.0) / 1000.0);
            out.put(p);
        }
        return out;
    }

    // Executor single-thread para persistência assíncrona dos ticks de 500ms fora da Main Thread,
    // preservando ordem cronológica e protegido por geração atômica contra ressuscitação pós-limpeza.
    private static final ExecutorService NATIVE_INTERVAL_IO_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final AtomicLong NATIVE_INTERVAL_GENERATION = new AtomicLong(0L);

    public static void recordNativeInterval(
            Context ctx,
            String audioId,
            double startSec,
            double endSec,
            double exoDurationSec,
            boolean naturalEnded,
            boolean forceCommit
    ) {
        if (ctx == null || audioId == null || audioId.isEmpty()) return;
        final Context appCtx = ctx.getApplicationContext() != null ? ctx.getApplicationContext() : ctx;
        if (forceCommit) {
            recordNativeIntervalSync(appCtx, audioId, startSec, endSec, exoDurationSec, naturalEnded, true, -1L);
            return;
        }
        final long capturedGen = NATIVE_INTERVAL_GENERATION.get();
        NATIVE_INTERVAL_IO_EXECUTOR.execute(() ->
            recordNativeIntervalSync(appCtx, audioId, startSec, endSec, exoDurationSec, naturalEnded, false, capturedGen)
        );
    }

    private static void recordNativeIntervalSync(
            Context ctx,
            String audioId,
            double startSec,
            double endSec,
            double exoDurationSec,
            boolean naturalEnded,
            boolean forceCommit,
            long expectedGeneration
    ) {
        synchronized (TELEMETRY_LOCK) {
            if (!forceCommit && expectedGeneration >= 0L && NATIVE_INTERVAL_GENERATION.get() != expectedGeneration) {
                return;
            }
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
                JSONObject root = new JSONObject(prefs.getString(KEY_NATIVE_INTERVALS_JSON, "{}"));
                JSONObject entry = root.optJSONObject(audioId);
                boolean isNewEntry = (entry == null);
                if (isNewEntry) {
                    entry = new JSONObject();
                }
                JSONArray existing = entry.optJSONArray("intervals");
                JSONArray updated = mergeIntervalsNative(existing, startSec, endSec);
                entry.put("intervals", updated);
                if (endSec > 0.0) {
                    double roundedEnd = Math.round(endSec * 1000.0) / 1000.0;
                    double prevPos = entry.optDouble("lastPositionSec", 0.0);
                    if (forceCommit || isNewEntry || roundedEnd >= prevPos) {
                        entry.put("lastPositionSec", roundedEnd);
                    }
                }
                if (exoDurationSec > 0.0) {
                    entry.put("exoDurationSec", Math.round(exoDurationSec * 1000.0) / 1000.0);
                }
                if (naturalEnded) {
                    entry.put("naturalEnded", true);
                }
                entry.put("updatedAtMs", System.currentTimeMillis());
                root.put(audioId, entry);
                SharedPreferences.Editor ed = prefs.edit().putString(KEY_NATIVE_INTERVALS_JSON, root.toString());
                if (forceCommit) {
                    ed.commit();
                } else {
                    ed.apply();
                }
            } catch (JSONException e) {
                Log.e(TAG, "Erro ao gravar intervalo nativo: " + e.getMessage());
            }
        }
    }

    public static String getNativeIntervalsSnapshotJson(Context ctx) {
        if (ctx == null) return "{}";
        synchronized (TELEMETRY_LOCK) {
            SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
            return prefs.getString(KEY_NATIVE_INTERVALS_JSON, "{}");
        }
    }

    public static String getNativeIntervalsForAudioJson(Context ctx, String audioId) {
        if (ctx == null || audioId == null || audioId.isEmpty()) return "[]";
        synchronized (TELEMETRY_LOCK) {
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
                JSONObject root = new JSONObject(prefs.getString(KEY_NATIVE_INTERVALS_JSON, "{}"));
                JSONObject entry = root.optJSONObject(audioId);
                if (entry != null) {
                    JSONArray ivs = entry.optJSONArray("intervals");
                    if (ivs != null) return ivs.toString();
                }
            } catch (JSONException ignored) {}
            return "[]";
        }
    }

    public static void clearNativeIntervalsForAudio(Context ctx, String audioId) {
        if (ctx == null || audioId == null || audioId.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            NATIVE_INTERVAL_GENERATION.incrementAndGet();
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
                JSONObject root = new JSONObject(prefs.getString(KEY_NATIVE_INTERVALS_JSON, "{}"));
                if (root.has(audioId)) {
                    root.remove(audioId);
                    prefs.edit().putString(KEY_NATIVE_INTERVALS_JSON, root.toString()).commit();
                }
            } catch (JSONException ignored) {}
        }
    }

    public static void clearNativeIntervalsForAudios(Context ctx, List<String> audioIds) {
        if (ctx == null || audioIds == null || audioIds.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            NATIVE_INTERVAL_GENERATION.incrementAndGet();
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
                JSONObject root = new JSONObject(prefs.getString(KEY_NATIVE_INTERVALS_JSON, "{}"));
                boolean changed = false;
                for (String audioId : audioIds) {
                    if (audioId != null && !audioId.isEmpty() && root.has(audioId)) {
                        root.remove(audioId);
                        changed = true;
                    }
                }
                if (changed) {
                    prefs.edit().putString(KEY_NATIVE_INTERVALS_JSON, root.toString()).commit();
                }
            } catch (JSONException ignored) {}
        }
    }

    public static void clearAllNativeIntervals(Context ctx) {
        if (ctx == null) return;
        synchronized (TELEMETRY_LOCK) {
            NATIVE_INTERVAL_GENERATION.incrementAndGet();
            SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
            prefs.edit().putString(KEY_NATIVE_INTERVALS_JSON, "{}").commit();
        }
    }

    private void persistOfflineTelemetryEvent(JSONObject data, boolean forceSyncCommit) {
        synchronized (TELEMETRY_LOCK) {
        try {
            SharedPreferences prefs = getSharedPreferences(TELEMETRY_PREFS, Context.MODE_PRIVATE);
            long nextSeq = prefs.getLong(KEY_NEXT_SEQ_ID, 1L);
            String eventId = "evt_" + nextSeq + "_" + UUID.randomUUID().toString().substring(0, 8);
            data.put("seqId", nextSeq);
            data.put("eventId", eventId);
            data.put("emittedAtMs", System.currentTimeMillis());

            JSONArray arr = new JSONArray(prefs.getString(KEY_PENDING_EVENTS, "[]"));
            JSONArray updated = compactAndBoundTelemetryQueue(arr, data);

            SharedPreferences.Editor editor = prefs.edit()
                    .putLong(KEY_NEXT_SEQ_ID, nextSeq + 1L)
                    .putString(KEY_PENDING_EVENTS, updated.toString());
            if (forceSyncCommit) {
                editor.commit();
            } else {
                editor.apply();
            }
        } catch (JSONException e) {
            Log.e(TAG, "Erro ao persistir telemetria diretamente no serviço: " + e.getMessage());
        }
        }
    }

    private void emitTick(String audioId, double startSec, double endSec, float rate, double wallClockDeltaSec) {
        if (telemetryListener != null) {
            telemetryListener.onPlaybackProgressTick(audioId, startSec, endSec, rate, wallClockDeltaSec);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "tick");
            obj.put("audioId", audioId);
            obj.put("startSec", startSec);
            obj.put("endSec", endSec);
            obj.put("playbackRate", rate);
            obj.put("wallClockDeltaSec", wallClockDeltaSec);
            persistOfflineTelemetryEvent(obj, !"tick".equals(obj.optString("type", "")));
        } catch (JSONException ignored) {}
    }

    private void emitNaturalEnded(String audioId, double finalPosSec, double durSec) {
        if (telemetryListener != null) {
            telemetryListener.onTrackNaturalEnded(audioId, finalPosSec, durSec);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "naturalEnded");
            obj.put("audioId", audioId);
            obj.put("finalPositionSec", finalPosSec);
            obj.put("durationSec", durSec);
            obj.put("nativeIntervalsJson", getNativeIntervalsForAudioJson(StudyAudioMediaService.this, audioId));
            persistOfflineTelemetryEvent(obj, !"tick".equals(obj.optString("type", "")));
        } catch (JSONException ignored) {}
    }

    private void emitStateChanged(String audioId, boolean isPlaying, double posSec) {
        if (telemetryListener != null) {
            telemetryListener.onPlaybackStateChanged(audioId, isPlaying, posSec);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "stateChanged");
            obj.put("audioId", audioId);
            obj.put("isPlaying", isPlaying);
            obj.put("currentPositionSec", posSec);
            persistOfflineTelemetryEvent(obj, !"tick".equals(obj.optString("type", "")));
        } catch (JSONException ignored) {}
    }

    private void emitTimerEvent(String eventType, String audioId, double posSec, String phase, long phaseEndsAtMs) {
        if (telemetryListener != null) {
            telemetryListener.onNativeTimerEvent(eventType, audioId, posSec, phase, phaseEndsAtMs);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", eventType);
            obj.put("audioId", audioId != null ? audioId : JSONObject.NULL);
            obj.put("currentPositionSec", posSec);
            obj.put("phase", phase != null ? phase : "");
            obj.put("phaseEndsAtMs", phaseEndsAtMs);
            persistOfflineTelemetryEvent(obj, true);
        } catch (JSONException ignored) {}
    }

    private void emitAudioFocusInterruption(String state, double pausedAtSec) {
        if (telemetryListener != null) {
            telemetryListener.onAudioFocusInterruption(state, pausedAtSec);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "audioFocusInterruption");
            obj.put("interruptionState", state);
            obj.put("pausedAtSec", pausedAtSec);
            persistOfflineTelemetryEvent(obj, true);
        } catch (JSONException ignored) {}
    }

    private void emitManualSkipped(String previousAudioId, String nextAudioId, double stoppedPositionSec) {
        if (telemetryListener != null) {
            telemetryListener.onTrackManualSkipped(previousAudioId, nextAudioId, stoppedPositionSec);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "manualSkipped");
            obj.put("previousAudioId", previousAudioId);
            obj.put("nextAudioId", nextAudioId != null ? nextAudioId : JSONObject.NULL);
            obj.put("stoppedPositionSec", stoppedPositionSec);
            persistOfflineTelemetryEvent(obj, true);
        } catch (JSONException ignored) {}
    }

    public static boolean isAutoPlayNextEnabled() {
        return autoPlayNextEnabled;
    }

    public static void setAutoPlayNext(boolean enabled) {
        autoPlayNextEnabled = enabled;
        StudyAudioMediaService instance = activeInstance;
        if (instance != null && instance.player != null) {
            instance.progressHandler.post(() -> {
                if (instance.player != null) {
                    instance.player.setPauseAtEndOfMediaItems(!enabled);
                }
            });
        }
    }

    public static void setLoopAB(String audioId, double pointASec, double pointBSec) {
        if (audioId == null || pointASec < 0.0 || pointBSec <= pointASec + 0.5) {
            clearLoopAB();
            return;
        }
        loopAudioId = audioId;
        loopPointASec = pointASec;
        loopPointBSec = pointBSec;
        StudyAudioMediaService instance = activeInstance;
        if (instance != null && instance.player != null) {
            instance.progressHandler.post(() -> {
                if (instance.player != null) {
                    long targetMs = Math.max(0L, Math.round(pointASec * 1000));
                    instance.player.seekTo(targetMs);
                    instance.lastRecordedPositionSec = pointASec;
                }
            });
        }
    }

    public static void clearLoopAB() {
        loopAudioId = null;
        loopPointASec = -1.0;
        loopPointBSec = -1.0;
    }

    public static void setSleepTimer(Context ctx, String mode, int durationMin) {
        if (mode == null || "off".equalsIgnoreCase(mode)) {
            sleepTimerMode = "off";
            sleepTimerExpiresAtMs = 0L;
        } else if ("end_track".equalsIgnoreCase(mode)) {
            sleepTimerMode = "end_track";
            sleepTimerExpiresAtMs = 0L;
        } else {
            sleepTimerMode = "timed";
            sleepTimerExpiresAtMs = System.currentTimeMillis() + Math.max(1, durationMin) * 60_000L;
        }
        persistTimersState(ctx);
        StudyAudioMediaService instance = activeInstance;
        if (instance != null) {
            instance.ensureNativeTimersLoop();
        }
    }

    public static void startPomodoro(Context ctx, int focusMin, int breakMin) {
        pomodoroActive = true;
        pomodoroPhase = "focus";
        pomodoroFocusMin = Math.max(1, focusMin);
        pomodoroBreakMin = Math.max(1, breakMin);
        pomodoroPhaseEndsAtMs = System.currentTimeMillis() + pomodoroFocusMin * 60_000L;
        persistTimersState(ctx);
        StudyAudioMediaService instance = activeInstance;
        if (instance != null) {
            instance.ensureNativeTimersLoop();
        }
    }

    public static void stopPomodoro(Context ctx) {
        pomodoroActive = false;
        pomodoroPhase = "focus";
        pomodoroPhaseEndsAtMs = 0L;
        persistTimersState(ctx);
    }


    private void saveTrackPositionSec(String audioId, double positionSec) {
        if (audioId == null || audioId.isEmpty() || positionSec <= 0.0) return;
        SharedPreferences prefs = getSharedPreferences(TRACK_POSITIONS_PREFS, Context.MODE_PRIVATE);
        prefs.edit().putString("pos_" + audioId, String.valueOf(Math.max(0.0, positionSec))).commit();
    }

    private double getSavedTrackPositionSec(String audioId) {
        if (audioId == null || audioId.isEmpty()) return 0.0;
        SharedPreferences prefs = getSharedPreferences(TRACK_POSITIONS_PREFS, Context.MODE_PRIVATE);
        String raw = prefs.getString("pos_" + audioId, null);
        if (raw == null || raw.isEmpty()) return 0.0;
        try {
            return Math.max(0.0, Double.parseDouble(raw));
        } catch (NumberFormatException ignored) {
            return 0.0;
        }
    }

    private void clearSavedTrackPosition(String audioId) {
        if (audioId == null || audioId.isEmpty()) return;
        SharedPreferences prefs = getSharedPreferences(TRACK_POSITIONS_PREFS, Context.MODE_PRIVATE);
        prefs.edit().remove("pos_" + audioId).commit();
    }

    private void applyPendingTrackRestoreIfReady() {
        if (player == null || pendingRestoreAudioId == null || pendingRestorePosMs <= 0L) return;
        MediaItem item = player.getCurrentMediaItem();
        if (item == null || !pendingRestoreAudioId.equals(item.mediaId)) return;
        if (player.getPlaybackState() != Player.STATE_READY) return;

        long targetMs = pendingRestorePosMs;
        long durMs = player.getDuration();
        // Alternativa A: retrocesso de segurança de 3s somente em faixas interrompidas manualmente perto do fim
        if (durMs > 0L && (durMs - targetMs) < 3000L) {
            targetMs = Math.max(0L, targetMs - 3000L);
        }
        pendingRestoreAudioId = null;
        pendingRestorePosMs = -1L;
        player.seekTo(targetMs);
        lastRecordedPositionSec = targetMs / 1000.0;
        persistSessionCheckpoint(true);
    }

    private static String mapRepeatModeStr(int repeatMode) {
        if (repeatMode == Player.REPEAT_MODE_ONE) return "one";
        if (repeatMode == Player.REPEAT_MODE_ALL) return "all";
        return "none";
    }

    private static int mapRepeatModeFromStr(String mode) {
        if ("one".equalsIgnoreCase(mode)) return Player.REPEAT_MODE_ONE;
        if ("all".equalsIgnoreCase(mode)) return Player.REPEAT_MODE_ALL;
        return Player.REPEAT_MODE_OFF;
    }

    private static File resolveSafeAudioFile(File filesDir, String relativePath) throws java.io.IOException {
        if (relativePath == null) {
            throw new SecurityException("Caminho de áudio ausente.");
        }
        String clean = relativePath.trim();
        if (clean.isEmpty() || clean.contains("..") || clean.contains("\\") || clean.startsWith("/") || clean.indexOf('\0') >= 0) {
            throw new SecurityException("Caminho inseguro bloqueado: " + relativePath);
        }
        if (!SAFE_AUDIO_REL_PATH_PATTERN.matcher(clean).matches()) {
            throw new SecurityException("Caminho ou extensão de áudio inválida: " + relativePath);
        }
        File audiosRoot = new File(filesDir, "audios").getCanonicalFile();
        File target = new File(filesDir, clean).getCanonicalFile();
        String rootPrefix = audiosRoot.getPath() + File.separator;
        if (!target.getPath().startsWith(rootPrefix)) {
            throw new SecurityException("Caminho fora do diretório privado audios/: " + relativePath);
        }
        return target;
    }

    /**
     * Persiste de forma segura a fila ativa (caminhos relativos, títulos e matérias)
     * para permitir retomada autônoma via Media3 onPlaybackResumption() após encerramento do serviço.
     */
    public static void persistQueueSnapshot(
            Context ctx,
            JSONArray queueItems,
            int startIndex,
            double positionSec,
            float playbackRate,
            String repeatMode,
            boolean autoPlayNext
    ) {
        if (ctx == null || queueItems == null || queueItems.length() == 0) return;
        try {
            int safeIndex = Math.max(0, Math.min(startIndex, queueItems.length() - 1));
            JSONObject activeObj = queueItems.optJSONObject(safeIndex);
            String activeId = activeObj != null ? activeObj.optString("id", "") : "";
            float safeRate = (playbackRate >= 0.5f && playbackRate <= 3.0f) ? playbackRate : 1.0f;
            String safeRepeat = ("one".equalsIgnoreCase(repeatMode) || "all".equalsIgnoreCase(repeatMode)) ? repeatMode.toLowerCase(java.util.Locale.US) : "none";
            SharedPreferences prefs = ctx.getSharedPreferences(SESSION_CHECKPOINT_PREFS, Context.MODE_PRIVATE);
            SharedPreferences.Editor editor = prefs.edit()
                    .putString(KEY_PERSISTED_QUEUE_JSON, queueItems.toString())
                    .putInt("startIndex", safeIndex)
                    .putString("positionSec", String.valueOf(Math.max(0.0, positionSec)))
                    .putFloat("playbackRate", safeRate)
                    .putString("repeatMode", safeRepeat)
                    .putBoolean("autoPlayNext", autoPlayNext)
                    .putLong("savedAtMs", System.currentTimeMillis());
            if (!activeId.isEmpty()) {
                editor.putString("activeAudioId", activeId);
            }
            editor.commit();
        } catch (Exception e) {
            Log.e(TAG, "Erro ao persistir fila para retomada nativa: " + e.getMessage());
        }
    }

    /**
     * Persiste checkpoint da sessão ativa diretamente em SharedPreferences (independente da WebView),
     * garantindo recuperação após remoção dos recentes, kill do Android ou Force Stop.
     */
    private void persistSessionCheckpoint(boolean force) {
        if (player == null) return;
        long nowMs = System.currentTimeMillis();
        if (!force && (nowMs - lastCheckpointSavedAtMs) < CHECKPOINT_THROTTLE_MS) return;
        MediaItem item = player.getCurrentMediaItem();
        String audioId = item != null ? item.mediaId : currentActiveAudioId;
        if (audioId == null || audioId.isEmpty()) return;

        double posSec = Math.max(0.0, player.getCurrentPosition() / 1000.0);
        float rate = player.getPlaybackParameters().speed;
        String repMode = mapRepeatModeStr(player.getRepeatMode());

        int currentIdx = Math.max(0, player.getCurrentMediaItemIndex());
        SharedPreferences prefs = getSharedPreferences(SESSION_CHECKPOINT_PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit()
                .putString("activeAudioId", audioId)
                .putInt("startIndex", currentIdx)
                .putString("positionSec", String.valueOf(posSec))
                .putFloat("playbackRate", rate)
                .putString("repeatMode", repMode)
                .putBoolean("autoPlayNext", autoPlayNextEnabled)
                .putBoolean("wasPlaying", player.isPlaying())
                .putLong("savedAtMs", nowMs);
        if (force) {
            editor.commit();
        } else {
            editor.apply();
        }
        lastCheckpointSavedAtMs = nowMs;
    }

    public static Bundle getPersistedSessionCheckpoint(Context ctx) {
        Bundle b = new Bundle();
        if (ctx == null) return b;
        SharedPreferences prefs = ctx.getSharedPreferences(SESSION_CHECKPOINT_PREFS, Context.MODE_PRIVATE);
        String activeId = prefs.getString("activeAudioId", null);
        if (activeId == null || activeId.isEmpty()) return b;
        double posSec = 0.0;
        try {
            posSec = Double.parseDouble(prefs.getString("positionSec", "0"));
        } catch (NumberFormatException ignored) {}
        b.putBoolean("hasCheckpoint", true);
        b.putString("activeAudioId", activeId);
        b.putDouble("positionSec", Math.max(0.0, posSec));
        b.putFloat("playbackRate", prefs.getFloat("playbackRate", 1.0f));
        b.putString("repeatMode", prefs.getString("repeatMode", "none"));
        b.putBoolean("autoPlayNext", prefs.getBoolean("autoPlayNext", true));
        b.putBoolean("wasPlaying", prefs.getBoolean("wasPlaying", false));
        b.putLong("savedAtMs", prefs.getLong("savedAtMs", 0L));
        return b;
    }

    public static Bundle getTimersSnapshot(Context ctx) {
        if (ctx != null && !pomodoroActive && "off".equals(sleepTimerMode)) {
            restoreTimersState(ctx);
        }
        Bundle b = new Bundle();
        b.putString("loopAudioId", loopAudioId);
        b.putDouble("loopPointASec", loopPointASec);
        b.putDouble("loopPointBSec", loopPointBSec);
        b.putString("sleepTimerMode", sleepTimerMode);
        b.putLong("sleepTimerExpiresAtMs", sleepTimerExpiresAtMs);
        b.putBoolean("pomodoroActive", pomodoroActive);
        b.putString("pomodoroPhase", pomodoroPhase);
        b.putInt("pomodoroFocusMin", pomodoroFocusMin);
        b.putInt("pomodoroBreakMin", pomodoroBreakMin);
        b.putLong("pomodoroPhaseEndsAtMs", pomodoroPhaseEndsAtMs);
        return b;
    }

    private static void persistTimersState(Context ctx) {
        if (ctx == null) return;
        SharedPreferences prefs = ctx.getSharedPreferences(TIMERS_PREFS, Context.MODE_PRIVATE);
        prefs.edit()
                .putString("sleepTimerMode", sleepTimerMode)
                .putLong("sleepTimerExpiresAtMs", sleepTimerExpiresAtMs)
                .putBoolean("pomodoroActive", pomodoroActive)
                .putString("pomodoroPhase", pomodoroPhase)
                .putInt("pomodoroFocusMin", pomodoroFocusMin)
                .putInt("pomodoroBreakMin", pomodoroBreakMin)
                .putLong("pomodoroPhaseEndsAtMs", pomodoroPhaseEndsAtMs)
                .commit();
    }

    private static void restoreTimersState(Context ctx) {
        if (ctx == null) return;
        SharedPreferences prefs = ctx.getSharedPreferences(TIMERS_PREFS, Context.MODE_PRIVATE);
        sleepTimerMode = prefs.getString("sleepTimerMode", "off");
        sleepTimerExpiresAtMs = prefs.getLong("sleepTimerExpiresAtMs", 0L);
        pomodoroActive = prefs.getBoolean("pomodoroActive", false);
        pomodoroPhase = prefs.getString("pomodoroPhase", "focus");
        pomodoroFocusMin = prefs.getInt("pomodoroFocusMin", 25);
        pomodoroBreakMin = prefs.getInt("pomodoroBreakMin", 5);
        pomodoroPhaseEndsAtMs = prefs.getLong("pomodoroPhaseEndsAtMs", 0L);
    }

    private void ensureNativeTimersLoop() {
        progressHandler.removeCallbacks(nativeTimersRunnable);
        if (pomodoroActive || "timed".equals(sleepTimerMode)) {
            progressHandler.post(nativeTimersRunnable);
        }
    }

    private final Runnable nativeTimersRunnable = new Runnable() {
        @Override
        public void run() {
            long nowMs = System.currentTimeMillis();
            boolean keepRunning = false;

            // 1. Temporizador de sono por tempo fixo (pausa diretamente o ExoPlayer mesmo com tela bloqueada)
            if ("timed".equals(sleepTimerMode) && sleepTimerExpiresAtMs > 0L) {
                if (nowMs >= sleepTimerExpiresAtMs) {
                    double posSec = player != null ? (player.getCurrentPosition() / 1000.0) : lastRecordedPositionSec;
                    if (player != null && player.isPlaying()) {
                        player.pause();
                        persistSessionCheckpoint(true);
                    }
                    sleepTimerMode = "off";
                    sleepTimerExpiresAtMs = 0L;
                    persistTimersState(StudyAudioMediaService.this);
                    emitTimerEvent("sleepTimerTriggered", currentActiveAudioId, posSec, "off", 0L);
                } else {
                    keepRunning = true;
                }
            }

            // 2. Pomodoro nativo (pausa o ExoPlayer ao fim do bloco de foco e persiste transição)
            if (pomodoroActive && pomodoroPhaseEndsAtMs > 0L) {
                keepRunning = true;
                if (nowMs >= pomodoroPhaseEndsAtMs) {
                    double posSec = player != null ? (player.getCurrentPosition() / 1000.0) : lastRecordedPositionSec;
                    if ("focus".equals(pomodoroPhase)) {
                        if (player != null && player.isPlaying()) {
                            player.pause();
                            persistSessionCheckpoint(true);
                        }
                        pomodoroPhase = "break";
                        pomodoroPhaseEndsAtMs = nowMs + pomodoroBreakMin * 60_000L;
                    } else {
                        pomodoroPhase = "focus";
                        pomodoroPhaseEndsAtMs = nowMs + pomodoroFocusMin * 60_000L;
                    }
                    persistTimersState(StudyAudioMediaService.this);
                    emitTimerEvent("pomodoroPhaseChanged", currentActiveAudioId, posSec, pomodoroPhase, pomodoroPhaseEndsAtMs);
                }
            }

            if (keepRunning) {
                progressHandler.postDelayed(this, 1000);
            }
        }
    };

    private final Runnable progressTickRunnable = new Runnable() {
        @Override
        public void run() {
            if (player != null && player.isPlaying()) {
                MediaItem currentItem = player.getCurrentMediaItem();
                if (currentItem != null) {
                    String audioId = currentItem.mediaId;
                    double nowSec = player.getCurrentPosition() / 1000.0;
                    float rate = player.getPlaybackParameters().speed;

                    // Loop A-B nativo direto no ExoPlayer (não depende da WebView estar ativa)
                    if (loopAudioId != null
                            && loopAudioId.equals(audioId)
                            && loopPointASec >= 0.0
                            && loopPointBSec > loopPointASec
                            && nowSec >= loopPointBSec) {
                        long targetMs = Math.max(0L, Math.round(loopPointASec * 1000));
                        player.seekTo(targetMs);
                        lastRecordedPositionSec = loopPointASec;
                        if (telemetryListener != null) {
                            telemetryListener.onNativeTimerEvent("loopJump", audioId, loopPointASec, "loop", 0L);
                        }
                        progressHandler.postDelayed(this, 250);
                        return;
                    }

                    if (pendingRestoreAudioId != null && pendingRestoreAudioId.equals(audioId)) {
                        applyPendingTrackRestoreIfReady();
                        progressHandler.postDelayed(this, 200);
                        return;
                    }
                    long durMs = player.getDuration();
                    if (durMs > 0L) {
                        currentTrackDurationSec = durMs / 1000.0;
                    }
                    long nowWallMs = SystemClock.elapsedRealtime();
                    double wallClockDeltaSec = (lastTickWallClockMs > 0L)
                            ? Math.max(0.05, Math.min(3600.0, (nowWallMs - lastTickWallClockMs) / 1000.0))
                            : 1.05;
                    if (audioId.equals(currentActiveAudioId) && nowSec > lastRecordedPositionSec) {
                        // Qualquer seek dispara onPositionDiscontinuity(DISCONTINUITY_REASON_SEEK) na Main Thread;
                        // o avanço aqui é reprodução contínua real e protege contra micro-jitter de AudioTrack/Bluetooth
                        double audioDeltaSec = nowSec - lastRecordedPositionSec;
                        double effectiveWallSec = wallClockDeltaSec;
                        double safeRate = Math.max(0.5, rate);
                        double neededWallSec = (audioDeltaSec / safeRate) + 0.05;
                        if (neededWallSec > effectiveWallSec) {
                            effectiveWallSec = Math.min(3600.0, neededWallSec);
                        }
                        recordNativeInterval(StudyAudioMediaService.this, audioId, lastRecordedPositionSec, nowSec, currentTrackDurationSec, false, false);
                        emitTick(audioId, lastRecordedPositionSec, nowSec, rate, effectiveWallSec);
                    }
                    currentActiveAudioId = audioId;
                    lastRecordedPositionSec = nowSec;
                    lastTickWallClockMs = nowWallMs;
                    persistSessionCheckpoint(false);
                }
                boolean loopActive = (loopAudioId != null && loopPointASec >= 0.0 && loopPointBSec > loopPointASec);
                progressHandler.postDelayed(this, loopActive ? LOOP_AB_TICK_INTERVAL_MS : PROGRESS_TICK_INTERVAL_MS);
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        restoreTimersState(this);

        AudioAttributes audioAttributes = new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
                .build();

        player = new ExoPlayer.Builder(this)
                .setAudioAttributes(audioAttributes, /* handleAudioFocus= */ true)
                .setHandleAudioBecomingNoisy(true)
                .setWakeMode(C.WAKE_MODE_LOCAL)
                .build();

        player.setPauseAtEndOfMediaItems(!autoPlayNextEnabled);

        player.addListener(new Player.Listener() {
            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                if (player == null) return;
                MediaItem item = player.getCurrentMediaItem();
                String audioId = item != null ? item.mediaId : currentActiveAudioId;
                double posSec = player.getCurrentPosition() / 1000.0;

                if (isPlaying) {
                    boolean sameTrack = (audioId != null && audioId.equals(currentActiveAudioId));
                    if (sameTrack) {
                        // Se não houve seek, preserva lastRecordedPositionSec quando posSec avançou <= 2.5s
                        // (latência de início/retomada de Bluetooth, AudioTrack ou buffering), fechando sem lacuna
                        if (posSec < lastRecordedPositionSec || (posSec - lastRecordedPositionSec) > 2.5) {
                            lastRecordedPositionSec = posSec;
                        }
                    } else {
                        currentActiveAudioId = audioId;
                        // Nova faixa iniciando do começo com latência de decoder/Bluetooth (<= 2.5s): ancora em 0.0
                        if (pendingRestoreAudioId == null && posSec > 0.0 && posSec <= 2.5) {
                            lastRecordedPositionSec = 0.0;
                        } else {
                            lastRecordedPositionSec = posSec;
                        }
                    }
                    lastTickWallClockMs = SystemClock.elapsedRealtime();
                    progressHandler.removeCallbacks(progressTickRunnable);
                    progressHandler.post(progressTickRunnable);
                } else {
                    // Flush obrigatório da fração final reproduzida antes de pausar/notificação/foco de áudio
                    if (audioId != null && audioId.equals(currentActiveAudioId) && posSec > lastRecordedPositionSec && pendingRestoreAudioId == null) {
                        long nowWallMs = SystemClock.elapsedRealtime();
                        double flushWall = (lastTickWallClockMs > 0L)
                                ? Math.max(0.05, Math.min(3600.0, (nowWallMs - lastTickWallClockMs) / 1000.0))
                                : 1.05;
                        float rate = player.getPlaybackParameters().speed;
                        double neededWall = ((posSec - lastRecordedPositionSec) / Math.max(0.5, rate)) + 0.05;
                        if (neededWall > flushWall) {
                            flushWall = Math.min(3600.0, neededWall);
                        }
                        recordNativeInterval(StudyAudioMediaService.this, audioId, lastRecordedPositionSec, posSec, currentTrackDurationSec, false, true);
                        emitTick(audioId, lastRecordedPositionSec, posSec, rate, flushWall);
                        lastRecordedPositionSec = posSec;
                    }
                    lastTickWallClockMs = 0L;
                    progressHandler.removeCallbacks(progressTickRunnable);
                }

                persistSessionCheckpoint(true);
                if (audioId != null) {
                    emitStateChanged(audioId, isPlaying, posSec);
                }
            }

            @Override
            public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                if (player == null) return;
                double posSec = player.getCurrentPosition() / 1000.0;
                if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) {
                    persistSessionCheckpoint(true);
                    emitAudioFocusInterruption("AUDIO_FOCUS_LOST_CALL_OR_ALARM", posSec);
                } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) {
                    persistSessionCheckpoint(true);
                    emitAudioFocusInterruption("HEADPHONES_DISCONNECTED", posSec);
                }
            }

            @Override
            public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
                if (player == null) return;
                String nextAudioId = mediaItem != null ? mediaItem.mediaId : null;

                double restoredNextPosSec = 0.0;
                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO && currentActiveAudioId != null) {
                    clearSavedTrackPosition(currentActiveAudioId);
                    double endedPosSec = lastRecordedPositionSec;
                    double endedDurSec = currentTrackDurationSec > 0.0 ? currentTrackDurationSec : lastRecordedPositionSec;
                    if (currentActiveAudioId.equals(lastAutoEndedAudioId) && lastAutoEndedPosSec > 0.0) {
                        endedPosSec = Math.max(endedPosSec, lastAutoEndedPosSec);
                        if (lastAutoEndedDurSec > 0.0) {
                            endedDurSec = lastAutoEndedDurSec;
                        }
                    }
                    lastAutoEndedAudioId = null;
                    lastAutoEndedPosSec = 0.0;
                    lastAutoEndedDurSec = 0.0;
                    recordNativeInterval(StudyAudioMediaService.this, currentActiveAudioId, lastRecordedPositionSec, Math.max(endedPosSec, endedDurSec), endedDurSec, true, true);
                    emitNaturalEnded(currentActiveAudioId, Math.max(endedPosSec, endedDurSec), endedDurSec);
                    // Restaura posição salva da próxima faixa no Modo Intercalado também em transição automática
                    if (nextAudioId != null && !nextAudioId.equals(currentActiveAudioId)) {
                        double savedNext = getSavedTrackPositionSec(nextAudioId);
                        if (savedNext > 0.5) {
                            pendingRestoreAudioId = nextAudioId;
                            pendingRestorePosMs = Math.max(0L, Math.round(savedNext * 1000.0));
                            restoredNextPosSec = savedNext;
                            progressHandler.post(() -> applyPendingTrackRestoreIfReady());
                        } else {
                            pendingRestoreAudioId = null;
                            pendingRestorePosMs = -1L;
                        }
                    }
                    // Temporizador de sono "fim da faixa" nativo: pausa imediatamente ao concluir a faixa atual
                    if ("end_track".equals(sleepTimerMode)) {
                        player.pause();
                        sleepTimerMode = "off";
                        sleepTimerExpiresAtMs = 0L;
                        persistTimersState(StudyAudioMediaService.this);
                        emitTimerEvent("sleepTimerTriggered", currentActiveAudioId, Math.max(endedPosSec, endedDurSec), "off", 0L);
                    }
                } else if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_SEEK && currentActiveAudioId != null) {
                    saveTrackPositionSec(currentActiveAudioId, lastRecordedPositionSec);
                    emitManualSkipped(currentActiveAudioId, nextAudioId, lastRecordedPositionSec);
                    if (nextAudioId != null && !nextAudioId.equals(currentActiveAudioId)) {
                        double savedNext = getSavedTrackPositionSec(nextAudioId);
                        if (savedNext > 0.5) {
                            pendingRestoreAudioId = nextAudioId;
                            pendingRestorePosMs = Math.max(0L, Math.round(savedNext * 1000.0));
                            restoredNextPosSec = savedNext;
                            progressHandler.post(() -> applyPendingTrackRestoreIfReady());
                        } else {
                            pendingRestoreAudioId = null;
                            pendingRestorePosMs = -1L;
                        }
                    }
                }

                if (loopAudioId != null && !loopAudioId.equals(nextAudioId)) {
                    clearLoopAB();
                }

                if (pendingRestoreAudioId != null && !pendingRestoreAudioId.equals(nextAudioId)) {
                    pendingRestoreAudioId = null;
                    pendingRestorePosMs = -1L;
                }
                currentActiveAudioId = nextAudioId;
                long nextDurMs = player.getDuration();
                currentTrackDurationSec = nextDurMs > 0L ? (nextDurMs / 1000.0) : 0.0;
                lastRecordedPositionSec = restoredNextPosSec;
                lastTickWallClockMs = SystemClock.elapsedRealtime();
                if (player.isPlaying()) {
                    progressHandler.removeCallbacks(progressTickRunnable);
                    progressHandler.postDelayed(progressTickRunnable, PROGRESS_TICK_INTERVAL_MS);
                }
                persistSessionCheckpoint(true);
            }

            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (playbackState == Player.STATE_BUFFERING) {
                    lastTickWallClockMs = 0L;
                }
                if (playbackState == Player.STATE_READY) {
                    long readyDurMs = player.getDuration();
                    if (readyDurMs > 0L) {
                        currentTrackDurationSec = readyDurMs / 1000.0;
                    }
                    applyPendingTrackRestoreIfReady();
                }
                if (playbackState == Player.STATE_ENDED && currentActiveAudioId != null) {
                    clearSavedTrackPosition(currentActiveAudioId);
                    double durSec = player.getDuration() > 0 ? player.getDuration() / 1000.0 : Math.max(currentTrackDurationSec, lastRecordedPositionSec);
                    double finalPosSec = Math.max(player.getCurrentPosition() / 1000.0, durSec);
                    if (finalPosSec > lastRecordedPositionSec) {
                        float rate = player.getPlaybackParameters().speed;
                        double flushWall = Math.max(1.05, ((finalPosSec - lastRecordedPositionSec) / Math.max(0.5, rate)) + 0.15);
                        recordNativeInterval(StudyAudioMediaService.this, currentActiveAudioId, lastRecordedPositionSec, finalPosSec, durSec, true, true);
                        emitTick(currentActiveAudioId, lastRecordedPositionSec, finalPosSec, rate, flushWall);
                        lastRecordedPositionSec = finalPosSec;
                    } else {
                        recordNativeInterval(StudyAudioMediaService.this, currentActiveAudioId, 0.0, 0.0, durSec, true, true);
                    }
                    emitNaturalEnded(currentActiveAudioId, finalPosSec, durSec);
                    if ("end_track".equals(sleepTimerMode)) {
                        sleepTimerMode = "off";
                        sleepTimerExpiresAtMs = 0L;
                        persistTimersState(StudyAudioMediaService.this);
                        emitTimerEvent("sleepTimerTriggered", currentActiveAudioId, finalPosSec, "off", 0L);
                    }
                }
            }

            @Override
            public void onPositionDiscontinuity(
                    @NonNull Player.PositionInfo oldPosition,
                    @NonNull Player.PositionInfo newPosition,
                    int reason
            ) {
                if (reason == Player.DISCONTINUITY_REASON_AUTO_TRANSITION) {
                    // Flush obrigatório do trecho final da faixa encerrada automaticamente antes da troca de MediaItem
                    String oldAudioId = (oldPosition.mediaItem != null && oldPosition.mediaItem.mediaId != null && !oldPosition.mediaItem.mediaId.isEmpty())
                            ? oldPosition.mediaItem.mediaId
                            : currentActiveAudioId;
                    double exactOldPosSec = Math.max(0.0, oldPosition.positionMs / 1000.0);
                    double effectiveEndSec = Math.max(exactOldPosSec, currentTrackDurationSec);
                    if (oldAudioId != null && !oldAudioId.isEmpty() && effectiveEndSec > lastRecordedPositionSec && pendingRestoreAudioId == null) {
                        float rate = player.getPlaybackParameters().speed;
                        double flushWall = Math.max(1.05, ((effectiveEndSec - lastRecordedPositionSec) / Math.max(0.5, rate)) + 0.15);
                        recordNativeInterval(StudyAudioMediaService.this, oldAudioId, lastRecordedPositionSec, effectiveEndSec, Math.max(effectiveEndSec, currentTrackDurationSec), true, true);
                        emitTick(oldAudioId, lastRecordedPositionSec, effectiveEndSec, rate, flushWall);
                        lastRecordedPositionSec = effectiveEndSec;
                    }
                    lastAutoEndedAudioId = oldAudioId;
                    lastAutoEndedPosSec = effectiveEndSec;
                    lastAutoEndedDurSec = Math.max(effectiveEndSec, currentTrackDurationSec);
                } else if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                    double exactOldPosSec = Math.max(0.0, oldPosition.positionMs / 1000.0);
                    String oldAudioId = (oldPosition.mediaItem != null && oldPosition.mediaItem.mediaId != null && !oldPosition.mediaItem.mediaId.isEmpty())
                            ? oldPosition.mediaItem.mediaId
                            : currentActiveAudioId;
                    // Se estava tocando continuamente até o momento do seek, faz flush do trecho anterior ao salto
                    if (player.isPlaying() && oldAudioId != null && oldAudioId.equals(currentActiveAudioId)
                            && exactOldPosSec > lastRecordedPositionSec && pendingRestoreAudioId == null) {
                        float rate = player.getPlaybackParameters().speed;
                        double flushWall = Math.max(0.5, ((exactOldPosSec - lastRecordedPositionSec) / Math.max(0.5, rate)) + 0.1);
                        recordNativeInterval(StudyAudioMediaService.this, oldAudioId, lastRecordedPositionSec, exactOldPosSec, currentTrackDurationSec, false, true);
                        emitTick(oldAudioId, lastRecordedPositionSec, exactOldPosSec, rate, flushWall);
                    }
                    if (oldPosition.mediaItemIndex != newPosition.mediaItemIndex) {
                        // ExoPlayer dispara onPositionDiscontinuity ANTES de onMediaItemTransition:
                        // salva exatamente oldPosition.positionMs da faixa anterior antes de zerar para a nova faixa!
                        if (exactOldPosSec >= 1.5) {
                            lastRecordedPositionSec = exactOldPosSec;
                            if (oldAudioId != null && !oldAudioId.isEmpty()) {
                                saveTrackPositionSec(oldAudioId, exactOldPosSec);
                            }
                        } else {
                            lastRecordedPositionSec = exactOldPosSec;
                        }
                    } else if (pendingRestoreAudioId == null) {
                        lastRecordedPositionSec = newPosition.positionMs / 1000.0;
                        lastTickWallClockMs = SystemClock.elapsedRealtime();
                    }
                }
            }
        });

        ensureNativeTimersLoop();

        Intent sessionActivityIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pendingIntent = sessionActivityIntent != null
                ? PendingIntent.getActivity(
                    this,
                    0,
                    sessionActivityIntent,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                )
                : null;

        MediaSession.Builder sessionBuilder = new MediaSession.Builder(this, player)
                .setCallback(new StudyMediaSessionCallback());
        if (pendingIntent != null) {
            sessionBuilder.setSessionActivity(pendingIntent);
        }
        mediaSession = sessionBuilder.build();
    }

    private class StudyMediaSessionCallback implements MediaSession.Callback {
        @OptIn(markerClass = UnstableApi.class)
        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onPlaybackResumption(
                @NonNull MediaSession mediaSession,
                @NonNull MediaSession.ControllerInfo controller,
                boolean isForPlayback
        ) {
            SharedPreferences prefs = getSharedPreferences(SESSION_CHECKPOINT_PREFS, Context.MODE_PRIVATE);
            String rawQueue = prefs.getString(KEY_PERSISTED_QUEUE_JSON, null);
            if (rawQueue == null || rawQueue.isEmpty()) {
                return Futures.immediateFailedFuture(
                        new UnsupportedOperationException("Nenhuma fila salva para retomada de reprodução.")
                );
            }

            try {
                JSONArray queueArr = new JSONArray(rawQueue);
                File filesDir = getFilesDir();
                String savedActiveId = prefs.getString("activeAudioId", null);
                int savedStartIndex = prefs.getInt("startIndex", 0);
                double savedPosSec = 0.0;
                try {
                    savedPosSec = Math.max(0.0, Double.parseDouble(prefs.getString("positionSec", "0")));
                } catch (NumberFormatException ignored) {}
                float savedRate = prefs.getFloat("playbackRate", 1.0f);
                if (savedRate < 0.5f || savedRate > 3.0f) savedRate = 1.0f;
                String savedRepeatMode = prefs.getString("repeatMode", "none");
                boolean savedAutoPlayNext = prefs.getBoolean("autoPlayNext", true);

                List<MediaItem> items = new ArrayList<>();
                int matchedByIdIndex = -1;

                for (int i = 0; i < queueArr.length(); i++) {
                    JSONObject obj = queueArr.optJSONObject(i);
                    if (obj == null) continue;
                    String audioId = obj.optString("id", "");
                    String customName = obj.optString("customName", "Áudio");
                    String subjectName = obj.optString("subjectName", "Matéria");
                    String relativePath = obj.optString("relativePath", "");
                    if (audioId.isEmpty() || relativePath.isEmpty()) continue;

                    File targetFile;
                    try {
                        targetFile = resolveSafeAudioFile(filesDir, relativePath);
                    } catch (SecurityException | java.io.IOException secErr) {
                        Log.w(TAG, "Arquivo ignorado na retomada por caminho inválido: " + secErr.getMessage());
                        continue;
                    }
                    if (!targetFile.exists() || targetFile.length() == 0) {
                        continue;
                    }

                    MediaMetadata meta = new MediaMetadata.Builder()
                            .setTitle(customName)
                            .setArtist(subjectName)
                            .setAlbumTitle("Foco Áudio Concursos")
                            .build();
                    items.add(new MediaItem.Builder()
                            .setMediaId(audioId)
                            .setUri(Uri.fromFile(targetFile))
                            .setMediaMetadata(meta)
                            .build());

                    if (savedActiveId != null && savedActiveId.equals(audioId)) {
                        matchedByIdIndex = items.size() - 1;
                    }
                }

                if (items.isEmpty()) {
                    return Futures.immediateFailedFuture(
                            new UnsupportedOperationException("Nenhum arquivo físico disponível para retomada.")
                    );
                }

                int resolvedIndex = matchedByIdIndex >= 0
                        ? matchedByIdIndex
                        : Math.max(0, Math.min(savedStartIndex, items.size() - 1));
                long startPosMs = Math.max(0L, Math.round(savedPosSec * 1000.0));

                if (isForPlayback && player != null) {
                    autoPlayNextEnabled = savedAutoPlayNext;
                    player.setPauseAtEndOfMediaItems(!savedAutoPlayNext);
                    player.setRepeatMode(mapRepeatModeFromStr(savedRepeatMode));
                    player.setPlaybackParameters(new PlaybackParameters(savedRate));
                    currentActiveAudioId = items.get(resolvedIndex).mediaId;
                    lastRecordedPositionSec = startPosMs / 1000.0;
                }

                return Futures.immediateFuture(
                        new MediaSession.MediaItemsWithStartPosition(items, resolvedIndex, startPosMs)
                );
            } catch (Exception e) {
                Log.e(TAG, "Falha ao reconstruir fila em onPlaybackResumption: " + e.getMessage());
                return Futures.immediateFailedFuture(e);
            }
        }
    }

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return mediaSession;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        persistSessionCheckpoint(true);
        if (player != null && !player.getPlayWhenReady()) {
            stopSelf();
        }
    }

    @Override
    public void onDestroy() {
        persistSessionCheckpoint(true);
        progressHandler.removeCallbacks(progressTickRunnable);
        progressHandler.removeCallbacks(nativeTimersRunnable);
        if (mediaSession != null) {
            mediaSession.release();
            mediaSession = null;
        }
        if (player != null) {
            player.release();
            player = null;
        }
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onDestroy();
    }
}