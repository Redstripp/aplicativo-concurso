package br.com.ewerton.focoaudio;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.StatFs;
import android.provider.OpenableColumns;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import com.getcapacitor.JSObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * AudioImportManager.java
 * ============================================================================
 * IMPORTADOR NATIVO ANDROID COMPATÍVEL COM STORAGE ACCESS FRAMEWORK (SAF / GOOGLE DRIVE)
 * ============================================================================
 * Fluxo seguro em 12 etapas (sempre fora da thread principal):
 * 1. Recebe content:// URI do ACTION_OPEN_DOCUMENT (Google Drive, Downloads, etc.).
 * 2. Consulta nome, tamanho e MIME via ContentResolver apenas como metadados auxiliares.
 * 3. Verifica espaço disponível em getFilesDir() via StatFs antes de gravar.
 * 4. Abre ContentResolver.openInputStream(uri) e copia em blocos de 64 KB para
 *    getFilesDir()/import_staging/<txId>/ (sem carregar o arquivo inteiro na RAM).
 * 5. Calcula SHA-256 em streaming durante a cópia e conta bytes reais gravados.
 * 6. Valida arquivo não vazio e não truncado.
 * 7. Detecta o formato real pelos magic bytes do arquivo local (não rejeita MIME
 *    application/octet-stream, ausente ou nome sem extensão).
 * 8. Extrai a duração real a partir do arquivo local via MediaMetadataRetriever
 *    (ms -> segundos) com fallback seguro em Media3/ExoPlayer (STATE_READY, sem play,
 *    com timeout e release() obrigatório).
 * 9. Move atomicamente (renameTo no mesmo filesystem) para getFilesDir()/audios/<id>.<ext>.
 * 10. Em qualquer falha, remove apenas o arquivo temporário desta operação e retorna
 *     código e mensagem específicos.
 */
public class AudioImportManager {

    private static final String TAG = "AudioImportManager";
    private static final int COPY_BUFFER_SIZE = 64 * 1024; // 64 KB streaming
    private static final long MIN_FREE_SPACE_MARGIN_BYTES = 10L * 1024L * 1024L; // 10 MB de margem
    private static final long EXOPLAYER_PROBE_TIMEOUT_MS = 10_000L;

    public static class DetectedFormat {
        public final String format;    // "MP3", "M4A", "WAV", "OGG", "AAC", "FLAC", "UNKNOWN"
        public final String extension; // "mp3", "m4a", "wav", "ogg", "aac", "flac"
        public final String mimeType;

        public DetectedFormat(String format, String extension, String mimeType) {
            this.format = format;
            this.extension = extension;
            this.mimeType = mimeType;
        }
    }

    public static class AudioImportException extends Exception {
        public final String errorCode;

        public AudioImportException(String errorCode, String message) {
            super(message);
            this.errorCode = errorCode;
        }
    }

