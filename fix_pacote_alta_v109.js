const fs = require('fs');
const path = require('path');

function read(rel) {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');
}
function write(rel, content) {
  fs.writeFileSync(path.join(process.cwd(), rel), content, 'utf8');
}
function replaceOnce(src, anchor, replacement, label) {
  if (src.includes(replacement)) {
    console.log('[SKIP] Já aplicado:', label);
    return src;
  }
  if (!src.includes(anchor)) {
    throw new Error('Âncora não encontrada para: ' + label);
  }
  console.log('[OK] Aplicado:', label);
  return src.replace(anchor, replacement);
}

// =========================================================================
// 1. StudyAudioPlugin.java:
//    - Imports para ZipInputStream, Map/Set, TimeZone
//    - Helper runOnUiThreadSafe(...) eliminando 13 riscos de NullPointerException
//    - loadQueueAndPlay e restoreSessionAndPlay movidos para playerExecutor
//    - Restauração de backup .ZIP em streaming nativo (sem limite de 512 MB)
//      com staging, CRC-32, anti-path-traversal, confirmação e rollback físico
//    - clearAllNativeIntervals no commit da restauração
//    - UTC correto no exportedAt do backup streaming
// =========================================================================
const pluginPath = 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java';
let plugin = read(pluginPath);

const importsAnchor = `import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;`;

const importsReplacement = `import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;`;

plugin = replaceOnce(plugin, importsAnchor, importsReplacement, 'StudyAudioPlugin imports (ZipInputStream, Map, Set, TimeZone)');

const helperAnchor = `    private static int mapRepeatModeToMedia3(String mode) {`;
const helperReplacement = `    private void runOnUiThreadSafe(Runnable action, PluginCall call) {
        Activity act = getActivity();
        if (act == null || act.isFinishing() || act.isDestroyed()) {
            if (call != null) {
                call.reject("Atividade indisponível no momento.");
            }
            return;
        }
        act.runOnUiThread(action);
    }

    private static int mapRepeatModeToMedia3(String mode) {`;

plugin = replaceOnce(plugin, helperAnchor, helperReplacement, 'StudyAudioPlugin runOnUiThreadSafe helper');

