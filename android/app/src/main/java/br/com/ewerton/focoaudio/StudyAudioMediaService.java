package br.com.ewerton.focoaudio;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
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
    private static final String TAG = "StudyAudioMediaService";
    private static final String TELEMETRY_PREFS = "StudyAudioNativeTelemetryPrefs";
    private static final String KEY_PENDING_EVENTS = "pending_events_json";
    private static final String KEY_NEXT_SEQ_ID = "next_seq_id";
    private static final int MAX_PENDING_TELEMETRY_EVENTS = 500;
    private static final double TICK_COALESCE_TOLERANCE_SEC = 0.35;
    private static final long PROGRESS_TICK_INTERVAL_MS = 1000L;
    private static final long LOOP_AB_TICK_INTERVAL_MS = 250L;
    private static final long CHECKPOINT_THROTTLE_MS = 5000L;
    private long lastCheckpointSavedAtMs = 0L;

    public interface NativePlaybackTelemetryListener {
        void onPlaybackProgressTick(String audioId, double startSec, double endSec, float playbackRate);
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
    private String currentActiveAudioId = null;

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
                double maxSingleStep = (1.15 * Math.max(0.5, incRate)) + 0.25;
                if (lastAudio.equals(incAudio)
                        && Math.abs(lastRate - incRate) < 0.01
                        && incStart >= 0.0
                        && incEnd >= lastEnd
                        && (incEnd - incStart) <= maxSingleStep
                        && Math.abs(incStart - lastEnd) <= TICK_COALESCE_TOLERANCE_SEC) {
                    last.put("endSec", incEnd);
                    last.put("coalescedTicks", last.optInt("coalescedTicks", 1) + incoming.optInt("coalescedTicks", 1));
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

    private synchronized void persistOfflineTelemetryEvent(JSONObject data, boolean forceSyncCommit) {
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

    private void emitTick(String audioId, double startSec, double endSec, float rate) {
        if (telemetryListener != null) {
            telemetryListener.onPlaybackProgressTick(audioId, startSec, endSec, rate);
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("type", "tick");
            obj.put("audioId", audioId);
            obj.put("startSec", startSec);
            obj.put("endSec", endSec);
            obj.put("playbackRate", rate);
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


    private static String mapRepeatModeStr(int repeatMode) {
        if (repeatMode == Player.REPEAT_MODE_ONE) return "one";
        if (repeatMode == Player.REPEAT_MODE_ALL) return "all";
        return "none";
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

        SharedPreferences prefs = getSharedPreferences(SESSION_CHECKPOINT_PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit()
                .putString("activeAudioId", audioId)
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

                    if (audioId.equals(currentActiveAudioId) && nowSec > lastRecordedPositionSec) {
                        emitTick(audioId, lastRecordedPositionSec, nowSec, rate);
                    }
                    currentActiveAudioId = audioId;
                    lastRecordedPositionSec = nowSec;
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
                    currentActiveAudioId = audioId;
                    lastRecordedPositionSec = posSec;
                    progressHandler.removeCallbacks(progressTickRunnable);
                    progressHandler.post(progressTickRunnable);
                } else {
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

                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO && currentActiveAudioId != null) {
                    emitNaturalEnded(currentActiveAudioId, lastRecordedPositionSec, lastRecordedPositionSec);
                    // Temporizador de sono "fim da faixa" nativo: pausa imediatamente ao concluir a faixa atual
                    if ("end_track".equals(sleepTimerMode)) {
                        player.pause();
                        sleepTimerMode = "off";
                        sleepTimerExpiresAtMs = 0L;
                        persistTimersState(StudyAudioMediaService.this);
                        if (telemetryListener != null) {
                            telemetryListener.onNativeTimerEvent("sleepTimerTriggered", currentActiveAudioId, lastRecordedPositionSec, "off", 0L);
                        }
                    }
                } else if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_SEEK && currentActiveAudioId != null) {
                    emitManualSkipped(currentActiveAudioId, nextAudioId, lastRecordedPositionSec);
                }

                if (loopAudioId != null && !loopAudioId.equals(nextAudioId)) {
                    clearLoopAB();
                }

                currentActiveAudioId = nextAudioId;
                lastRecordedPositionSec = 0.0;
                persistSessionCheckpoint(true);
            }

            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (playbackState == Player.STATE_ENDED && currentActiveAudioId != null) {
                    double durSec = player.getDuration() > 0 ? player.getDuration() / 1000.0 : lastRecordedPositionSec;
                    double finalPosSec = player.getCurrentPosition() / 1000.0;
                    emitNaturalEnded(currentActiveAudioId, finalPosSec, durSec);
                    if ("end_track".equals(sleepTimerMode)) {
                        sleepTimerMode = "off";
                        sleepTimerExpiresAtMs = 0L;
                        persistTimersState(StudyAudioMediaService.this);
                        if (telemetryListener != null) {
                            telemetryListener.onNativeTimerEvent("sleepTimerTriggered", currentActiveAudioId, finalPosSec, "off", 0L);
                        }
                    }
                }
            }

            @Override
            public void onPositionDiscontinuity(
                    @NonNull Player.PositionInfo oldPosition,
                    @NonNull Player.PositionInfo newPosition,
                    int reason
            ) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                    lastRecordedPositionSec = newPosition.positionMs / 1000.0;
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

        MediaSession.Builder sessionBuilder = new MediaSession.Builder(this, player);
        if (pendingIntent != null) {
            sessionBuilder.setSessionActivity(pendingIntent);
        }
        mediaSession = sessionBuilder.build();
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