package br.com.ewerton.focoaudio;

import android.app.Activity;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Intent;
import android.database.Cursor;
import android.provider.OpenableColumns;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.util.Log;

import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.MoreExecutors;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import androidx.annotation.NonNull;
import androidx.media3.common.PlaybackException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;

/**
 * StudyAudioPlugin.java
 * ============================================================================
 * PONTE CAPACITOR NATIVA ANDROID — Media3 / ExoPlayer + Temporizadores Nativos + 2PC ACK
 * ============================================================================
 */
@CapacitorPlugin(name = "StudyAudioNative")
public class StudyAudioPlugin extends Plugin implements StudyAudioMediaService.NativePlaybackTelemetryListener {

    private static final String TAG = "StudyAudioPlugin";
    private static final String PREFS_NAME = "StudyAudioNativeTelemetryPrefs";
    private static final String KEY_PENDING_EVENTS = "pending_events_json";
    private static final String KEY_NEXT_SEQ_ID = "next_seq_id";

    private ListenableFuture<MediaController> controllerFuture;
    private MediaController mediaController;
    private final ExecutorService importExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService playerExecutor = Executors.newSingleThreadExecutor();

    @Override
    public void load() {
        super.load();
        StudyAudioMediaService.setTelemetryListener(this);
        ensureMediaController();
    }

    @Override
    protected void handleOnDestroy() {
        StudyAudioMediaService.setTelemetryListener(null);
        if (controllerFuture != null) {
            MediaController.releaseFuture(controllerFuture);
            controllerFuture = null;
        }
        mediaController = null;
        playerExecutor.shutdownNow();
        importExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private void ensureMediaController() {
        if (mediaController != null) return;
        Context context = getContext();
        SessionToken sessionToken = new SessionToken(
                context,
                new ComponentName(context, StudyAudioMediaService.class)
        );
        controllerFuture = new MediaController.Builder(context, sessionToken).buildAsync();
        controllerFuture.addListener(() -> {
            try {
                mediaController = controllerFuture.get();
            } catch (ExecutionException | InterruptedException e) {
                Log.w(TAG, "MediaController ainda não disponível durante inicialização: " + e.getMessage());
            }
        }, MoreExecutors.directExecutor());
    }

    private void runOnUiThreadSafe(Runnable action) {
        runOnUiThreadSafe(action, null);
    }

    private void runOnUiThreadSafe(Runnable action, PluginCall call) {
        Activity act = getActivity();
        if (act == null || act.isFinishing() || act.isDestroyed()) {
            if (call != null) {
                call.reject("Atividade indisponível no momento.");
            }
            return;
        }
        act.runOnUiThread(action);
    }

    private static int mapRepeatModeToMedia3(String mode) {
        if ("one".equalsIgnoreCase(mode)) return Player.REPEAT_MODE_ONE;
        if ("all".equalsIgnoreCase(mode)) return Player.REPEAT_MODE_ALL;
        return Player.REPEAT_MODE_OFF;
    }

    private static String mapMedia3RepeatModeToString(int repeatMode) {
        if (repeatMode == Player.REPEAT_MODE_ONE) return "one";
        if (repeatMode == Player.REPEAT_MODE_ALL) return "all";
        return "none";
    }


    /**
     * Seletor nativo Storage Access Framework (ACTION_OPEN_DOCUMENT) compatível com Google Drive,
     * Downloads e armazenamento local, suportando seleção múltipla e MIME genérico/ausente.
     */
    @PluginMethod
    public void pickAndImportAudios(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[] {
            "audio/*",
            "application/octet-stream",
            "application/ogg"
        });
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivityForResult(call, intent, "handlePickAndImportResult");
    }