// Substitui todas as chamadas diretas a getActivity().runOnUiThread(() -> { por runOnUiThreadSafe(() -> {
// Precisamos fechar corretamente com }, call); ou }, null);
// Como cada bloco termina com "});" vamos fazer a substituição segura preservando a estrutura exata:
const rawUiThreadCount = (plugin.match(/getActivity\(\)\.runOnUiThread\(/g) || []).length;
if (rawUiThreadCount > 0) {
  plugin = plugin.replace(/getActivity\(\)\.runOnUiThread\(/g, 'runOnUiThreadSafe(');
  // Adiciona sobrecarga de 1 argumento para manter todas as chamadas existentes 100% compatíveis e limpas!
  plugin = replaceOnce(
    plugin,
    `    private void runOnUiThreadSafe(Runnable action, PluginCall call) {`,
    `    private void runOnUiThreadSafe(Runnable action) {
        runOnUiThreadSafe(action, null);
    }

    private void runOnUiThreadSafe(Runnable action, PluginCall call) {`,
    'StudyAudioPlugin runOnUiThreadSafe(Runnable) overload'
  );
  console.log('[OK] Protegidas ' + rawUiThreadCount + ' chamadas getActivity().runOnUiThread -> runOnUiThreadSafe');
} else {
  console.log('[SKIP] getActivity().runOnUiThread já protegido');
}

// Mover loadQueueAndPlay e restoreSessionAndPlay para playerExecutor
const loadQueueAnchor = `    @PluginMethod
    public void loadQueueAndPlay(PluginCall call) {`;
const loadQueueIdx = plugin.indexOf(loadQueueAnchor);
if (loadQueueIdx !== -1) {
  const nextMethodIdx = plugin.indexOf('@PluginMethod', loadQueueIdx + loadQueueAnchor.length);
  const block = plugin.slice(loadQueueIdx, nextMethodIdx);
  if (block.includes('importExecutor.execute(() -> {')) {
    const updatedBlock = block.replace('importExecutor.execute(() -> {', 'playerExecutor.execute(() -> {');
    plugin = plugin.slice(0, loadQueueIdx) + updatedBlock + plugin.slice(nextMethodIdx);
    console.log('[OK] Aplicado: loadQueueAndPlay -> playerExecutor');
  } else {
    console.log('[SKIP] Já aplicado: loadQueueAndPlay -> playerExecutor');
  }
}

const restoreSessAnchor = `    @PluginMethod
    public void restoreSessionAndPlay(PluginCall call) {`;
const restoreSessIdx = plugin.indexOf(restoreSessAnchor);
if (restoreSessIdx !== -1) {
  const nextMethodIdx = plugin.indexOf('@PluginMethod', restoreSessIdx + restoreSessAnchor.length);
  const block = plugin.slice(restoreSessIdx, nextMethodIdx);
  if (block.includes('importExecutor.execute(() -> {')) {
    const updatedBlock = block.replace('importExecutor.execute(() -> {', 'playerExecutor.execute(() -> {');
    plugin = plugin.slice(0, restoreSessIdx) + updatedBlock + plugin.slice(nextMethodIdx);
    console.log('[OK] Aplicado: restoreSessionAndPlay -> playerExecutor');
  } else {
    console.log('[SKIP] Já aplicado: restoreSessionAndPlay -> playerExecutor');
  }
}

// UTC correto no exportedAt do backup streaming
const tzAnchor = `                manifest.put("exportedAt", new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US).format(new java.util.Date()));`;
const tzReplacement = `                java.text.SimpleDateFormat isoUtc = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US);
                isoUtc.setTimeZone(TimeZone.getTimeZone("UTC"));
                manifest.put("exportedAt", isoUtc.format(new java.util.Date()));`;
plugin = replaceOnce(plugin, tzAnchor, tzReplacement, 'StudyAudioPlugin UTC timezone in exportedAt');

// Adicionar métodos nativos de restauração streaming (sem limite de 512 MB) antes do último "}"
const endOfPluginAnchor = `                Log.e(TAG, "Erro no backup streaming nativo: " + e.getMessage());
                call.reject("Erro ao gerar backup em streaming: " + e.getMessage());
            }
        });
    }
    
}`;

const streamingRestoreMethods = `                Log.e(TAG, "Erro no backup streaming nativo: " + e.getMessage());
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
        if (name.startsWith("/") || name.startsWith("\\\\") || name.contains("..")) return false;
        if (name.contains("\\0")) return false;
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
                                if (relName.isEmpty() || relName.contains("/") || relName.contains("\\\\")) {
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
    
}`;

plugin = replaceOnce(plugin, endOfPluginAnchor, streamingRestoreMethods, 'StudyAudioPlugin native streaming backup restore (no 512MB limit)');
write(pluginPath, plugin);

// =========================================================================
// 2. index.html:
//    - id="labelRestoreBackupFile" no botão Restaurar Backup
//    - Texto claro de Revisão Espaçada opcional nas Configurações
//    - Versão 1.0.9 na aba Ajustes
// =========================================================================
let html = read('index.html');

html = replaceOnce(
  html,
  `<strong style="font-size:13px; display:block;">Exibir Revisões Espaçadas (24h/7d/30d)</strong>
            <span style="font-size:11px; color:var(--text-secondary);">Permite ocultar o bloco de curva do esquecimento se não utilizar.</span>`,
  `<strong style="font-size:13px; display:block;">Ativar Revisão Espaçada (24h / 7d / 30d)</strong>
            <span style="font-size:11px; color:var(--text-secondary);">Opcional: quando ativada, agenda revisões automáticas após concluir cada aula (inclusive com tela apagada) e exibe o bloco na tela Início.</span>`,
  'index.html optional spaced repetition copy'
);

html = replaceOnce(
  html,
  `<label for="inputRestoreBackupFile" class="btn-secondary" style="cursor:pointer;">Restaurar Backup (.ZIP / .JSON)</label>`,
  `<label id="labelRestoreBackupFile" for="inputRestoreBackupFile" class="btn-secondary" style="cursor:pointer;">Restaurar Backup (.ZIP / .JSON)</label>`,
  'index.html labelRestoreBackupFile id'
);

html = replaceOnce(
  html,
  `<strong style="color:var(--text-primary);">Principais Recursos Integrados (v1.0):</strong>`,
  `<strong style="color:var(--text-primary);">Principais Recursos Integrados (v1.0.9):</strong>`,
  'index.html version label 1'
);

html = replaceOnce(
  html,
  `<span style="font-size:11px; color:var(--text-muted);">Versão 1.0 • Arquitetura Offline-First Tática</span>`,
  `<span style="font-size:11px; color:var(--text-muted);">Versão 1.0.9 • Arquitetura Offline-First Tática</span>`,
  'index.html version label 2'
);

write('index.html', html);

// =========================================================================
// 3. src/ui/app.js:
//    - Revisão Espaçada 100% opcional (só agenda quando showSpacedRepetition !== false)
//    - Quando ativada, agenda automaticamente inclusive após conclusão com tela apagada
//      (runNativeBackgroundSync) e avança estágio ao reouvir revisão vencida
//    - Restauração streaming nativa no Android (sem limite de 512 MB) + limpeza de
//      intervalos nativos no fallback Web
// =========================================================================
let app = read('src/ui/app.js');

// 3a. Helper isSpacedRepetitionEnabled + onAudioCompletedSpacedReview
const srsAnchor = `    function scheduleNextSpacedReview(audioObj, baseTimestampMs = Date.now()) {
      const currentStage = Number(audioObj.srsStage || 0);
      const nextStage = Math.min(SRS_INTERVALS_DAYS.length, currentStage + 1);
      const daysToAdd = SRS_INTERVALS_DAYS[Math.min(currentStage, SRS_INTERVALS_DAYS.length - 1)];
      audioObj.srsStage = nextStage;
      audioObj.nextReviewAt = new Date(baseTimestampMs + daysToAdd * 24 * 60 * 60 * 1000).toISOString();
    }`;

const srsReplacement = `    function isSpacedRepetitionEnabled() {
      return Boolean(appState && appState.settings && appState.settings.showSpacedRepetition !== false);
    }

    function scheduleNextSpacedReview(audioObj, baseTimestampMs = Date.now()) {
      if (!audioObj || !isSpacedRepetitionEnabled()) return;
      const currentStage = Number(audioObj.srsStage || 0);
      const nextStage = Math.min(SRS_INTERVALS_DAYS.length, currentStage + 1);
      const daysToAdd = SRS_INTERVALS_DAYS[Math.min(currentStage, SRS_INTERVALS_DAYS.length - 1)];
      audioObj.srsStage = nextStage;
      audioObj.nextReviewAt = new Date(baseTimestampMs + daysToAdd * 24 * 60 * 60 * 1000).toISOString();
    }

    function handleCompletedAudioSpacedReview(audioObj, baseTimestampMs = Date.now()) {
      if (!audioObj || !isSpacedRepetitionEnabled()) return false;
      if (!audioObj.nextReviewAt) {
        scheduleNextSpacedReview(audioObj, baseTimestampMs);
        return true;
      }
      const dueMs = new Date(audioObj.nextReviewAt).getTime();
      if (!isNaN(dueMs) && dueMs <= baseTimestampMs) {
        if ((audioObj.srsStage || 0) >= 3) {
          audioObj.nextReviewAt = null;
        } else {
          scheduleNextSpacedReview(audioObj, baseTimestampMs);
        }
        return true;
      }
      return false;
    }`;

app = replaceOnce(app, srsAnchor, srsReplacement, 'app.js optional spaced repetition helpers');

// 3b. Usar handleCompletedAudioSpacedReview no player web (ended) e nativo (naturalEnded)
app = replaceOnce(
  app,
  `        // Agenda automaticamente Revisão Espaçada (24h -> 7d -> 30d) sem alterar os ciclos da matéria
        if (!audioObj.nextReviewAt) {
          scheduleNextSpacedReview(audioObj);
        }
        showToast(\`"\${audioObj.customName}" concluído! Revisão espaçada agendada.\`);`,
  `        // Agenda Revisão Espaçada somente se o usuário manteve o recurso ativado em Ajustes
        const srsUpdated = handleCompletedAudioSpacedReview(audioObj);
        showToast(srsUpdated ? \`"\${audioObj.customName}" concluído! Revisão espaçada agendada.\` : \`"\${audioObj.customName}" concluído!\`);`,
  'app.js web ended optional SRS'
);

app = replaceOnce(
  app,
  `                    if (!endedAud.nextReviewAt) scheduleNextSpacedReview(endedAud);
                    showToast(\`"\${endedAud.customName}" concluído pelo player nativo!\`);`,
  `                    handleCompletedAudioSpacedReview(endedAud);
                    showToast(\`"\${endedAud.customName}" concluído pelo player nativo!\`);`,
  'app.js native naturalEnded optional SRS'
);

// 3c. Pós-segundo plano (runNativeBackgroundSync): se alguma aula concluiu com tela apagada,
//     aplica handleCompletedAudioSpacedReview (somente se ativada pelo usuário!)
const bgSyncAnchor = `          try {
            const syncOut = await ctrl.syncWithTransactionalAck({
              fetchPendingEventsFn: async () => {
                const res = await plugin.fetchPendingBackgroundTelemetry();
                return res && res.eventsJson ? JSON.parse(res.eventsJson) : [];
              },
              fetchSnapshotFn: async () => (typeof plugin.getPlaybackSnapshot === "function" ? plugin.getPlaybackSnapshot() : null),
              persistStateFn: async () => persistAppState(),
              acknowledgeNativeEventsFn: async (upToSeqId) => plugin.acknowledgeBackgroundTelemetry({ upToSeqId })
            });
            if (syncOut && (syncOut.processedCount > 0 || syncOut.snapshotApplied)) {
              syncNativeTimersToUI();
              renderAll();
            }`;

const bgSyncReplacement = `          try {
            const previouslyCompletedIds = new Set(
              (appState.audios || []).filter(a => a && a.status === 'completed').map(a => a.id)
            );
            const syncOut = await ctrl.syncWithTransactionalAck({
              fetchPendingEventsFn: async () => {
                const res = await plugin.fetchPendingBackgroundTelemetry();
                return res && res.eventsJson ? JSON.parse(res.eventsJson) : [];
              },
              fetchSnapshotFn: async () => (typeof plugin.getPlaybackSnapshot === "function" ? plugin.getPlaybackSnapshot() : null),
              persistStateFn: async () => persistAppState(),
              acknowledgeNativeEventsFn: async (upToSeqId) => plugin.acknowledgeBackgroundTelemetry({ upToSeqId })
            });
            if (syncOut && (syncOut.processedCount > 0 || syncOut.snapshotApplied)) {
              let srsChanged = false;
              if (isSpacedRepetitionEnabled()) {
                for (const aud of (appState.audios || [])) {
                  if (aud && aud.status === 'completed' && !previouslyCompletedIds.has(aud.id)) {
                    if (handleCompletedAudioSpacedReview(aud)) srsChanged = true;
                  }
                }
              }
              if (srsChanged) await persistAppState();
              syncNativeTimersToUI();
              renderAll();
            }`;

app = replaceOnce(app, bgSyncAnchor, bgSyncReplacement, 'app.js runNativeBackgroundSync optional SRS for screen-off completions');

// 3d. Restauração streaming nativa no Android (sem limite de 512 MB) + limpeza de intervalos nativos no fallback
const restoreHookAnchor = `      document.getElementById('inputRestoreBackupFile').addEventListener('change', async (e) => {`;
const restoreHookReplacement = `      const restoreBackupLabel = document.getElementById('labelRestoreBackupFile');
      if (restoreBackupLabel) {
        restoreBackupLabel.addEventListener('click', async (ev) => {
          if (!isNativeAudioActive()) return;
          const nativePlugin = getNativeAudioPlugin();
          if (!nativePlugin || typeof nativePlugin.pickAndValidateBackupZip !== 'function' || typeof nativePlugin.commitStagedBackupRestore !== 'function') {
            return;
          }
          ev.preventDefault();
          try {
            showToast('Abrindo seletor de backup .ZIP (modo streaming sem limite de tamanho)...');
            const valRes = await nativePlugin.pickAndValidateBackupZip();
            if (!valRes || valRes.cancelled) return;
            const sum = valRes.summary || {};
            const mbStr = sum.totalBytes ? \` (\${(sum.totalBytes / (1024 * 1024)).toFixed(1)} MB)\` : '';
            const cRes = await openCustomDialog({
              title: 'Backup Validado — Confirmar Restauração?',
              message: \`Integridade verificada (CRC-32): \${sum.subjectsCount || 0} matéria(s), \${sum.audiosCount || 0} áudio(s) (\${sum.binariesCount || 0} binário(s))\${mbStr}. Substituir os dados atuais?\`,
              confirmText: 'Sim, Substituir e Restaurar'
            });
            if (!cRes.confirmed) {
              if (typeof nativePlugin.cancelStagedBackupRestore === 'function') {
                await nativePlugin.cancelStagedBackupRestore().catch(() => {});
              }
              return;
            }

            stopPlaybackAndClear();
            LocalDB.beginOperationLock('restore');
            try {
              const parsedState = JSON.parse(valRes.stateJson);
              const commitRes = await nativePlugin.commitStagedBackupRestore();
              if (!commitRes || !commitRes.ok) {
                throw new Error('Falha ao efetivar arquivos de áudio da restauração.');
              }
              const saveRes = await LocalDB.saveState(parsedState);
              if (saveRes && saveRes.ok === false) {
                throw new Error(saveRes.error || 'Falha ao salvar estado restaurado.');
              }
              appState = Object.assign(StudyEngine.createInitialState(), parsedState);
              sessionController = null; sessionRecoveryCoordinator = null;
              applyTheme(appState.settings ? appState.settings.theme : 'dark');
              selectedLibrarySubjectId = appState.subjects[0] ? appState.subjects[0].id : null;
              renderAll();
              showToast(\`Backup restaurado em streaming com sucesso (\${commitRes.restoredBinariesCount || 0} áudio(s) recuperados)!\`);
            } finally {
              LocalDB.endOperationLock('restore');
            }
          } catch (err) {
            showToast((err && err.message) ? err.message : 'Erro ao restaurar backup .ZIP.', 'error');
          }
        });
      }

      document.getElementById('inputRestoreBackupFile').addEventListener('change', async (e) => {`;

app = replaceOnce(app, restoreHookAnchor, restoreHookReplacement, 'app.js native streaming backup restore handler');

const restoreFallbackClearAnchor = `        appState = restoreRes.restoredState;
        sessionController = null; sessionRecoveryCoordinator = null;`;
const restoreFallbackClearReplacement = `        if (isNativeAudioActive()) {
          const np = getNativeAudioPlugin();
          if (np && typeof np.clearNativeIntervals === 'function') {
            await np.clearNativeIntervals({ clearAll: true }).catch(() => {});
          }
        }
        appState = restoreRes.restoredState;
        sessionController = null; sessionRecoveryCoordinator = null;`;

app = replaceOnce(app, restoreFallbackClearAnchor, restoreFallbackClearReplacement, 'app.js fallback restore clearAllNativeIntervals');

write('src/ui/app.js', app);

// =========================================================================
// 4. Bump de versão para 1.0.9 (versionCode 9) em build.gradle e package.json
// =========================================================================
const gradlePath = 'android/app/build.gradle';
let gradle = read(gradlePath);
gradle = replaceOnce(
  gradle,
  `        versionCode 8\n        versionName "1.0.8"`,
  `        versionCode 9\n        versionName "1.0.9"`,
  'build.gradle version 1.0.9 (versionCode 9)'
);
write(gradlePath, gradle);

// Ajusta V108-05 para aceitar versionCode >= 8 (compatível com evolução para 1.0.9+)
const t108Path = 'tests/test_pacote_melhorias_v108.js';
if (fs.existsSync(t108Path)) {
  let t108 = read(t108Path);
  t108 = replaceOnce(
    t108,
    `assert.ok(gradleSrc.includes('versionCode 8') && gradleSrc.includes('versionName "1.0.8"'));`,
    `const vcMatch = gradleSrc.match(/versionCode\\s+(\\d+)/); assert.ok(vcMatch && Number(vcMatch[1]) >= 8);`,
    'test_pacote_melhorias_v108.js versionCode >= 8'
  );
  write(t108Path, t108);
}

// =========================================================================
// 5. Nova suíte de regressão: tests/test_pacote_alta_v109.js
// =========================================================================
const testV109 = `const assert = require('assert');
const fs = require('fs');
const path = require('path');

const pluginSrc = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src/ui/app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const gradleSrc = fs.readFileSync(path.join(__dirname, '..', 'android/app/build.gradle'), 'utf8');

let passed = 0;
let failed = 0;
function runTest(id, title, fn) {
  try {
    fn();
    console.log('[PASS] ' + id + ' — ' + title);
    passed++;
  } catch (err) {
    console.error('[FAIL] ' + id + ' — ' + title + ': ' + err.message);
    failed++;
  }
}

runTest('V109-01', 'Restauração streaming nativa (sem limite 512MB) com staging, CRC-32, anti-traversal e rollback', () => {
  assert.ok(pluginSrc.includes('public void pickAndValidateBackupZip(PluginCall call)'));
  assert.ok(pluginSrc.includes('public void commitStagedBackupRestore(PluginCall call)'));
  assert.ok(pluginSrc.includes('public void cancelStagedBackupRestore(PluginCall call)'));
  assert.ok(pluginSrc.includes('ZipInputStream zis = new ZipInputStream(rawIn)'));
  assert.ok(pluginSrc.includes('isSafeZipEntryPath(entryName)'));
  assert.ok(pluginSrc.includes('StudyAudioMediaService.clearAllNativeIntervals(appContext)'));
  assert.ok(appSrc.includes('nativePlugin.pickAndValidateBackupZip()'));
  assert.ok(appSrc.includes('nativePlugin.commitStagedBackupRestore()'));
});

runTest('V109-02', 'Zero chamadas cruas a getActivity().runOnUiThread (todas protegidas por runOnUiThreadSafe)', () => {
  assert.ok(pluginSrc.includes('private void runOnUiThreadSafe(Runnable action, PluginCall call)'));
  assert.strictEqual((pluginSrc.match(/getActivity\\(\\)\\.runOnUiThread\\(/g) || []).length, 0);
});

runTest('V109-03', 'loadQueueAndPlay e restoreSessionAndPlay movidos para playerExecutor (não travam durante backup/importação)', () => {
  const loadBlock = pluginSrc.slice(pluginSrc.indexOf('public void loadQueueAndPlay'), pluginSrc.indexOf('public void restoreSessionAndPlay'));
  const restoreBlock = pluginSrc.slice(pluginSrc.indexOf('public void restoreSessionAndPlay'), pluginSrc.indexOf('public void play(PluginCall call)'));
  assert.ok(loadBlock.includes('playerExecutor.execute('));
  assert.ok(!loadBlock.includes('importExecutor.execute('));
  assert.ok(restoreBlock.includes('playerExecutor.execute('));
  assert.ok(!restoreBlock.includes('importExecutor.execute('));
});

runTest('V109-04', 'Revisão Espaçada opcional controlada nas Configurações + funciona com tela apagada quando ativada', () => {
  assert.ok(appSrc.includes('function isSpacedRepetitionEnabled()'));
  assert.ok(appSrc.includes('function handleCompletedAudioSpacedReview('));
  assert.ok(appSrc.includes('if (!audioObj || !isSpacedRepetitionEnabled()) return;'));
  assert.ok(appSrc.includes('previouslyCompletedIds'));
  assert.ok(htmlSrc.includes('Ativar Revisão Espaçada (24h / 7d / 30d)'));
});

runTest('V109-05', 'UTC correto no backup streaming e versão atualizada para 1.0.9 (versionCode 9)', () => {
  assert.ok(pluginSrc.includes('TimeZone.getTimeZone("UTC")'));
  assert.ok(gradleSrc.includes('versionCode 9') && gradleSrc.includes('versionName "1.0.9"'));
  assert.ok(htmlSrc.includes('Versão 1.0.9'));
});

console.log('\\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
`;
write('tests/test_pacote_alta_v109.js', testV109);
console.log('[OK] Criado: tests/test_pacote_alta_v109.js');

const pkgPath = path.join(process.cwd(), 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = '1.0.9';
const testCmd = 'node tests/test_pacote_alta_v109.js';
if (!pkg.scripts.test.includes(testCmd)) {
  pkg.scripts.test += ' && ' + testCmd;
}
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
console.log('[OK] Atualizado package.json para v1.0.9 e teste registrado');