    /**
     * Importa um único URI SAF (content://) de forma transacional em streaming.
     * DEVE ser chamado fora da thread principal.
     */
    public static JSObject importSingleUri(Context context, Uri uri) {
        String displayName = "audio_importado";
        long reportedSize = -1L;
        String reportedMime = null;
        File stagingDir = null;
        File tempFile = null;

        try {
            if (uri == null) {
                throw new AudioImportException("DRIVE_ACCESS_FAILED", "Não foi possível acessar o arquivo selecionado (URI inválido).");
            }

            ContentResolver resolver = context.getContentResolver();
            reportedMime = resolver.getType(uri);

            // 1. Consulta metadados auxiliares via OpenableColumns (nunca assume que URI é caminho físico)
            try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        String qName = cursor.getString(nameIdx);
                        if (qName != null && !qName.trim().isEmpty()) {
                            displayName = qName.trim();
                        }
                    }
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        reportedSize = cursor.getLong(sizeIdx);
                    }
                }
            } catch (SecurityException secEx) {
                throw new AudioImportException("PERMISSION_DENIED", "Permissão de leitura indisponível para o arquivo selecionado.");
            } catch (Exception metaEx) {
                Log.w(TAG, "Aviso ao consultar metadados auxiliares do provedor: " + metaEx.getMessage());
            }

            // 2. Verifica espaço livre em getFilesDir()
            File filesDir = context.getFilesDir();
            long availableBytes = getAvailableBytes(filesDir);
            long requiredBytes = (reportedSize > 0 ? reportedSize : 0L) + MIN_FREE_SPACE_MARGIN_BYTES;
            if (availableBytes >= 0 && availableBytes < requiredBytes) {
                throw new AudioImportException("INSUFFICIENT_SPACE", "Espaço insuficiente no aparelho para copiar o áudio \"" + displayName + "\".");
            }

            // 3. Prepara pasta temporária isolada de staging
            String txId = "imp_" + System.currentTimeMillis() + "_" + UUID.randomUUID().toString().substring(0, 6);
            String audioId = "aud_" + System.currentTimeMillis() + "_" + UUID.randomUUID().toString().substring(0, 8);
            stagingDir = new File(filesDir, "import_staging/" + txId);
            if (!stagingDir.exists() && !stagingDir.mkdirs()) {
                throw new AudioImportException("COPY_FAILED", "Não foi possível criar área temporária privada para importação.");
            }
            tempFile = new File(stagingDir, audioId + ".tmp");

            // 4. Abre fluxo SAF via ContentResolver.openInputStream e copia em blocos de 64 KB calculando SHA-256
            long totalBytesWritten = 0L;
            String sha256Hex;
            MessageDigest digest;
            try {
                digest = MessageDigest.getInstance("SHA-256");
            } catch (NoSuchAlgorithmException e) {
                throw new AudioImportException("COPY_FAILED", "Algoritmo SHA-256 indisponível no dispositivo.");
            }

            InputStream in = null;
            try {
                in = resolver.openInputStream(uri);
            } catch (SecurityException secEx) {
                throw new AudioImportException("PERMISSION_DENIED", "Permissão de leitura indisponível para \"" + displayName + "\".");
            } catch (FileNotFoundException fnfEx) {
                throw new AudioImportException("DRIVE_ACCESS_FAILED", "Não foi possível acessar o arquivo \"" + displayName + "\" no provedor (Google Drive/armazenamento).");
            }

            if (in == null) {
                throw new AudioImportException("DRIVE_ACCESS_FAILED", "Não foi possível abrir o fluxo de leitura para \"" + displayName + "\".");
            }

            try (InputStream inputStream = in; FileOutputStream out = new FileOutputStream(tempFile)) {
                byte[] buffer = new byte[COPY_BUFFER_SIZE];
                int read;
                while ((read = inputStream.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    totalBytesWritten += read;
                }
                out.getFD().sync();
            } catch (IOException ioEx) {
                String msg = ioEx.getMessage() != null ? ioEx.getMessage() : "";
                if (msg.toLowerCase().contains("enospc") || msg.toLowerCase().contains("no space")) {
                    throw new AudioImportException("INSUFFICIENT_SPACE", "Espaço insuficiente no aparelho durante a cópia de \"" + displayName + "\".");
                }
                throw new AudioImportException("PROVIDER_STREAM_INTERRUPTED", "O download do provedor foi interrompido durante a cópia de \"" + displayName + "\".");
            }

            // 5. Valida tamanho real gravado
            if (totalBytesWritten <= 0L) {
                throw new AudioImportException("EMPTY_FILE", "O arquivo \"" + displayName + "\" está vazio (0 bytes).");
            }
            if (reportedSize > 0L && totalBytesWritten < reportedSize) {
                throw new AudioImportException("PROVIDER_STREAM_INTERRUPTED", "O download de \"" + displayName + "\" foi interrompido antes do término (" + totalBytesWritten + " de " + reportedSize + " bytes).");
            }

            sha256Hex = bytesToHex(digest.digest());

            // 6. Detecta formato real pelos magic bytes do conteúdo local (não confia cegamente em MIME ou extensão)
            DetectedFormat detected = detectAudioFormatFromFile(tempFile, displayName, reportedMime);
            if ("UNKNOWN".equals(detected.format)) {
                // Ainda tenta decodificação nativa caso seja container raro suportado pelo Android;
                // se a duração também falhar, rejeita claramente como formato não suportado.
                Log.w(TAG, "Assinatura binária não reconhecida diretamente para " + displayName + "; tentando validação por decodificador nativo.");
            }

            // 7. Calcula duração real a partir do ARQUIVO LOCAL:
            //    Primário: MediaMetadataRetriever (ms -> s)
            //    Secundário: Media3/ExoPlayer (STATE_READY sem play, com timeout e release)
            double durationSec = probeDurationWithMediaMetadataRetriever(tempFile);
            String durationSource = "MediaMetadataRetriever";
            if (durationSec <= 0.0) {
                durationSec = probeDurationWithExoPlayerFallback(context, tempFile);
                durationSource = "ExoPlayer";
            }

            if (durationSec <= 0.0 || Double.isNaN(durationSec) || Double.isInfinite(durationSec)) {
                if ("UNKNOWN".equals(detected.format)) {
                    throw new AudioImportException("UNSUPPORTED_FORMAT", "Formato não suportado ou arquivo inválido: \"" + displayName + "\".");
                }
                throw new AudioImportException("DURATION_UNREADABLE", "Não foi possível determinar a duração real de \"" + displayName + "\" (arquivo possivelmente corrompido).");
            }

            // 8. Commit seguro para getFilesDir()/audios/<audioId>.<ext>
            File audiosDir = new File(filesDir, "audios");
            if (!audiosDir.exists() && !audiosDir.mkdirs()) {
                throw new AudioImportException("COPY_FAILED", "Não foi possível preparar o diretório definitivo de áudios.");
            }
            String finalExt = detected.extension != null ? detected.extension : "mp3";
            String finalRelativePath = "audios/" + audioId + "." + finalExt;
            File finalFile = new File(filesDir, finalRelativePath);

            boolean moved = tempFile.renameTo(finalFile);
            if (!moved) {
                copyFileFallback(tempFile, finalFile);
                if (!tempFile.delete()) {
                    Log.w(TAG, "Não foi possível remover temporário após fallback de cópia: " + tempFile.getAbsolutePath());
                }
            }
            // Limpa pasta staging vazia desta transação
            cleanupDirQuietly(stagingDir);

            String customName = stripExtension(displayName).replaceAll("[_-]+", " ").trim();
            if (customName.isEmpty()) customName = displayName;

            JSObject okObj = new JSObject();
            okObj.put("ok", true);
            okObj.put("id", audioId);
            okObj.put("originalFileName", displayName);
            okObj.put("customName", customName);
            okObj.put("nativeRelativePath", finalRelativePath);
            okObj.put("mimeType", detected.mimeType);
            okObj.put("detectedFormat", detected.format);
            okObj.put("fileSize", totalBytesWritten);
            okObj.put("duration", Math.round(durationSec * 100.0) / 100.0);
            okObj.put("durationSource", durationSource);
            okObj.put("contentHash", sha256Hex);
            return okObj;

        } catch (AudioImportException impEx) {
            cleanupTempFileAndDir(tempFile, stagingDir);
            JSObject errObj = new JSObject();
            errObj.put("ok", false);
            errObj.put("originalFileName", displayName);
            errObj.put("errorCode", impEx.errorCode);
            errObj.put("errorMessage", impEx.getMessage());
            return errObj;
        } catch (Exception unexpected) {
            cleanupTempFileAndDir(tempFile, stagingDir);
            JSObject errObj = new JSObject();
            errObj.put("ok", false);
            errObj.put("originalFileName", displayName);
            errObj.put("errorCode", "COPY_FAILED");
            errObj.put("errorMessage", "Falha durante a cópia de \"" + displayName + "\": " + unexpected.getMessage());
            return errObj;
        }
    }

    /**
     * Identifica o formato real pelos magic bytes iniciais do arquivo local.
     */
    public static DetectedFormat detectAudioFormatFromFile(File file, String displayName, String reportedMime) {
        byte[] header = new byte[32];
        int read = 0;
        try (FileInputStream fis = new FileInputStream(file)) {
            read = fis.read(header);
        } catch (IOException e) {
            return new DetectedFormat("UNKNOWN", "mp3", "application/octet-stream");
        }
        if (read < 4) {
            return new DetectedFormat("UNKNOWN", "mp3", "application/octet-stream");
        }

        // MP3 com tag ID3
        if (header[0] == 'I' && header[1] == 'D' && header[2] == '3') {
            return new DetectedFormat("MP3", "mp3", "audio/mpeg");
        }
        // WAV (RIFF....WAVE)
        if (read >= 12 && header[0] == 'R' && header[1] == 'I' && header[2] == 'F' && header[3] == 'F'
                && header[8] == 'W' && header[9] == 'A' && header[10] == 'V' && header[11] == 'E') {
            return new DetectedFormat("WAV", "wav", "audio/wav");
        }
        // OGG / OPUS (OggS)
        if (header[0] == 'O' && header[1] == 'g' && header[2] == 'g' && header[3] == 'S') {
            return new DetectedFormat("OGG", "ogg", "audio/ogg");
        }
        // FLAC (fLaC)
        if (header[0] == 'f' && header[1] == 'L' && header[2] == 'a' && header[3] == 'C') {
            return new DetectedFormat("FLAC", "flac", "audio/flac");
        }
        // M4A / MP4 (....ftyp)
        if (read >= 8 && header[4] == 'f' && header[5] == 't' && header[6] == 'y' && header[7] == 'p') {
            return new DetectedFormat("M4A", "m4a", "audio/mp4");
        }
        // AAC ADTS (0xFF 0xF1 ou 0xFF 0xF9)
        int b0 = header[0] & 0xFF;
        int b1 = header[1] & 0xFF;
        if (b0 == 0xFF && (b1 == 0xF1 || b1 == 0xF9)) {
            return new DetectedFormat("AAC", "aac", "audio/aac");
        }
        // MP3 sem ID3 (MPEG frame sync: 11 bits 1 + layer != 00)
        if (b0 == 0xFF && (b1 & 0xE0) == 0xE0 && (b1 & 0x06) != 0x00) {
            return new DetectedFormat("MP3", "mp3", "audio/mpeg");
        }

        // Último recurso auxiliar (somente para sugerir extensão se decodificador nativo validar depois)
        String lowerName = displayName != null ? displayName.toLowerCase() : "";
        String lowerMime = reportedMime != null ? reportedMime.toLowerCase() : "";
        if (lowerMime.contains("mp4") || lowerMime.contains("m4a") || lowerName.endsWith(".m4a")) {
            return new DetectedFormat("UNKNOWN", "m4a", "audio/mp4");
        }
        if (lowerMime.contains("ogg") || lowerMime.contains("opus") || lowerName.endsWith(".ogg") || lowerName.endsWith(".opus")) {
            return new DetectedFormat("UNKNOWN", "ogg", "audio/ogg");
        }
        if (lowerMime.contains("wav") || lowerName.endsWith(".wav")) {
            return new DetectedFormat("UNKNOWN", "wav", "audio/wav");
        }
        if (lowerMime.contains("aac") || lowerName.endsWith(".aac")) {
            return new DetectedFormat("UNKNOWN", "aac", "audio/aac");
        }
        return new DetectedFormat("UNKNOWN", "mp3", "audio/mpeg");
    }

    /**
     * Primário: MediaMetadataRetriever sobre o arquivo local (ms -> segundos), com release() garantido.
     */
    private static double probeDurationWithMediaMetadataRetriever(File localFile) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(localFile.getAbsolutePath());
            String durMsStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (durMsStr != null && !durMsStr.trim().isEmpty()) {
                long durMs = Long.parseLong(durMsStr.trim());
                if (durMs > 0L) {
                    return durMs / 1000.0;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "MediaMetadataRetriever não obteve duração de " + localFile.getName() + ": " + e.getMessage());
        } finally {
            try {
                retriever.release();
            } catch (Exception ignored) {
                // Liberação segura
            }
        }
        return 0.0;
    }

    /**
     * Fallback: prepara Media3/ExoPlayer no arquivo local sem iniciar reprodução,
     * aguarda STATE_READY com timeout de 10s, lê getDuration() (ms -> segundos) e libera tudo.
     */
    private static double probeDurationWithExoPlayerFallback(Context context, File localFile) {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<Double> resultSec = new AtomicReference<>(0.0);
        AtomicReference<ExoPlayer> playerRef = new AtomicReference<>(null);
        Handler mainHandler = new Handler(Looper.getMainLooper());

        mainHandler.post(() -> {
            try {
                ExoPlayer probePlayer = new ExoPlayer.Builder(context.getApplicationContext()).build();
                playerRef.set(probePlayer);
                probePlayer.setPlayWhenReady(false);
                probePlayer.addListener(new Player.Listener() {
                    @Override
                    public void onPlaybackStateChanged(int playbackState) {
                        if (playbackState == Player.STATE_READY) {
                            long durMs = probePlayer.getDuration();
                            if (durMs != C.TIME_UNSET && durMs > 0L) {
                                resultSec.set(durMs / 1000.0);
                            }
                            latch.countDown();
                        } else if (playbackState == Player.STATE_ENDED) {
                            latch.countDown();
                        }
                    }

                    @Override
                    public void onPlayerError(@NonNull PlaybackException error) {
                        Log.w(TAG, "ExoPlayer fallback erro ao sondar duração: " + error.getMessage());
                        latch.countDown();
                    }
                });
                probePlayer.setMediaItem(MediaItem.fromUri(Uri.fromFile(localFile)));
                probePlayer.prepare();
            } catch (Exception e) {
                Log.w(TAG, "Falha ao instanciar ExoPlayer fallback: " + e.getMessage());
                latch.countDown();
            }
        });

        try {
            latch.await(EXOPLAYER_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        } finally {
            CountDownLatch releaseLatch = new CountDownLatch(1);
            mainHandler.post(() -> {
                ExoPlayer p = playerRef.getAndSet(null);
                if (p != null) {
                    try {
                        p.stop();
                        p.release();
                    } catch (Exception ignored) {
                    }
                }
                releaseLatch.countDown();
            });
            try {
                releaseLatch.await(2000L, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }

        return resultSec.get();
    }

    private static long getAvailableBytes(File dir) {
        try {
            StatFs statFs = new StatFs(dir.getAbsolutePath());
            return statFs.getAvailableBytes();
        } catch (Exception e) {
            return -1L;
        }
    }

    private static void copyFileFallback(File src, File dst) throws IOException {
        try (FileInputStream in = new FileInputStream(src); FileOutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[COPY_BUFFER_SIZE];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            out.getFD().sync();
        }
    }

    private static void cleanupTempFileAndDir(File tempFile, File stagingDir) {
        if (tempFile != null && tempFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            tempFile.delete();
        }
        cleanupDirQuietly(stagingDir);
    }

    private static void cleanupDirQuietly(File dir) {
        if (dir == null || !dir.exists()) return;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File c : children) {
                //noinspection ResultOfMethodCallIgnored
                c.delete();
            }
        }
        //noinspection ResultOfMethodCallIgnored
        dir.delete();
    }

    private static String stripExtension(String name) {
        if (name == null) return "";
        int dot = name.lastIndexOf('.');
        return dot > 0 ? name.substring(0, dot) : name;
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }
}