    @ActivityCallback
    private void handlePickAndImportResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("ok", true);
            cancelled.put("cancelled", true);
            cancelled.put("imported", new JSArray());
            cancelled.put("failed", new JSArray());
            call.resolve(cancelled);
            return;
        }

        Intent data = result.getData();
        List<Uri> uris = new ArrayList<>();
        ClipData clipData = data.getClipData();
        if (clipData != null) {
            for (int i = 0; i < clipData.getItemCount(); i++) {
                Uri u = clipData.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }

        if (uris.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("ok", true);
            empty.put("cancelled", true);
            empty.put("imported", new JSArray());
            empty.put("failed", new JSArray());
            call.resolve(empty);
            return;
        }

        final Context appContext = getContext().getApplicationContext();
        importExecutor.execute(() -> {
            // 1. Consulta os nomes iniciais para exibir a lista com "Carregando..." imediatamente
            JSArray initialItems = new JSArray();
            for (int i = 0; i < uris.size(); i++) {
                Uri u = uris.get(i);
                String name = "Áudio " + (i + 1);
                try (Cursor c = appContext.getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        if (idx >= 0 && !c.isNull(idx)) {
                            String n = c.getString(idx);
                            if (n != null && !n.trim().isEmpty()) name = n.trim();
                        }
                    }
                } catch (Exception ignored) {}
                JSObject slot = new JSObject();
                slot.put("index", i);
                slot.put("name", name);
                initialItems.put(slot);
            }
            JSObject startEv = new JSObject();
            startEv.put("phase", "started");
            startEv.put("total", uris.size());
            startEv.put("items", initialItems);
            notifyListeners("audioImportProgress", startEv);

            // 2. Importa um por um notificando a interface a cada aula concluída
            JSArray importedArr = new JSArray();
            JSArray failedArr = new JSArray();

            for (int i = 0; i < uris.size(); i++) {
                JSObject itemResult = AudioImportManager.importSingleUri(appContext, uris.get(i));
                if (itemResult.optBoolean("ok", false)) {
                    importedArr.put(itemResult);
                } else {
                    failedArr.put(itemResult);
                }
                JSObject itemEv = new JSObject();
                itemEv.put("phase", "itemDone");
                itemEv.put("index", i);
                itemEv.put("total", uris.size());
                itemEv.put("item", itemResult);
                notifyListeners("audioImportProgress", itemEv);
            }

            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("cancelled", false);
            ret.put("imported", importedArr);
            ret.put("failed", failedArr);
            call.resolve(ret);
        });
    }

    private static final java.util.regex.Pattern SAFE_AUDIO_REL_PATH_PATTERN =
            java.util.regex.Pattern.compile("^audios/[A-Za-z0-9._-]{1,160}\\.(mp3|m4a|aac|wav|ogg|flac|webm|opus)$", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern SAFE_ID_PATTERN =
            java.util.regex.Pattern.compile("^[A-Za-z0-9._-]{1,128}$");

    private static boolean isSafeId(String id) {
        if (id == null) return false;
        String trimmed = id.trim();
        return SAFE_ID_PATTERN.matcher(trimmed).matches() && !".".equals(trimmed) && !"..".equals(trimmed);
    }

    private static File resolveSafeAudioFile(File filesDir, String relativePath) throws java.io.IOException {
        if (relativePath == null) {
            throw new SecurityException("Caminho de áudio ausente.");
        }
        String clean = relativePath.trim();
        if (clean.isEmpty() || clean.contains("..") || clean.contains("\\") || clean.startsWith("/") || clean.indexOf('\0') >= 0) {
            throw new SecurityException("Caminho inseguro (path traversal bloqueado): " + relativePath);
        }
        if (!SAFE_AUDIO_REL_PATH_PATTERN.matcher(clean).matches()) {
            throw new SecurityException("Caminho ou extensão de áudio inválida/insegura: " + relativePath);
        }
        File audiosRoot = new File(filesDir, "audios").getCanonicalFile();
        File target = new File(filesDir, clean).getCanonicalFile();
        String rootPrefix = audiosRoot.getPath() + File.separator;
        if (!target.getPath().startsWith(rootPrefix)) {
            throw new SecurityException("Caminho fora do diretório privado audios/: " + relativePath);
        }
        return target;
    }

    private static String sanitizeExportFilename(String rawFilename, String fallback) {
        if (rawFilename == null || rawFilename.trim().isEmpty()) return fallback;
        String base = rawFilename.trim().replace("\\", "/");
        int lastSlash = base.lastIndexOf('/');
        if (lastSlash >= 0) base = base.substring(lastSlash + 1);
        base = base.replace("..", "").replaceAll("[^A-Za-z0-9._-]", "_");
        if (base.isEmpty() || base.startsWith(".")) return fallback;
        if (base.length() > 120) base = base.substring(0, 120);
        return base;
    }

    @PluginMethod
    public void loadQueueAndPlay(PluginCall call) {
        JSArray queueArray = call.getArray("queue");
        int startIndex = call.getInt("startIndex", 0);
        double startPositionSec = call.getDouble("startPositionSec", 0.0);
        float playbackRate = call.getFloat("playbackRate", 1.0f);
        boolean autoPlay = call.getBoolean("autoPlay", true);
        String repeatMode = call.getString("repeatMode", "none");
        boolean autoPlayNext = call.getBoolean("autoPlayNext", true);

        if (queueArray == null) {
            call.reject("A fila de áudios ('queue') é obrigatória.");
            return;
        }

        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) {
                call.reject("MEDIA_CONTROLLER_UNAVAILABLE: Serviço nativo Media3 indisponível.");
                return;
            }

            try {
                List<MediaItem> items = new ArrayList<>();
                JSONArray persistedQueue = new JSONArray();
                List<JSONObject> rawList = queueArray.toList();
                File filesDir = getContext().getFilesDir();

                for (int i = 0; i < rawList.size(); i++) {
                    JSONObject obj = rawList.get(i);
                    String audioId = obj.optString("id");
                    String customName = obj.optString("customName", "Áudio");
                    String subjectName = obj.optString("subjectName", "Matéria");
                    String relativePath = obj.optString("relativePath", "");

                    if (relativePath.isEmpty()) {
                        call.reject("Caminho nativo 'relativePath' ausente para o áudio " + audioId);
                        return;
                    }

                    File targetFile;
                    try {
                        targetFile = resolveSafeAudioFile(filesDir, relativePath);
                    } catch (SecurityException | java.io.IOException secErr) {
                        call.reject("INVALID_AUDIO_PATH: " + secErr.getMessage());
                        return;
                    }
                    if (!targetFile.exists() || targetFile.length() == 0) {
                        call.reject("Arquivo de áudio não encontrado no armazenamento privado nativo: " + targetFile.getAbsolutePath());
                        return;
                    }

                    androidx.media3.common.MediaMetadata meta = new androidx.media3.common.MediaMetadata.Builder()
                            .setTitle(customName)
                            .setArtist(subjectName)
                            .setAlbumTitle("Foco Áudio Concursos")
                            .build();

                    MediaItem item = new MediaItem.Builder()
                            .setMediaId(audioId)
                            .setUri(android.net.Uri.fromFile(targetFile))
                            .setMediaMetadata(meta)
                            .build();
                    items.add(item);

                    JSONObject persistedItem = new JSONObject();
                    persistedItem.put("id", audioId);
                    persistedItem.put("customName", customName);
                    persistedItem.put("subjectName", subjectName);
                    persistedItem.put("relativePath", relativePath);
                    persistedQueue.put(persistedItem);
                }

                StudyAudioMediaService.clearLoopAB();
                StudyAudioMediaService.setAutoPlayNext(autoPlayNext);
                StudyAudioMediaService.persistQueueSnapshot(
                        getContext().getApplicationContext(),
                        persistedQueue,
                        Math.max(0, startIndex),
                        startPositionSec,
                        playbackRate,
                        repeatMode,
                        autoPlayNext
                );
                int media3Repeat = mapRepeatModeToMedia3(repeatMode);

                runOnUiThreadSafe(() -> {
                    controller.setRepeatMode(media3Repeat);
                    controller.setMediaItems(items, Math.max(0, startIndex), Math.max(0L, Math.round(startPositionSec * 1000)));
                    controller.setPlaybackParameters(new PlaybackParameters(playbackRate));
                    controller.prepare();
                    if (autoPlay) {
                        controller.play();
                    }
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("queuedCount", items.size());
                    ret.put("repeatMode", mapMedia3RepeatModeToString(media3Repeat));
                    ret.put("autoPlayNext", autoPlayNext);
                    call.resolve(ret);
                });
            } catch (JSONException e) {
                call.reject("Erro ao montar fila nativa Media3: " + e.getMessage());
            }
        });
    }


    private static final long CONTROLLER_CONNECT_TIMEOUT_MS = 5000L;
    private static final long STATE_READY_TIMEOUT_MS = 10_000L;

    /**
     * Aguarda a conexão assíncrona real do MediaController (fora da UI thread),
     * evitando falhas prematuras logo após reabrir o aplicativo.
     */
    private MediaController awaitMediaController(long timeoutMs) {
        if (mediaController != null && mediaController.isConnected()) return mediaController;
        if (mediaController != null && !mediaController.isConnected()) {
            mediaController = null;
            controllerFuture = null;
        }
        ensureMediaController();
        ListenableFuture<MediaController> future = controllerFuture;
        if (future == null) return null;
        try {
            mediaController = future.get(timeoutMs, TimeUnit.MILLISECONDS);
            return mediaController;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            Log.w(TAG, "Conexão com MediaController interrompida: " + e.getMessage());
            return null;
        } catch (ExecutionException | TimeoutException e) {
            Log.w(TAG, "Falha/timeout ao conectar ao MediaController: " + e.getMessage());
            return null;
        }
    }

    private static String mapPlaybackStateName(int state) {
        if (state == Player.STATE_READY) return "STATE_READY";
        if (state == Player.STATE_BUFFERING) return "STATE_BUFFERING";
        if (state == Player.STATE_ENDED) return "STATE_ENDED";
        return "STATE_IDLE";
    }

    /**
     * Restaura a fila completa no ExoPlayer, aguarda Player.STATE_READY com timeout real
     * (sem setTimeout arbitrário), aplica e confirma o retrocesso inteligente somente após
     * STATE_READY e só então inicia a reprodução.
     */
    @PluginMethod
    public void restoreSessionAndPlay(PluginCall call) {
        JSArray queueArray = call.getArray("queue");
        int startIndex = call.getInt("startIndex", 0);
        double savedPositionSec = Math.max(0.0, call.getDouble("startPositionSec", 0.0));
        double smartRewindSec = Math.max(0.0, call.getDouble("smartRewindSec", 0.0));
        float playbackRate = call.getFloat("playbackRate", 1.0f);
        boolean autoPlay = call.getBoolean("autoPlay", true);
        String repeatMode = call.getString("repeatMode", "none");
        boolean autoPlayNext = call.getBoolean("autoPlayNext", true);

        if (queueArray == null) {
            call.reject("A fila de áudios ('queue') é obrigatória para restaurar a sessão.");
            return;
        }

        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) {
                call.reject("MEDIA_CONTROLLER_UNAVAILABLE: Não foi possível conectar ao serviço nativo Media3.");
                return;
            }

            List<MediaItem> items = new ArrayList<>();
            JSONArray persistedQueue = new JSONArray();
            try {
                List<JSONObject> rawList = queueArray.toList();
                File filesDir = getContext().getFilesDir();
                for (int i = 0; i < rawList.size(); i++) {
                    JSONObject obj = rawList.get(i);
                    String audioId = obj.optString("id");
                    String customName = obj.optString("customName", "Áudio");
                    String subjectName = obj.optString("subjectName", "Matéria");
                    String relativePath = obj.optString("relativePath", "");
                    if (relativePath.isEmpty()) {
                        call.reject("AUDIO_FILE_MISSING_OR_CORRUPT: Caminho nativo ausente para " + audioId);
                        return;
                    }
                    File targetFile;
                    try {
                        targetFile = resolveSafeAudioFile(filesDir, relativePath);
                    } catch (SecurityException | java.io.IOException secErr) {
                        call.reject("INVALID_AUDIO_PATH: " + secErr.getMessage());
                        return;
                    }
                    if (!targetFile.exists() || targetFile.length() == 0) {
                        call.reject("AUDIO_FILE_MISSING_OR_CORRUPT: Arquivo físico ausente ou vazio: " + relativePath);
                        return;
                    }
                    androidx.media3.common.MediaMetadata meta = new androidx.media3.common.MediaMetadata.Builder()
                            .setTitle(customName)
                            .setArtist(subjectName)
                            .setAlbumTitle("Foco Áudio Concursos")
                            .build();
                    items.add(new MediaItem.Builder()
                            .setMediaId(audioId)
                            .setUri(android.net.Uri.fromFile(targetFile))
                            .setMediaMetadata(meta)
                            .build());

                    JSONObject persistedItem = new JSONObject();
                    persistedItem.put("id", audioId);
                    persistedItem.put("customName", customName);
                    persistedItem.put("subjectName", subjectName);
                    persistedItem.put("relativePath", relativePath);
                    persistedQueue.put(persistedItem);
                }
            } catch (JSONException e) {
                call.reject("Erro ao reconstruir fila nativa: " + e.getMessage());
                return;
            }

            if (items.isEmpty()) {
                call.reject("Fila de reprodução vazia.");
                return;
            }

            int safeIndex = Math.max(0, Math.min(startIndex, items.size() - 1));
            double preSeekSec = (smartRewindSec > 0.0 && savedPositionSec > 0.0)
                    ? Math.max(0.0, savedPositionSec - smartRewindSec)
                    : savedPositionSec;
            long initialPosMs = Math.max(0L, Math.round(preSeekSec * 1000.0));
            StudyAudioMediaService.clearLoopAB();
            StudyAudioMediaService.setAutoPlayNext(autoPlayNext);
            StudyAudioMediaService.persistQueueSnapshot(
                    getContext().getApplicationContext(),
                    persistedQueue,
                    safeIndex,
                    preSeekSec,
                    playbackRate,
                    repeatMode,
                    autoPlayNext
            );
            int media3Repeat = mapRepeatModeToMedia3(repeatMode);

            CountDownLatch readyLatch = new CountDownLatch(1);
            AtomicReference<String> playerErrorRef = new AtomicReference<>(null);
            AtomicReference<Player.Listener> listenerRef = new AtomicReference<>(null);

            runOnUiThreadSafe(() -> {
                Player.Listener readyListener = new Player.Listener() {
                    @Override
                    public void onPlaybackStateChanged(int playbackState) {
                        if (playbackState == Player.STATE_READY || playbackState == Player.STATE_ENDED) {
                            readyLatch.countDown();
                        }
                    }

                    @Override
                    public void onPlayerError(@NonNull PlaybackException error) {
                        playerErrorRef.set("EXOPLAYER_ERROR: " + error.getMessage());
                        readyLatch.countDown();
                    }
                };
                listenerRef.set(readyListener);
                controller.addListener(readyListener);
                controller.setRepeatMode(media3Repeat);
                controller.setMediaItems(items, safeIndex, initialPosMs);
                controller.setPlaybackParameters(new PlaybackParameters(playbackRate));
                controller.prepare();
                if (controller.getPlaybackState() == Player.STATE_READY) {
                    readyLatch.countDown();
                }
            });

            boolean reachedReadyTemp = false;
            try {
                reachedReadyTemp = readyLatch.await(STATE_READY_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
            }
            final boolean reachedReady = reachedReadyTemp;

            runOnUiThreadSafe(() -> {
                Player.Listener l = listenerRef.getAndSet(null);
                if (l != null) controller.removeListener(l);

                String err = playerErrorRef.get();
                if (err != null) {
                    call.reject(err);
                    return;
                }
                int finalState = controller.getPlaybackState();
                if (!reachedReady || (finalState != Player.STATE_READY && finalState != Player.STATE_ENDED)) {
                    call.reject("STATE_READY_TIMEOUT: O ExoPlayer não atingiu STATE_READY dentro do tempo limite.");
                    return;
                }
                if (finalState == Player.STATE_ENDED) {
                    controller.seekTo(0L);
                }

                boolean smartRewindApplied = false;
                double rewindSecondsApplied = 0.0;
                double targetPosSec = savedPositionSec;

                if (smartRewindSec > 0.0 && savedPositionSec > 0.0) {
                    targetPosSec = Math.max(0.0, savedPositionSec - smartRewindSec);
                    rewindSecondsApplied = Math.max(0.0, savedPositionSec - targetPosSec);
                    controller.seekTo(Math.max(0L, Math.round(targetPosSec * 1000.0)));
                    smartRewindApplied = true;
                }

                if (autoPlay) {
                    controller.play();
                }

                MediaItem activeItem = controller.getCurrentMediaItem();
                double confirmedPosSec = Math.max(0.0, controller.getCurrentPosition() / 1000.0);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("stateReady", true);
                ret.put("queueRebuilt", true);
                ret.put("queuedCount", items.size());
                ret.put("activeAudioId", activeItem != null ? activeItem.mediaId : JSONObject.NULL);
                ret.put("confirmedPositionSec", confirmedPosSec);
                ret.put("smartRewindApplied", smartRewindApplied);
                ret.put("rewindSecondsApplied", rewindSecondsApplied);
                ret.put("isPlaying", autoPlay || controller.isPlaying());
                ret.put("playbackRate", controller.getPlaybackParameters().speed);
                ret.put("repeatMode", mapMedia3RepeatModeToString(controller.getRepeatMode()));
                ret.put("autoPlayNext", autoPlayNext);
                call.resolve(ret);
            });
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                if (controller.getMediaItemCount() == 0 || controller.getCurrentMediaItem() == null) {
                    call.reject("NO_MEDIA_LOADED: Nenhuma faixa carregada no ExoPlayer.");
                    return;
                }
                controller.play();
                call.resolve(new JSObject()
                        .put("ok", true)
                        .put("isPlaying", true)
                        .put("confirmedPositionSec", Math.max(0L, controller.getCurrentPosition()) / 1000.0));
            });
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                controller.pause();
                call.resolve(new JSObject().put("ok", true));
            });
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        StudyAudioMediaService.clearLoopAB();
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.resolve(new JSObject().put("ok", true)); return; }
            runOnUiThreadSafe(() -> {
                controller.stop();
                controller.clearMediaItems();
                call.resolve(new JSObject().put("ok", true));
            });
        });
    }

    @PluginMethod
    public void setPlaybackSpeed(PluginCall call) {
        float rate = call.getFloat("rate", 1.0f);
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                controller.setPlaybackParameters(new PlaybackParameters(rate));
                call.resolve(new JSObject().put("ok", true).put("rate", rate));
            });
        });
    }

    @PluginMethod
    public void setRepeatMode(PluginCall call) {
        String mode = call.getString("mode", "none");
        int media3Repeat = mapRepeatModeToMedia3(mode);
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                controller.setRepeatMode(media3Repeat);
                call.resolve(new JSObject()
                        .put("ok", true)
                        .put("mode", mapMedia3RepeatModeToString(media3Repeat)));
            });
        });
    }

    @PluginMethod
    public void setAutoPlayNext(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", true);
        StudyAudioMediaService.setAutoPlayNext(enabled);
        call.resolve(new JSObject().put("ok", true).put("enabled", enabled));
    }

    @PluginMethod
    public void setLoopAB(PluginCall call) {
        String audioId = call.getString("audioId", null);
        double pointASec = call.getDouble("pointASec", -1.0);
        double pointBSec = call.getDouble("pointBSec", -1.0);
        if (audioId == null || pointASec < 0.0 || pointBSec <= pointASec + 0.5) {
            call.reject("Parâmetros inválidos para Loop A-B nativo.");
            return;
        }
        StudyAudioMediaService.setLoopAB(audioId, pointASec, pointBSec);
        call.resolve(new JSObject()
                .put("ok", true)
                .put("audioId", audioId)
                .put("pointASec", pointASec)
                .put("pointBSec", pointBSec));
    }

    @PluginMethod
    public void clearLoopAB(PluginCall call) {
        StudyAudioMediaService.clearLoopAB();
        call.resolve(new JSObject().put("ok", true));
    }

    @PluginMethod
    public void setSleepTimer(PluginCall call) {
        String mode = call.getString("mode", "off");
        int durationMin = call.getInt("durationMin", 0);
        StudyAudioMediaService.setSleepTimer(getContext(), mode, durationMin);
        Bundle snap = StudyAudioMediaService.getTimersSnapshot(getContext());
        call.resolve(new JSObject()
                .put("ok", true)
                .put("mode", snap.getString("sleepTimerMode", "off"))
                .put("expiresAtMs", snap.getLong("sleepTimerExpiresAtMs", 0L)));
    }

    @PluginMethod
    public void startPomodoro(PluginCall call) {
        int focusMin = call.getInt("focusMin", 25);
        int breakMin = call.getInt("breakMin", 5);
        StudyAudioMediaService.startPomodoro(getContext(), focusMin, breakMin);
        Bundle snap = StudyAudioMediaService.getTimersSnapshot(getContext());
        call.resolve(new JSObject()
                .put("ok", true)
                .put("active", snap.getBoolean("pomodoroActive", false))
                .put("phase", snap.getString("pomodoroPhase", "focus"))
                .put("phaseEndsAtMs", snap.getLong("pomodoroPhaseEndsAtMs", 0L)));
    }

    @PluginMethod
    public void stopPomodoro(PluginCall call) {
        StudyAudioMediaService.stopPomodoro(getContext());
        call.resolve(new JSObject().put("ok", true).put("active", false));
    }

    @PluginMethod
    public void clearNativeIntervals(PluginCall call) {
        try {
            Context ctx = getContext().getApplicationContext();
            boolean clearAll = Boolean.TRUE.equals(call.getBoolean("clearAll", false));
            if (clearAll) {
                StudyAudioMediaService.clearAllNativeIntervals(ctx);
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("clearedAll", true);
                call.resolve(res);
                return;
            }
            JSArray idsArr = call.getArray("audioIds");
            List<String> ids = new ArrayList<>();
            if (idsArr != null) {
                for (int i = 0; i < idsArr.length(); i++) {
                    String id = idsArr.optString(i, "");
                    if (id != null && !id.isEmpty()) ids.add(id);
                }
            }
            if (!ids.isEmpty()) {
                StudyAudioMediaService.clearNativeIntervalsForAudios(ctx, ids);
            }
            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("clearedCount", ids.size());
            call.resolve(res);
        } catch (Exception e) {
            call.reject("Erro ao limpar intervalos nativos: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getPlaybackSnapshot(PluginCall call) {
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            Bundle timers = StudyAudioMediaService.getTimersSnapshot(getContext());

            JSObject loopObj = new JSObject();
            loopObj.put("audioId", timers.getString("loopAudioId") != null ? timers.getString("loopAudioId") : JSONObject.NULL);
            loopObj.put("pointASec", timers.getDouble("loopPointASec", -1.0));
            loopObj.put("pointBSec", timers.getDouble("loopPointBSec", -1.0));

            JSObject sleepObj = new JSObject();
            sleepObj.put("mode", timers.getString("sleepTimerMode", "off"));
            sleepObj.put("expiresAtMs", timers.getLong("sleepTimerExpiresAtMs", 0L));

            JSObject pomoObj = new JSObject();
            pomoObj.put("active", timers.getBoolean("pomodoroActive", false));
            pomoObj.put("phase", timers.getString("pomodoroPhase", "focus"));
            pomoObj.put("focusMin", timers.getInt("pomodoroFocusMin", 25));
            pomoObj.put("breakMin", timers.getInt("pomodoroBreakMin", 5));
            pomoObj.put("phaseEndsAtMs", timers.getLong("pomodoroPhaseEndsAtMs", 0L));

            Bundle cp = StudyAudioMediaService.getPersistedSessionCheckpoint(getContext());
            JSObject cpObj = new JSObject();
            cpObj.put("hasCheckpoint", cp.getBoolean("hasCheckpoint", false));
            if (cp.getBoolean("hasCheckpoint", false)) {
                cpObj.put("activeAudioId", cp.getString("activeAudioId"));
                cpObj.put("positionSec", cp.getDouble("positionSec", 0.0));
                cpObj.put("playbackRate", cp.getFloat("playbackRate", 1.0f));
                cpObj.put("repeatMode", cp.getString("repeatMode", "none"));
                cpObj.put("autoPlayNext", cp.getBoolean("autoPlayNext", true));
                cpObj.put("savedAtMs", cp.getLong("savedAtMs", 0L));
            }

            if (controller == null) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("available", false);
                ret.put("hasLoadedMedia", false);
                ret.put("persistedCheckpoint", cpObj);
                ret.put("loopAB", loopObj);
                ret.put("sleepTimer", sleepObj);
                ret.put("pomodoro", pomoObj);
                ret.put("nativeIntervalsByAudioJson", StudyAudioMediaService.getNativeIntervalsSnapshotJson(getContext()));
                call.resolve(ret);
                return;
            }

            runOnUiThreadSafe(() -> {
                MediaItem currentItem = controller.getCurrentMediaItem();
                long durationMs = controller.getDuration();
                long positionMs = Math.max(0L, controller.getCurrentPosition());
                int itemCount = controller.getMediaItemCount();
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("available", true);
                ret.put("hasLoadedMedia", itemCount > 0 && currentItem != null);
                ret.put("mediaItemCount", itemCount);
                ret.put("playbackState", mapPlaybackStateName(controller.getPlaybackState()));
                ret.put("persistedCheckpoint", cpObj);
                ret.put("activeAudioId", currentItem != null ? currentItem.mediaId : JSONObject.NULL);
                ret.put("isPlaying", controller.isPlaying());
                ret.put("currentPositionSec", positionMs / 1000.0);
                ret.put("durationSec", durationMs > 0 ? (durationMs / 1000.0) : 0.0);
                ret.put("playbackRate", controller.getPlaybackParameters().speed);
                ret.put("repeatMode", mapMedia3RepeatModeToString(controller.getRepeatMode()));
                ret.put("autoPlayNext", StudyAudioMediaService.isAutoPlayNextEnabled());
                ret.put("loopAB", loopObj);
                ret.put("sleepTimer", sleepObj);
                ret.put("pomodoro", pomoObj);
                ret.put("nativeIntervalsByAudioJson", StudyAudioMediaService.getNativeIntervalsSnapshotJson(getContext()));
                call.resolve(ret);
            });
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        double positionSec = call.getDouble("positionSec", 0.0);
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                if (controller.getMediaItemCount() == 0 || controller.getCurrentMediaItem() == null) {
                    call.reject("NO_MEDIA_LOADED: Não é possível posicionar sem faixa carregada no ExoPlayer.");
                    return;
                }
                long targetMs = Math.max(0L, Math.round(positionSec * 1000));
                controller.seekTo(targetMs);
                call.resolve(new JSObject()
                        .put("ok", true)
                        .put("positionSec", Math.max(0L, controller.getCurrentPosition()) / 1000.0));
            });
        });
    }

    @PluginMethod
    public void seekRelative(PluginCall call) {
        double deltaSec = call.getDouble("deltaSec", 0.0);
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                long targetMs = Math.max(0L, controller.getCurrentPosition() + Math.round(deltaSec * 1000));
                controller.seekTo(targetMs);
                call.resolve(new JSObject().put("ok", true).put("positionSec", targetMs / 1000.0));
            });
        });
    }

    @PluginMethod
    public void skipNext(PluginCall call) {
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                if (controller.hasNextMediaItem()) {
                    controller.seekToNextMediaItem();
                }
                call.resolve(new JSObject().put("ok", true));
            });
        });
    }

    @PluginMethod
    public void skipPrevious(PluginCall call) {
        playerExecutor.execute(() -> {
            MediaController controller = awaitMediaController(CONTROLLER_CONNECT_TIMEOUT_MS);
            if (controller == null) { call.reject("MEDIA_CONTROLLER_UNAVAILABLE: MediaController indisponível."); return; }
            runOnUiThreadSafe(() -> {
                if (controller.hasPreviousMediaItem()) {
                    controller.seekToPreviousMediaItem();
                }
                call.resolve(new JSObject().put("ok", true));
            });
        });
    }

    @PluginMethod
    public void fetchPendingBackgroundTelemetry(PluginCall call) {
        String rawEvents;
        synchronized (StudyAudioMediaService.TELEMETRY_LOCK) {
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            rawEvents = prefs.getString(KEY_PENDING_EVENTS, "[]");
        }
        JSObject ret = new JSObject();
        ret.put("eventsJson", rawEvents);
        call.resolve(ret);
    }

    @PluginMethod
    public void acknowledgeBackgroundTelemetry(PluginCall call) {
        long upToSeqId = call.getLong("upToSeqId", -1L);
        int remainingCount = 0;

        synchronized (StudyAudioMediaService.TELEMETRY_LOCK) {
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String rawEvents = prefs.getString(KEY_PENDING_EVENTS, "[]");
            try {
                JSONArray currentArr = new JSONArray(rawEvents);
                JSONArray remainingArr = new JSONArray();
                for (int i = 0; i < currentArr.length(); i++) {
                    JSONObject ev = currentArr.getJSONObject(i);
                    long seq = ev.optLong("seqId", 0L);
                    if (seq > upToSeqId) {
                        remainingArr.put(ev);
                    }
                }
                remainingCount = remainingArr.length();
                boolean committed = prefs.edit().putString(KEY_PENDING_EVENTS, remainingArr.toString()).commit();
                if (!committed) {
                    call.reject("Falha ao persistir ACK de telemetria em SharedPreferences.");
                    return;
                }
            } catch (JSONException e) {
                Log.e(TAG, "Erro ao processar fila de ACK de telemetria: " + e.getMessage());
                call.reject("Fila de telemetria corrompida durante ACK: " + e.getMessage());
                return;
            }
        }

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("acknowledgedUpToSeqId", upToSeqId);
        ret.put("remainingEventsCount", remainingCount);
        call.resolve(ret);
    }

    private static final int MAX_PENDING_TELEMETRY_EVENTS = 500;
    private static final double TICK_COALESCE_TOLERANCE_SEC = 0.35;

    private static boolean isCriticalTelemetryType(String type) {
        return "naturalEnded".equals(type)
                || "audioFocusInterruption".equals(type)
                || "manualSkipped".equals(type)
                || "sleepTimerTriggered".equals(type)
                || "pomodoroPhaseChanged".equals(type);
    }

    private JSObject stampAndPersistEvent(JSObject data) {
        synchronized (StudyAudioMediaService.TELEMETRY_LOCK) {
        try {
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            long nextSeq = prefs.getLong(KEY_NEXT_SEQ_ID, 1L);
            String eventId = "evt_" + nextSeq + "_" + UUID.randomUUID().toString().substring(0, 8);

            data.put("seqId", nextSeq);
            data.put("eventId", eventId);
            data.put("emittedAtMs", System.currentTimeMillis());

            JSONArray arr = new JSONArray(prefs.getString(KEY_PENDING_EVENTS, "[]"));
            String incomingType = data.optString("type", "");
            boolean coalesced = false;

            if ("tick".equals(incomingType) && arr.length() > 0) {
                JSONObject last = arr.optJSONObject(arr.length() - 1);
                if (last != null && "tick".equals(last.optString("type", ""))) {
                    String lastAudio = last.optString("audioId", "");
                    String incAudio = data.optString("audioId", "");
                    double lastRate = last.optDouble("playbackRate", 1.0);
                    double incRate = data.optDouble("playbackRate", 1.0);
                    double lastEnd = last.optDouble("endSec", -1.0);
                    double incStart = data.optDouble("startSec", -1.0);
                    double incEnd = data.optDouble("endSec", -1.0);
                    double incWall = Math.max(0.25, Math.min(3600.0, data.optDouble("wallClockDeltaSec", 1.15)));
                    double maxSingleStep = (Math.max(1.15, incWall) * Math.max(0.5, incRate)) + 0.25;
                    if (lastAudio.equals(incAudio)
                            && Math.abs(lastRate - incRate) < 0.01
                            && incStart >= 0.0
                            && incEnd >= lastEnd
                            && (incEnd - incStart) <= maxSingleStep
                            && Math.abs(incStart - lastEnd) <= TICK_COALESCE_TOLERANCE_SEC) {
                        double accWall = last.optDouble("wallClockDeltaSec", 1.05) + incWall;
                        int accTicks = last.optInt("coalescedTicks", 1) + data.optInt("coalescedTicks", 1);
                        last.put("endSec", incEnd);
                        last.put("coalescedTicks", accTicks);
                        last.put("wallClockDeltaSec", accWall);
                        last.put("seqId", nextSeq);
                        last.put("eventId", eventId);
                        last.put("emittedAtMs", data.optLong("emittedAtMs"));
                        coalesced = true;
                        // Propaga o bloco acumulado completo para notifyListeners, evitando perda de segundos no ACK
                        data.put("startSec", last.optDouble("startSec", incStart));
                        data.put("endSec", incEnd);
                        data.put("coalescedTicks", accTicks);
                        data.put("wallClockDeltaSec", accWall);
                    }
                }
            }

            if (!coalesced) {
                arr.put(data);
            }

            if (arr.length() > MAX_PENDING_TELEMETRY_EVENTS) {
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
                arr = bounded;
            }

            SharedPreferences.Editor editor = prefs.edit()
                    .putLong(KEY_NEXT_SEQ_ID, nextSeq + 1L)
                    .putString(KEY_PENDING_EVENTS, arr.toString());
            if ("tick".equals(incomingType)) {
                editor.apply();
            } else {
                editor.commit();
            }
        } catch (JSONException e) {
            Log.e(TAG, "Erro ao persistir evento nativo de telemetria: " + e.getMessage());
        }
        return data;
        }
    }

    @Override
    public void onPlaybackProgressTick(String audioId, double startSec, double endSec, float playbackRate, double wallClockDeltaSec) {
        JSObject data = new JSObject();
        data.put("type", "tick");
        data.put("audioId", audioId);
        data.put("startSec", startSec);
        data.put("endSec", endSec);
        data.put("playbackRate", playbackRate);
        data.put("wallClockDeltaSec", wallClockDeltaSec);
        stampAndPersistEvent(data);
        notifyListeners("nativeAudioEvent", data);
    }

    @Override
    public void onTrackNaturalEnded(String audioId, double finalPositionSec, double durationSec) {
        JSObject data = new JSObject();
        data.put("type", "naturalEnded");
        data.put("audioId", audioId);
        data.put("finalPositionSec", finalPositionSec);
        data.put("durationSec", durationSec);
        data.put("nativeIntervalsJson", StudyAudioMediaService.getNativeIntervalsForAudioJson(getContext(), audioId));
        stampAndPersistEvent(data);
        notifyListeners("nativeAudioEvent", data);
    }

    @Override
    public void onTrackManualSkipped(String previousAudioId, String nextAudioId, double stoppedPositionSec) {
        JSObject data = new JSObject();
        data.put("type", "manualSkipped");
        data.put("previousAudioId", previousAudioId);
        data.put("nextAudioId", nextAudioId);
        data.put("stoppedPositionSec", stoppedPositionSec);
        stampAndPersistEvent(data);
        notifyListeners("nativeAudioEvent", data);
    }

    @Override
    public void onAudioFocusInterruption(String state, double pausedAtSec) {
        JSObject data = new JSObject();
        data.put("type", "audioFocusInterruption");
        data.put("interruptionState", state);
        data.put("pausedAtSec", pausedAtSec);
        stampAndPersistEvent(data);
        notifyListeners("nativeAudioEvent", data);
    }

    @Override
    public void onPlaybackStateChanged(String audioId, boolean isPlaying, double currentPositionSec) {
        JSObject data = new JSObject();
        data.put("type", "stateChanged");
        data.put("audioId", audioId);
        data.put("isPlaying", isPlaying);
        data.put("currentPositionSec", currentPositionSec);
        stampAndPersistEvent(data);
        notifyListeners("nativeAudioEvent", data);
    }

    @Override
    public void onNativeTimerEvent(String eventType, String audioId, double positionSec, String phase, long phaseEndsAtMs) {
        JSObject data = new JSObject();
        data.put("type", eventType);
        data.put("audioId", audioId != null ? audioId : JSONObject.NULL);
        data.put("currentPositionSec", positionSec);
        data.put("phase", phase != null ? phase : "");
        data.put("phaseEndsAtMs", phaseEndsAtMs);
        stampAndPersistEvent(data);
        notifyListeners("nativeAudioEvent", data);
    }

@PluginMethod
    public void saveToDownloads(PluginCall call) {
        String filename = sanitizeExportFilename(call.getString("filename", "backup_foco_audio.zip"), "backup_foco_audio.zip");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String base64Data = call.getString("base64Data", null);

        if (base64Data == null || base64Data.isEmpty()) {
            call.reject("Conteúdo do arquivo vazio para exportação.");
            return;
        }

        final Context appContext = getContext().getApplicationContext();
        importExecutor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/FocoAudioConcursos");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    ContentResolver resolver = appContext.getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) {
                        call.reject("Não foi possível criar o arquivo em Downloads via MediaStore.");
                        return;
                    }
                    try (OutputStream out = resolver.openOutputStream(uri)) {
                        if (out == null) {
                            resolver.delete(uri, null, null);
                            call.reject("Não foi possível abrir fluxo de escrita em Downloads.");
                            return;
                        }
                        out.write(bytes);
                        out.flush();
                    }
                    values.clear();
                    values.put(MediaStore.Downloads.IS_PENDING, 0);
                    resolver.update(uri, values, null, null);

                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("savedPath", "Downloads/FocoAudioConcursos/" + filename);
                    ret.put("uri", uri.toString());
                    call.resolve(ret);
                } else {
                    File dir = appContext.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = appContext.getFilesDir();
                    if (!dir.exists()) dir.mkdirs();
                    File outFile = new File(dir, filename);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("savedPath", outFile.getAbsolutePath());
                    call.resolve(ret);
                }
            } catch (Exception e) {
                Log.e(TAG, "Erro ao salvar arquivo em Downloads: " + e.getMessage());
                call.reject("Erro ao salvar em Downloads: " + e.getMessage());
            }
        });
    }
    
    private static long computeFileCrc32Streaming(File file) throws Exception {
        CRC32 crc = new CRC32();
        byte[] buf = new byte[64 * 1024];
        try (FileInputStream fis = new FileInputStream(file)) {
            int n;
            while ((n = fis.read(buf)) != -1) {
                crc.update(buf, 0, n);
            }
        }
        return crc.getValue();
    }

    @PluginMethod
    public void createStreamingBackupZip(PluginCall call) {
        String stateJson = call.getString("stateJson", null);
        String filename = sanitizeExportFilename(call.getString("filename", "backup_foco_audio_concursos.zip"), "backup_foco_audio_concursos.zip");
        if (stateJson == null || stateJson.isEmpty()) {
            call.reject("Estado do aplicativo ausente para gerar backup.");
            return;
        }

        final Context appContext = getContext().getApplicationContext();
        importExecutor.execute(() -> {
            Uri insertedUri = null;
            ContentResolver resolver = appContext.getContentResolver();
            try {
                JSONObject stateObj = new JSONObject(stateJson);
                JSONArray audiosArr = stateObj.optJSONArray("audios");
                if (audiosArr == null) audiosArr = new JSONArray();

                File filesDir = appContext.getFilesDir();
                JSONArray audioManifestArr = new JSONArray();
                List<File> audioFiles = new ArrayList<>();
                List<String> audioZipPaths = new ArrayList<>();
                List<Long> audioCrcs = new ArrayList<>();
                List<String> missingFiles = new ArrayList<>();

                // 1. Valida IDs, caminhos canônicos, duplicidade, existência e CRC-32 em streaming (64 KB)
                java.util.Set<String> seenAudioIds = new java.util.HashSet<>();
                java.util.Set<String> seenRelPaths = new java.util.HashSet<>();
                for (int i = 0; i < audiosArr.length(); i++) {
                    JSONObject aud = audiosArr.getJSONObject(i);
                    String audioId = aud.optString("id", "");
                    if (!isSafeId(audioId) || !seenAudioIds.add(audioId)) {
                        call.reject("ID de áudio inválido ou duplicado no backup: " + audioId);
                        return;
                    }
                    String customName = aud.optString("customName", audioId);
                    String relPath = aud.optString("nativeRelativePath", "audios/" + audioId + ".mp3");
                    if (!seenRelPaths.add(relPath)) {
                        call.reject("Caminho de áudio duplicado no backup: " + relPath);
                        return;
                    }
                    File f;
                    try {
                        f = resolveSafeAudioFile(filesDir, relPath);
                    } catch (SecurityException | java.io.IOException secErr) {
                        call.reject("Caminho inseguro detectado no backup: " + secErr.getMessage());
                        return;
                    }
                    if (!f.exists() || f.length() <= 0) {
                        missingFiles.add(customName + " (" + relPath + ")");
                        continue;
                    }
                    long crcVal = computeFileCrc32Streaming(f);
                    audioFiles.add(f);
                    audioZipPaths.add(relPath);
                    audioCrcs.add(crcVal);

                    JSONObject mItem = new JSONObject();
                    mItem.put("audioId", audioId);
                    mItem.put("zipPath", relPath);
                    mItem.put("relativePath", relPath);
                    mItem.put("originalFileName", aud.optString("originalFileName", f.getName()));
                    mItem.put("mimeType", aud.optString("mimeType", "audio/mpeg"));
                    mItem.put("sizeBytes", f.length());
                    mItem.put("crc32", crcVal);
                    audioManifestArr.put(mItem);
                }

                if (!missingFiles.isEmpty()) {
                    call.reject("Exportação abortada: " + missingFiles.size() + " arquivo(s) ausente(s) ou vazio(s): " + String.join("; ", missingFiles));
                    return;
                }

                // 2. Monta backup_manifest.json compatível com AudioConcursosBackup_v2
                JSONObject manifest = new JSONObject();
                manifest.put("backupFormat", "AudioConcursosBackup_v2");
                java.text.SimpleDateFormat isoUtc = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US);
                isoUtc.setTimeZone(TimeZone.getTimeZone("UTC"));
                manifest.put("exportedAt", isoUtc.format(new java.util.Date()));
                manifest.put("state", stateObj);
                manifest.put("audioFilesManifest", audioManifestArr);

                byte[] manifestBytes = manifest.toString(2).getBytes(StandardCharsets.UTF_8);
                CRC32 manifestCrc = new CRC32();
                manifestCrc.update(manifestBytes);

                // 3. Abre fluxo direto para Downloads/FocoAudioConcursos/ via MediaStore
                OutputStream rawOut;
                String savedPath;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/zip");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/FocoAudioConcursos");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    insertedUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (insertedUri == null) {
                        call.reject("Não foi possível criar arquivo ZIP em Downloads.");
                        return;
                    }
                    rawOut = resolver.openOutputStream(insertedUri);
                    savedPath = "Downloads/FocoAudioConcursos/" + filename;
                } else {
                    File dir = appContext.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = appContext.getFilesDir();
                    if (!dir.exists()) dir.mkdirs();
                    File outFile = new File(dir, filename);
                    rawOut = new FileOutputStream(outFile);
                    savedPath = outFile.getAbsolutePath();
                }

                if (rawOut == null) {
                    if (insertedUri != null) resolver.delete(insertedUri, null, null);
                    call.reject("Não foi possível abrir fluxo de escrita do ZIP.");
                    return;
                }

                // 4. Grava ZIP em streaming (método STORED = 0, compatível com ZipArchive offline)
                byte[] buf = new byte[64 * 1024];
                try (ZipOutputStream zos = new ZipOutputStream(rawOut)) {
                    ZipEntry mEntry = new ZipEntry("backup_manifest.json");
                    mEntry.setMethod(ZipEntry.STORED);
                    mEntry.setSize(manifestBytes.length);
                    mEntry.setCompressedSize(manifestBytes.length);
                    mEntry.setCrc(manifestCrc.getValue());
                    zos.putNextEntry(mEntry);
                    zos.write(manifestBytes);
                    zos.closeEntry();

                    for (int i = 0; i < audioFiles.size(); i++) {
                        File f = audioFiles.get(i);
                        ZipEntry aEntry = new ZipEntry(audioZipPaths.get(i));
                        aEntry.setMethod(ZipEntry.STORED);
                        aEntry.setSize(f.length());
                        aEntry.setCompressedSize(f.length());
                        aEntry.setCrc(audioCrcs.get(i));
                        zos.putNextEntry(aEntry);
                        try (FileInputStream fis = new FileInputStream(f)) {
                            int n;
                            while ((n = fis.read(buf)) != -1) {
                                zos.write(buf, 0, n);
                            }
                        }
                        zos.closeEntry();
                    }
                    zos.finish();
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && insertedUri != null) {
                    ContentValues doneVals = new ContentValues();
                    doneVals.put(MediaStore.Downloads.IS_PENDING, 0);
                    resolver.update(insertedUri, doneVals, null, null);
                }

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("savedPath", savedPath);
                ret.put("binariesCount", audioFiles.size());
                call.resolve(ret);
            } catch (Exception e) {
                if (insertedUri != null) {
                    try { resolver.delete(insertedUri, null, null); } catch (Exception ignored) {}
                }
                Log.e(TAG, "Erro no backup streaming nativo: " + e.getMessage());
                call.reject("Erro ao gerar backup em streaming: " + e.getMessage());
            }
        });
    }

    private static void deleteRecursiveSafe(File target) {
        if (target == null || !target.exists()) return;
        if (target.isDirectory()) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File c : children) {
                    deleteRecursiveSafe(c);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        target.delete();
    }

    private static void copyFileStreaming(File src, File dst) throws Exception {
        File parent = dst.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        byte[] buf = new byte[64 * 1024];
        try (FileInputStream fis = new FileInputStream(src);
             FileOutputStream fos = new FileOutputStream(dst)) {
            int n;
            while ((n = fis.read(buf)) != -1) {
                fos.write(buf, 0, n);
            }
            fos.flush();
        }
    }

    private static boolean isSafeZipEntryPath(String name) {
        if (name == null || name.isEmpty()) return false;
        if (name.startsWith("/") || name.startsWith("\\") || name.contains("..")) return false;
        if (name.contains("\0")) return false;
        return true;
    }

    /**
     * Passo 1 da Restauração em Streaming Nativo (SEM limite de 512 MB / zero OOM na WebView):
     * Seleciona o .ZIP via SAF, valida CRC-32, manifesto e correspondência 1-para-1,
     * extraindo binários em streaming (buffer 64 KB) para pasta temporária de staging
     * SEM tocar nos dados atuais do usuário.
     */
    @PluginMethod
    public void pickAndValidateBackupZip(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[] {
            "application/zip",
            "application/x-zip-compressed",
            "application/octet-stream",
            "*/*"
        });
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivityForResult(call, intent, "handlePickBackupZipResult");
    }

    @ActivityCallback
    private void handlePickBackupZipResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("ok", true);
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }

        final Uri zipUri = result.getData().getData();
        final Context appContext = getContext().getApplicationContext();

        importExecutor.execute(() -> {
            File stagingRoot = new File(appContext.getFilesDir(), "foco_audio_restore_staging");
            deleteRecursiveSafe(stagingRoot);
            if (!stagingRoot.mkdirs()) {
                call.reject("Não foi possível preparar diretório temporário de restauração.");
                return;
            }

            try {
                String manifestJsonStr = null;
                Set<String> seenEntries = new HashSet<>();
                Map<String, Long> extractedSizes = new HashMap<>();
                long totalExtractedBytes = 0L;
                byte[] buf = new byte[64 * 1024];

                try (InputStream rawIn = appContext.getContentResolver().openInputStream(zipUri)) {
                    if (rawIn == null) {
                        throw new Exception("Não foi possível abrir o arquivo selecionado.");
                    }
                    try (ZipInputStream zis = new ZipInputStream(rawIn)) {
                        ZipEntry entry;
                        while ((entry = zis.getNextEntry()) != null) {
                            String entryName = entry.getName();
                            if (entry.isDirectory()) {
                                zis.closeEntry();
                                continue;
                            }
                            if (!isSafeZipEntryPath(entryName)) {
                                throw new Exception("Caminho inseguro detectado no ZIP: " + entryName);
                            }
                            if (!seenEntries.add(entryName)) {
                                throw new Exception("Entrada duplicada detectada no ZIP: " + entryName);
                            }

                            if ("backup_manifest.json".equals(entryName)) {
                                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                                int n;
                                long mBytes = 0L;
                                while ((n = zis.read(buf)) != -1) {
                                    mBytes += n;
                                    if (mBytes > 32L * 1024L * 1024L) {
                                        throw new Exception("Manifesto do backup excede o limite de segurança (32 MB).");
                                    }
                                    baos.write(buf, 0, n);
                                }
                                manifestJsonStr = new String(baos.toByteArray(), StandardCharsets.UTF_8);
                            } else if (entryName.startsWith("audios/")) {
                                String relName = entryName.substring("audios/".length());
                                if (relName.isEmpty() || relName.contains("/") || relName.contains("\\")) {
                                    throw new Exception("Nome de arquivo de áudio inválido no ZIP: " + entryName);
                                }
                                File outFile = new File(stagingRoot, relName);
                                String canonicalRoot = stagingRoot.getCanonicalPath();
                                String canonicalOut = outFile.getCanonicalPath();
                                if (!canonicalOut.startsWith(canonicalRoot + File.separator)) {
                                    throw new Exception("Tentativa de path traversal bloqueada: " + entryName);
                                }
                                long fileBytes = 0L;
                                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                                    int n;
                                    while ((n = zis.read(buf)) != -1) {
                                        fos.write(buf, 0, n);
                                        fileBytes += n;
                                        totalExtractedBytes += n;
                                    }
                                    fos.flush();
                                }
                                if (fileBytes <= 0L) {
                                    throw new Exception("Arquivo de áudio vazio no backup: " + entryName);
                                }
                                extractedSizes.put(entryName, fileBytes);
                            } else {
                                throw new Exception("Arquivo inesperado dentro do backup ZIP: " + entryName);
                            }
                            zis.closeEntry();
                        }
                    }
                }

                if (manifestJsonStr == null || manifestJsonStr.trim().isEmpty()) {
                    throw new Exception("O arquivo ZIP não contém backup_manifest.json válido.");
                }

                JSONObject manifest = new JSONObject(manifestJsonStr);
                JSONObject stateObj = manifest.optJSONObject("state");
                if (stateObj == null) {
                    throw new Exception("Manifesto inválido: campo state ausente.");
                }
                JSONArray subjectsArr = stateObj.optJSONArray("subjects");
                JSONArray audiosArr = stateObj.optJSONArray("audios");
                JSONArray filesManifest = manifest.optJSONArray("audioFilesManifest");
                if (subjectsArr == null || audiosArr == null || filesManifest == null) {
                    throw new Exception("Manifesto incompleto: subjects, audios ou audioFilesManifest ausentes.");
                }

                // Correspondência estrita 1-para-1 entre manifesto e binários extraídos
                Set<String> expectedZipPaths = new HashSet<>();
                for (int i = 0; i < filesManifest.length(); i++) {
                    JSONObject fm = filesManifest.getJSONObject(i);
                    String zp = fm.optString("zipPath", "");
                    long expectedSize = fm.optLong("sizeBytes", -1L);
                    if (zp.isEmpty() || !extractedSizes.containsKey(zp)) {
                        throw new Exception("Áudio listado no manifesto está ausente no ZIP: " + zp);
                    }
                    Long actualSize = extractedSizes.get(zp);
                    if (expectedSize > 0 && actualSize != null && actualSize.longValue() != expectedSize) {
                        throw new Exception("Tamanho divergente para " + zp + " (esperado " + expectedSize + ", encontrado " + actualSize + ").");
                    }
                    expectedZipPaths.add(zp);
                }
                for (String foundZipPath : extractedSizes.keySet()) {
                    if (!expectedZipPaths.contains(foundZipPath)) {
                        throw new Exception("Arquivo extra não listado no manifesto: " + foundZipPath);
                    }
                }

                // Salva manifesto validado no staging para verificação no commit
                File stagedManifest = new File(stagingRoot, "_staged_manifest.json");
                try (FileOutputStream mfos = new FileOutputStream(stagedManifest)) {
                    mfos.write(manifestJsonStr.getBytes(StandardCharsets.UTF_8));
                    mfos.flush();
                }

                JSObject summary = new JSObject();
                summary.put("subjectsCount", subjectsArr.length());
                summary.put("audiosCount", audiosArr.length());
                summary.put("binariesCount", extractedSizes.size());
                summary.put("totalBytes", totalExtractedBytes);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("cancelled", false);
                ret.put("stagingId", String.valueOf(System.currentTimeMillis()));
                ret.put("summary", summary);
                ret.put("stateJson", stateObj.toString());
                call.resolve(ret);
            } catch (Exception e) {
                deleteRecursiveSafe(stagingRoot);
                Log.e(TAG, "Backup streaming rejeitado na validação: " + e.getMessage());
                call.reject("Backup rejeitado (seus dados atuais foram preservados): " + e.getMessage());
            }
        });
    }

    /**
     * Passo 2 da Restauração em Streaming Nativo:
     * Substitui a pasta audios/ de forma atômica com backup temporário e rollback físico
     * em caso de qualquer erro, limpando também StudyAudioNativeIntervalsPrefs.
     */
    @PluginMethod
    public void commitStagedBackupRestore(PluginCall call) {
        final Context appContext = getContext().getApplicationContext();
        importExecutor.execute(() -> {
            File filesDir = appContext.getFilesDir();
            File stagingRoot = new File(filesDir, "foco_audio_restore_staging");
            File backupOldDir = new File(filesDir, "foco_audio_restore_backup");
            File targetAudiosDir = new File(filesDir, "audios");

            if (!stagingRoot.exists() || !stagingRoot.isDirectory()) {
                call.reject("Nenhuma restauração validada pronta para efetivar.");
                return;
            }

            deleteRecursiveSafe(backupOldDir);
            boolean movedOldToBackup = false;
            try {
                // 1. Move audios/ atual para backup temporário (instantâneo no mesmo filesystem)
                if (targetAudiosDir.exists()) {
                    if (!targetAudiosDir.renameTo(backupOldDir)) {
                        if (!backupOldDir.mkdirs()) {
                            throw new Exception("Falha ao criar pasta de segurança para rollback.");
                        }
                        File[] oldFiles = targetAudiosDir.listFiles();
                        if (oldFiles != null) {
                            for (File f : oldFiles) {
                                if (f.isFile()) {
                                    copyFileStreaming(f, new File(backupOldDir, f.getName()));
                                }
                            }
                        }
                        deleteRecursiveSafe(targetAudiosDir);
                    }
                    movedOldToBackup = true;
                }

                if (!targetAudiosDir.mkdirs() && !targetAudiosDir.exists()) {
                    throw new Exception("Falha ao preparar pasta final de áudios.");
                }

                // 2. Move os áudios validados do staging para audios/
                File[] stagedFiles = stagingRoot.listFiles();
                int restoredCount = 0;
                if (stagedFiles != null) {
                    for (File sf : stagedFiles) {
                        if (!sf.isFile() || "_staged_manifest.json".equals(sf.getName())) continue;
                        File dest = new File(targetAudiosDir, sf.getName());
                        if (!sf.renameTo(dest)) {
                            copyFileStreaming(sf, dest);
                        }
                        restoredCount++;
                    }
                }

                // 3. Limpa intervalos nativos antigos para nunca contaminar o backup restaurado
                StudyAudioMediaService.clearAllNativeIntervals(appContext);

                // 4. Limpa temporários pós-commit
                deleteRecursiveSafe(stagingRoot);
                deleteRecursiveSafe(backupOldDir);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("restoredBinariesCount", restoredCount);
                call.resolve(ret);
            } catch (Exception e) {
                Log.e(TAG, "Erro ao efetivar restauração streaming (executando rollback): " + e.getMessage());
                if (movedOldToBackup && backupOldDir.exists()) {
                    deleteRecursiveSafe(targetAudiosDir);
                    if (!backupOldDir.renameTo(targetAudiosDir)) {
                        try {
                            if (!targetAudiosDir.exists()) targetAudiosDir.mkdirs();
                            File[] bFiles = backupOldDir.listFiles();
                            if (bFiles != null) {
                                for (File bf : bFiles) {
                                    if (bf.isFile()) copyFileStreaming(bf, new File(targetAudiosDir, bf.getName()));
                                }
                            }
                        } catch (Exception rollbackErr) {
                            Log.e(TAG, "Falha no rollback físico: " + rollbackErr.getMessage());
                        }
                    }
                }
                deleteRecursiveSafe(stagingRoot);
                call.reject("Falha ao efetivar restauração (seus dados anteriores foram preservados): " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void cancelStagedBackupRestore(PluginCall call) {
        final Context appContext = getContext().getApplicationContext();
        importExecutor.execute(() -> {
            deleteRecursiveSafe(new File(appContext.getFilesDir(), "foco_audio_restore_staging"));
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        });
    }
    
}