#!/usr/bin/env node
'use strict';

/**
 * fix_pacote_media_v1010.js
 * ============================================================================
 * Pacote de Melhorias Médias & Polimento Técnico — Foco Áudio Concursos v1.0.10
 * ============================================================================
 * 1. [JAVA] Offload de recordNativeInterval não-forçado para thread única
 *    dedicada (NATIVE_INTERVAL_IO_EXECUTOR) com guarda de geração atômica
 *    (NATIVE_INTERVAL_GENERATION) — elimina parsing JSON/SharedPreferences na
 *    Main Thread a cada 500ms sem risco de ressuscitar intervalos apagados
 *    ou regredir lastPositionSec.
 * 2. [JS/STORAGE] Espelho em localStorage sem capas base64 pesadas
 *    (serializeStateForLocalStorageMirror em localDb.js) — evita
 *    QuotaExceededError silencioso mantendo 100% das capas no IndexedDB.
 * 3. [JS/PLAYER] Resolução correta de próxima faixa em naturalEnded quando o
 *    Modo Revisão Intercalada (interleavedQueueIds) está ativo, pulando
 *    eventuais faixas removidas e atualizando activeSubjectId.
 * 4. [JS/UI] Bloqueio seguro dos botões de reordenação (↑/↓) quando o filtro
 *    de prioridade está ativo na biblioteca, impedindo troca acidental com
 *    aulas ocultas.
 * 5. [JS/UI] Ordenação numérica natural automática (Aula 1, Aula 2, ...,
 *    Aula 10) na importação em lote (seletor nativo Android SAF e fallback Web).
 * 6. [UI/CSS + VERSÃO] Corrige CSS inválido `shrink:0` -> `flex-shrink:0`,
 *    adiciona safe-area-inset nos modais (Android 15/16 edge-to-edge),
 *    remove borda verde legada do card "Continuar de onde parou" e atualiza
 *    a versão para 1.0.10 (versionCode 10) + suíte de regressão dedicada.
 *
 * Script 100% idempotente e seguro para Windows (CRLF) e Linux/Mac (LF).
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

function write(rel, content) {
  const full = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function replaceOnce(src, oldStr, newStr, label) {
  if (src.includes(newStr)) {
    console.log(`  [OK - já aplicado] ${label}`);
    return src;
  }
  if (!src.includes(oldStr)) {
    throw new Error(`Âncora não encontrada para: ${label}`);
  }
  const idx = src.indexOf(oldStr);
  const secondIdx = src.indexOf(oldStr, idx + oldStr.length);
  if (secondIdx !== -1) {
    throw new Error(`Âncora ambígua (múltiplas ocorrências) para: ${label}`);
  }
  console.log(`  [APLICADO] ${label}`);
  return src.slice(0, idx) + newStr + src.slice(idx + oldStr.length);
}

console.log('=== Aplicando Pacote de Melhorias Médias (v1.0.10) ===\n');

// ----------------------------------------------------------------------------
// 1. StudyAudioMediaService.java — Offload de recordNativeInterval não-forçado
// ----------------------------------------------------------------------------
console.log('[1/6] StudyAudioMediaService.java (offload seguro de intervalos nativos)');
{
  const rel = 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java';
  let src = read(rel);

  src = replaceOnce(
    src,
    `import java.util.UUID;`,
    `import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;`,
    'Imports ExecutorService/Executors/AtomicLong em StudyAudioMediaService.java'
  );

  src = replaceOnce(
    src,
    `    public static void recordNativeInterval(
            Context ctx,
            String audioId,
            double startSec,
            double endSec,
            double exoDurationSec,
            boolean naturalEnded,
            boolean forceCommit
    ) {
        if (ctx == null || audioId == null || audioId.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);
                JSONObject root = new JSONObject(prefs.getString(KEY_NATIVE_INTERVALS_JSON, "{}"));
                JSONObject entry = root.optJSONObject(audioId);
                if (entry == null) {
                    entry = new JSONObject();
                }
                JSONArray existing = entry.optJSONArray("intervals");
                JSONArray updated = mergeIntervalsNative(existing, startSec, endSec);
                entry.put("intervals", updated);
                if (endSec > 0.0) {
                    entry.put("lastPositionSec", Math.round(endSec * 1000.0) / 1000.0);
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
    }`,
    `    // Executor single-thread para persistência assíncrona dos ticks de 500ms fora da Main Thread,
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
    }`,
    'Offload de recordNativeInterval com guarda de geração em StudyAudioMediaService.java'
  );

  src = replaceOnce(
    src,
    `    public static void clearNativeIntervalsForAudio(Context ctx, String audioId) {
        if (ctx == null || audioId == null || audioId.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            try {`,
    `    public static void clearNativeIntervalsForAudio(Context ctx, String audioId) {
        if (ctx == null || audioId == null || audioId.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            NATIVE_INTERVAL_GENERATION.incrementAndGet();
            try {`,
    'Incrementa NATIVE_INTERVAL_GENERATION em clearNativeIntervalsForAudio'
  );

  src = replaceOnce(
    src,
    `    public static void clearNativeIntervalsForAudios(Context ctx, List<String> audioIds) {
        if (ctx == null || audioIds == null || audioIds.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            try {`,
    `    public static void clearNativeIntervalsForAudios(Context ctx, List<String> audioIds) {
        if (ctx == null || audioIds == null || audioIds.isEmpty()) return;
        synchronized (TELEMETRY_LOCK) {
            NATIVE_INTERVAL_GENERATION.incrementAndGet();
            try {`,
    'Incrementa NATIVE_INTERVAL_GENERATION em clearNativeIntervalsForAudios'
  );

  src = replaceOnce(
    src,
    `    public static void clearAllNativeIntervals(Context ctx) {
        if (ctx == null) return;
        synchronized (TELEMETRY_LOCK) {
            SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);`,
    `    public static void clearAllNativeIntervals(Context ctx) {
        if (ctx == null) return;
        synchronized (TELEMETRY_LOCK) {
            NATIVE_INTERVAL_GENERATION.incrementAndGet();
            SharedPreferences prefs = ctx.getSharedPreferences(NATIVE_INTERVALS_PREFS, Context.MODE_PRIVATE);`,
    'Incrementa NATIVE_INTERVAL_GENERATION em clearAllNativeIntervals'
  );

  write(rel, src);
}

// ----------------------------------------------------------------------------
// 2. src/storage/localDb.js — Espelho localStorage sem capas base64 pesadas
// ----------------------------------------------------------------------------
console.log('\n[2/6] src/storage/localDb.js (espelho leve no localStorage)');
{
  const rel = 'src/storage/localDb.js';
  let src = read(rel);

  src = replaceOnce(
    src,
    `  async function saveState(state, options = {}) {
    const requireDurable = Boolean(options && options.requireDurable);
    const serializedState = JSON.stringify(state);
    const db = await openDB();
    if (db) {
      return new Promise((resolve) => {
        try {
          const tx = db.transaction([STATE_STORE], 'readwrite');
          tx.objectStore(STATE_STORE).put(state, 'main');
          tx.oncomplete = () => {
            try {
              if (typeof localStorage !== 'undefined') {
                localStorage.setItem(FALLBACK_LS_KEY, serializedState);
              }
            } catch (e) {}
            memoryState = JSON.parse(serializedState);
            resolve({ ok: true, durable: true, isPersistent: true, backend: 'indexeddb' });
          };
          tx.onerror = (ev) => {
            const err = ev && ev.target && ev.target.error;
            resolve({
              ok: false,
              durable: false,
              isPersistent: false,
              errorType: err && err.name === 'QuotaExceededError' ? 'QuotaExceededError' : 'StorageWriteError',
              error: err ? err.message : 'Falha ao gravar estado no IndexedDB.'
            });
          };
        } catch (e) {
          resolve({ ok: false, durable: false, isPersistent: false, errorType: e.name || 'Error', error: e.message });
        }
      });
    }

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(FALLBACK_LS_KEY, serializedState);
        memoryState = JSON.parse(serializedState);
        return { ok: true, durable: true, isPersistent: true, backend: 'localstorage_fallback' };
      }
    } catch (e) {}`,
    `  function serializeStateForLocalStorageMirror(state) {
    if (!state || typeof state !== 'object') return JSON.stringify(state);
    const stripDataUrl = (val) => (typeof val === 'string' && val.startsWith('data:') ? null : val);
    const mirror = {
      ...state,
      subjects: Array.isArray(state.subjects)
        ? state.subjects.map((s) => (s && typeof s === 'object' ? { ...s, coverImage: stripDataUrl(s.coverImage) } : s))
        : state.subjects,
      audios: Array.isArray(state.audios)
        ? state.audios.map((a) => (a && typeof a === 'object' ? { ...a, coverImage: stripDataUrl(a.coverImage) } : a))
        : state.audios
    };
    return JSON.stringify(mirror);
  }

  async function saveState(state, options = {}) {
    const requireDurable = Boolean(options && options.requireDurable);
    const serializedState = JSON.stringify(state);
    const db = await openDB();
    if (db) {
      return new Promise((resolve) => {
        try {
          const tx = db.transaction([STATE_STORE], 'readwrite');
          tx.objectStore(STATE_STORE).put(state, 'main');
          tx.oncomplete = () => {
            try {
              if (typeof localStorage !== 'undefined') {
                localStorage.setItem(FALLBACK_LS_KEY, serializeStateForLocalStorageMirror(state));
              }
            } catch (e) {}
            memoryState = JSON.parse(serializedState);
            resolve({ ok: true, durable: true, isPersistent: true, backend: 'indexeddb' });
          };
          tx.onerror = (ev) => {
            const err = ev && ev.target && ev.target.error;
            resolve({
              ok: false,
              durable: false,
              isPersistent: false,
              errorType: err && err.name === 'QuotaExceededError' ? 'QuotaExceededError' : 'StorageWriteError',
              error: err ? err.message : 'Falha ao gravar estado no IndexedDB.'
            });
          };
        } catch (e) {
          resolve({ ok: false, durable: false, isPersistent: false, errorType: e.name || 'Error', error: e.message });
        }
      });
    }

    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(FALLBACK_LS_KEY, serializedState);
        memoryState = JSON.parse(serializedState);
        return { ok: true, durable: true, isPersistent: true, backend: 'localstorage_fallback' };
      } catch (e) {
        try {
          localStorage.setItem(FALLBACK_LS_KEY, serializeStateForLocalStorageMirror(state));
          memoryState = JSON.parse(serializedState);
          return { ok: true, durable: true, isPersistent: true, backend: 'localstorage_fallback_light' };
        } catch (e2) {}
      }
    }`,
    'Espelho leve em localStorage sem capas base64 pesadas em localDb.js'
  );

  // Exportar helper para testes automatizados
  src = replaceOnce(
    src,
    `    saveState,`,
    `    saveState,
    serializeStateForLocalStorageMirror,`,
    'Exporta serializeStateForLocalStorageMirror em localDb.js'
  );

  write(rel, src);
}

// ----------------------------------------------------------------------------
// 3. src/audio/audioPlayerController.js — Próxima faixa no Modo Intercalado
// ----------------------------------------------------------------------------
console.log('\n[3/6] src/audio/audioPlayerController.js (naturalEnded no Modo Intercalado)');
{
  const rel = 'src/audio/audioPlayerController.js';
  let src = read(rel);

  src = replaceOnce(
    src,
    `          let nextTrackId = null;
          if (state.playbackState.autoPlayNext) {
            const subjectAudios = state.audios.filter(a => a.subjectId === audio.subjectId).sort((a, b) => a.order - b.order);
            const idx = subjectAudios.findIndex(a => a.id === audio.id);
            if (idx !== -1 && idx + 1 < subjectAudios.length) {
              nextTrackId = subjectAudios[idx + 1].id;
              state.playbackState.activeAudioId = nextTrackId;
              state.playbackState.currentTime = 0;
              state.playbackState.isPlaying = true;
            } else {
              state.playbackState.isPlaying = false;
            }
          }`,
    `          let nextTrackId = null;
          if (state.playbackState.autoPlayNext) {
            const interQueue = Array.isArray(state.playbackState.interleavedQueueIds)
              ? state.playbackState.interleavedQueueIds
              : [];
            const interIdx = interQueue.length > 0 ? interQueue.indexOf(audio.id) : -1;
            if (interIdx !== -1) {
              let foundNext = null;
              for (let k = interIdx + 1; k < interQueue.length; k++) {
                const candidate = state.audios.find(a => a.id === interQueue[k]);
                if (candidate) {
                  foundNext = candidate;
                  break;
                }
              }
              if (foundNext) {
                nextTrackId = foundNext.id;
                state.playbackState.activeAudioId = nextTrackId;
                if (foundNext.subjectId) {
                  state.playbackState.activeSubjectId = foundNext.subjectId;
                }
                state.playbackState.currentTime = 0;
                state.playbackState.isPlaying = true;
              } else {
                state.playbackState.isPlaying = false;
              }
            } else {
              const subjectAudios = state.audios.filter(a => a.subjectId === audio.subjectId).sort((a, b) => a.order - b.order);
              const idx = subjectAudios.findIndex(a => a.id === audio.id);
              if (idx !== -1 && idx + 1 < subjectAudios.length) {
                nextTrackId = subjectAudios[idx + 1].id;
                state.playbackState.activeAudioId = nextTrackId;
                state.playbackState.currentTime = 0;
                state.playbackState.isPlaying = true;
              } else {
                state.playbackState.isPlaying = false;
              }
            }
          }`,
    'Respeita interleavedQueueIds em naturalEnded no audioPlayerController.js'
  );

  write(rel, src);
}

// ----------------------------------------------------------------------------
// 4. src/ui/app.js — Bloqueio de reordenação com filtro + ordenação natural
// ----------------------------------------------------------------------------
console.log('\n[4/6] src/ui/app.js (reordenação segura com filtro + ordenação natural na importação)');
{
  const rel = 'src/ui/app.js';
  let src = read(rel);

  src = replaceOnce(
    src,
    `            <div class="track-actions">
              <button type="button" data-cover-audio="\${escapeHtml(audio.id)}" title="Imagem de Capa do Áudio" class="btn-mini-action">🖼</button>
              <button type="button" data-move-up="\${escapeHtml(audio.id)}" title="Subir" class="btn-mini-action" \${idx === 0 ? 'disabled' : ''}>↑</button>
              <button type="button" data-move-down="\${escapeHtml(audio.id)}" title="Descer" class="btn-mini-action" \${idx === prog.audios.length - 1 ? 'disabled' : ''}>↓</button>
              <button type="button" data-rename-audio="\${escapeHtml(audio.id)}" title="Renomear" class="btn-mini-action">✎</button>
              <button type="button" data-delete-audio="\${escapeHtml(audio.id)}" title="Excluir" class="btn-mini-action" style="color:var(--danger);">✕</button>
            </div>`,
    `            <div class="track-actions">
              <button type="button" data-cover-audio="\${escapeHtml(audio.id)}" title="Imagem de Capa do Áudio" class="btn-mini-action">🖼</button>
              <button type="button" data-move-up="\${escapeHtml(audio.id)}" title="\${libraryDifficultyFilter !== 'all' ? 'Desative o filtro de prioridade para reordenar' : 'Subir'}" class="btn-mini-action" \${(libraryDifficultyFilter !== 'all' || idx === 0) ? 'disabled' : ''}>↑</button>
              <button type="button" data-move-down="\${escapeHtml(audio.id)}" title="\${libraryDifficultyFilter !== 'all' ? 'Desative o filtro de prioridade para reordenar' : 'Descer'}" class="btn-mini-action" \${(libraryDifficultyFilter !== 'all' || idx === filteredAudios.length - 1) ? 'disabled' : ''}>↓</button>
              <button type="button" data-rename-audio="\${escapeHtml(audio.id)}" title="Renomear" class="btn-mini-action">✎</button>
              <button type="button" data-delete-audio="\${escapeHtml(audio.id)}" title="Excluir" class="btn-mini-action" style="color:var(--danger);">✕</button>
            </div>`,
    'Desabilita botões ↑/↓ quando filtro de prioridade está ativo em app.js'
  );

  src = replaceOnce(
    src,
    `            pendingImportFiles = imported.map(it => ({
              alreadyCopiedNative: true,
              id: it.id,
              customName: it.customName || it.originalFileName,
              originalFileName: it.originalFileName,
              nativeRelativePath: it.nativeRelativePath,
              mimeType: it.mimeType || 'audio/mpeg',
              detectedFormat: it.detectedFormat || 'MP3',
              fileSize: Number(it.fileSize) || 0,
              duration: Number(it.duration) || 0,
              contentHash: it.contentHash || ''
            }));`,
    `            pendingImportFiles = imported.map(it => ({
              alreadyCopiedNative: true,
              id: it.id,
              customName: it.customName || it.originalFileName,
              originalFileName: it.originalFileName,
              nativeRelativePath: it.nativeRelativePath,
              mimeType: it.mimeType || 'audio/mpeg',
              detectedFormat: it.detectedFormat || 'MP3',
              fileSize: Number(it.fileSize) || 0,
              duration: Number(it.duration) || 0,
              contentHash: it.contentHash || ''
            })).sort((a, b) => String(a.customName || a.originalFileName || '').localeCompare(String(b.customName || b.originalFileName || ''), 'pt-BR', { numeric: true, sensitivity: 'base' }));`,
    'Ordenação numérica natural na importação nativa SAF em app.js'
  );

  src = replaceOnce(
    src,
    `        if (pendingImportFiles.length === 0) {
          document.getElementById('importSelectedCountText').textContent = rejectedCount > 0
            ? \`\${rejectedCount} arquivo(s) rejeitado(s) na verificação\`
            : 'Nenhum arquivo válido selecionado';
          previewEl.classList.add('hidden');
          return;
        }
        renderPendingImportPreviewList();`,
    `        if (pendingImportFiles.length === 0) {
          document.getElementById('importSelectedCountText').textContent = rejectedCount > 0
            ? \`\${rejectedCount} arquivo(s) rejeitado(s) na verificação\`
            : 'Nenhum arquivo válido selecionado';
          previewEl.classList.add('hidden');
          return;
        }
        pendingImportFiles.sort((a, b) => String(a.customName || a.originalFileName || '').localeCompare(String(b.customName || b.originalFileName || ''), 'pt-BR', { numeric: true, sensitivity: 'base' }));
        renderPendingImportPreviewList();`,
    'Ordenação numérica natural no fallback Web de importação em app.js'
  );

  write(rel, src);
}

// ----------------------------------------------------------------------------
// 5. index.html — CSS safe-area, flex-shrink, borda neutra e versão 1.0.10
// ----------------------------------------------------------------------------
console.log('\n[5/6] index.html (polimento CSS seguro + v1.0.10)');
{
  const rel = 'index.html';
  let src = read(rel);

  src = replaceOnce(
    src,
    `      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .modal-box {`,
    `      align-items: center;
      justify-content: center;
      padding: calc(16px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom)) 16px;
    }
    .modal-box {`,
    'Safe-area-inset nos modais em index.html'
  );

  src = replaceOnce(
    src,
    `<div id="homeResumeCard" class="card hidden" style="border-color: rgba(29,185,84,0.35); background: var(--accent-soft);">`,
    `<div id="homeResumeCard" class="card hidden" style="border-color: var(--border-subtle); background: var(--accent-soft);">`,
    'Remove borda verde legada do card Continuar de onde parou em index.html'
  );

  src = replaceOnce(
    src,
    `<div style="display:flex; gap:4px; shrink:0;">`,
    `<div style="display:flex; gap:4px; flex-shrink:0;">`,
    'Corrige CSS inválido shrink:0 -> flex-shrink:0 em index.html'
  );

  src = replaceOnce(
    src,
    `<strong style="color:var(--text-primary);">Principais Recursos Integrados (v1.0.9):</strong>`,
    `<strong style="color:var(--text-primary);">Principais Recursos Integrados (v1.0.10):</strong>`,
    'Atualiza título de versão (v1.0.10) em index.html'
  );

  src = replaceOnce(
    src,
    `<span style="font-size:11px; color:var(--text-muted);">Versão 1.0.9 • Arquitetura Offline-First Tática</span>`,
    `<span style="font-size:11px; color:var(--text-muted);">Versão 1.0.10 • Arquitetura Offline-First Tática</span>`,
    'Atualiza rodapé de versão (1.0.10) em index.html'
  );

  write(rel, src);
}

// ----------------------------------------------------------------------------
// 6. Versão (build.gradle, package.json, V109-05) + Suíte de Regressão v1.0.10
// ----------------------------------------------------------------------------
console.log('\n[6/6] Versão 1.0.10 (build.gradle + package.json) e suíte de regressão');
{
  const gradleRel = 'android/app/build.gradle';
  let gradle = read(gradleRel);
  gradle = replaceOnce(gradle, `        versionCode 9`, `        versionCode 10`, 'versionCode 10 em build.gradle');
  gradle = replaceOnce(gradle, `        versionName "1.0.9"`, `        versionName "1.0.10"`, 'versionName 1.0.10 em build.gradle');
  write(gradleRel, gradle);

  const pkgRel = 'package.json';
  let pkg = read(pkgRel);
  pkg = replaceOnce(pkg, `"version": "1.0.9"`, `"version": "1.0.10"`, 'version 1.0.10 em package.json');
  pkg = replaceOnce(
    pkg,
    `&& node tests/test_pacote_alta_v109.js"`,
    `&& node tests/test_pacote_alta_v109.js && node tests/test_pacote_media_v1010.js"`,
    'Adiciona test_pacote_media_v1010.js em package.json'
  );
  write(pkgRel, pkg);

  // Mantém V109-05 compatível com versionCode >= 9
  const t109Rel = 'tests/test_pacote_alta_v109.js';
  let t109 = read(t109Rel);
  t109 = replaceOnce(
    t109,
    `  assert.ok(gradleSrc.includes('versionCode 9') && gradleSrc.includes('versionName "1.0.9"'));
  assert.ok(htmlSrc.includes('Versão 1.0.9'));`,
    `  const vcMatch = gradleSrc.match(/versionCode\\s+(\\d+)/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 9);
  assert.ok(/Versão\\s+1\\.0\\.(9|\\d{2,})/.test(htmlSrc));`,
    'Torna V109-05 compatível com versionCode >= 9'
  );
  write(t109Rel, t109);

  const testContent = `'use strict';

/**
 * tests/test_pacote_media_v1010.js
 * ============================================================================
 * Suíte de Regressão — Pacote de Melhorias Médias v1.0.10
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const LocalDB = require(path.join(ROOT, 'src/storage/localDb.js'));
const AudioPlayerController = require(path.join(ROOT, 'src/audio/audioPlayerController.js'));

let passed = 0;
let failed = 0;

function runTest(id, name, fn) {
  try {
    fn();
    console.log(\`  [PASS] \${id}: \${name}\`);
    passed++;
  } catch (err) {
    console.error(\`  [FAIL] \${id}: \${name} -> \${err.message}\`);
    failed++;
  }
}

console.log('\\n=== Suíte de Regressão: Pacote de Melhorias Médias (v1.0.10) ===\\n');

// V1010-01: Offload seguro de recordNativeInterval em StudyAudioMediaService.java
runTest('V1010-01', 'StudyAudioMediaService offloads non-forced recordNativeInterval with generation guard', () => {
  const javaSrc = fs.readFileSync(
    path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'),
    'utf8'
  );
  assert(javaSrc.includes('NATIVE_INTERVAL_IO_EXECUTOR'), 'NATIVE_INTERVAL_IO_EXECUTOR ausente');
  assert(javaSrc.includes('NATIVE_INTERVAL_GENERATION'), 'NATIVE_INTERVAL_GENERATION ausente');
  assert(javaSrc.includes('recordNativeIntervalSync'), 'recordNativeIntervalSync ausente');
  assert(javaSrc.includes('if (forceCommit)'), 'Caminho síncrono para forceCommit ausente');
  const genIncrements = (javaSrc.match(/NATIVE_INTERVAL_GENERATION\\.incrementAndGet\\(\\)/g) || []).length;
  assert(genIncrements >= 3, \`Esperado >= 3 incrementos de geração nos métodos clear*, encontrado \${genIncrements}\`);
});

// V1010-02: Espelho localStorage remove capas base64 sem mutar estado original
runTest('V1010-02', 'serializeStateForLocalStorageMirror strips data:image covers without mutating state', () => {
  assert.strictEqual(typeof LocalDB.serializeStateForLocalStorageMirror, 'function');
  const originalState = {
    subjects: [{ id: 's1', name: 'Física', coverImage: 'data:image/jpeg;base64,AAAA12345' }],
    audios: [{ id: 'a1', subjectId: 's1', customName: 'Aula 1', coverImage: 'data:image/png;base64,BBBB67890', currentTime: 42 }],
    settings: { spacedRepetitionEnabled: true }
  };
  const mirrorJson = LocalDB.serializeStateForLocalStorageMirror(originalState);
  const parsed = JSON.parse(mirrorJson);

  assert.strictEqual(parsed.subjects[0].coverImage, null, 'Capa base64 da matéria deve ser null no espelho');
  assert.strictEqual(parsed.audios[0].coverImage, null, 'Capa base64 do áudio deve ser null no espelho');
  assert.strictEqual(parsed.audios[0].currentTime, 42, 'Progresso do áudio deve ser preservado no espelho');
  assert.strictEqual(originalState.subjects[0].coverImage, 'data:image/jpeg;base64,AAAA12345', 'Estado original não pode ser mutado');
  assert.strictEqual(originalState.audios[0].coverImage, 'data:image/png;base64,BBBB67890', 'Estado original do áudio não pode ser mutado');
});

// V1010-03: naturalEnded respeita fila do Modo Intercalado e pula faixas removidas
runTest('V1010-03', 'naturalEnded advances along interleavedQueueIds across subjects and skips deleted IDs', () => {
  const state = {
    subjects: [
      { id: 'sub1', name: 'Português', currentCycle: 1 },
      { id: 'sub2', name: 'Direito', currentCycle: 1 }
    ],
    audios: [
      { id: 'a1', subjectId: 'sub1', order: 0, duration: 100, currentTime: 99, status: 'in_progress', listenedIntervals: [[0, 99]] },
      { id: 'a2', subjectId: 'sub1', order: 1, duration: 100, currentTime: 0, status: 'pending', listenedIntervals: [] },
      { id: 'b1', subjectId: 'sub2', order: 0, duration: 100, currentTime: 0, status: 'pending', listenedIntervals: [] }
    ],
    playbackState: {
      activeSubjectId: 'sub1',
      activeAudioId: 'a1',
      autoPlayNext: true,
      isPlaying: true,
      currentTime: 99,
      lastProcessedNativeSeqId: 0,
      interleavedQueueIds: ['a1', 'deleted_id', 'b1', 'a2']
    }
  };

  const controller = AudioPlayerController.createPlaybackSessionController({ state });
  const res = controller.syncQueuedNativeEvents([
    { seqId: 1, type: 'naturalEnded', audioId: 'a1', positionSec: 100, durationSec: 100, timestampMs: Date.now() }
  ]);

  assert.strictEqual(res.processedCount, 1);
  assert.strictEqual(state.audios[0].status, 'completed');
  assert.strictEqual(state.playbackState.activeAudioId, 'b1', 'Deve avançar para b1 da fila intercalada (pulando deleted_id), não para a2');
  assert.strictEqual(state.playbackState.activeSubjectId, 'sub2', 'Deve atualizar activeSubjectId para a matéria de b1');
  assert.strictEqual(state.playbackState.isPlaying, true);
});

// V1010-04: naturalEnded em modo normal continua seguindo a ordem da matéria
runTest('V1010-04', 'naturalEnded preserves normal subject-order autoPlayNext when interleavedQueueIds is empty', () => {
  const state = {
    subjects: [{ id: 'sub1', name: 'Português', currentCycle: 1 }],
    audios: [
      { id: 'a1', subjectId: 'sub1', order: 0, duration: 100, currentTime: 99, status: 'in_progress', listenedIntervals: [[0, 99]] },
      { id: 'a2', subjectId: 'sub1', order: 1, duration: 100, currentTime: 0, status: 'pending', listenedIntervals: [] }
    ],
    playbackState: {
      activeSubjectId: 'sub1',
      activeAudioId: 'a1',
      autoPlayNext: true,
      isPlaying: true,
      currentTime: 99,
      lastProcessedNativeSeqId: 0,
      interleavedQueueIds: []
    }
  };

  const controller = AudioPlayerController.createPlaybackSessionController({ state });
  controller.syncQueuedNativeEvents([
    { seqId: 1, type: 'naturalEnded', audioId: 'a1', positionSec: 100, durationSec: 100, timestampMs: Date.now() }
  ]);

  assert.strictEqual(state.playbackState.activeAudioId, 'a2');
  assert.strictEqual(state.playbackState.isPlaying, true);
});

// V1010-05: Ordenação numérica natural e bloqueio de reordenação com filtro em app.js
runTest('V1010-05', 'app.js disables reorder under difficulty filter and applies natural numeric sort on import', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  assert(appSrc.includes('Desative o filtro de prioridade para reordenar'), 'Tooltip de bloqueio de reordenação ausente');
  assert(appSrc.includes("libraryDifficultyFilter !== 'all' || idx === filteredAudios.length - 1"), 'Condição de desabilitar botão ↓ corrigida ausente');
  const naturalSorts = (appSrc.match(/numeric:\\s*true,\\s*sensitivity:\\s*'base'/g) || []).length;
  assert(naturalSorts >= 2, \`Esperado >= 2 ordenações numéricas naturais (nativa + web), encontrado \${naturalSorts}\`);

  const sample = ['Aula 10', 'Aula 2', 'Aula 1', 'Aula 11', 'Aula 3'];
  sample.sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' }));
  assert.deepStrictEqual(sample, ['Aula 1', 'Aula 2', 'Aula 3', 'Aula 10', 'Aula 11']);
});

// V1010-06: Polimento CSS em index.html e bump de versão 1.0.10 / versionCode 10
runTest('V1010-06', 'index.html CSS fixes (flex-shrink, safe-area, neutral border) and versionCode >= 10', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert(!/[^-]shrink:\\s*0/.test(html), 'CSS inválido shrink:0 ainda presente em index.html');
  assert(html.includes('flex-shrink:0;'), 'flex-shrink:0 ausente em index.html');
  assert(html.includes('env(safe-area-inset-top)') && html.includes('env(safe-area-inset-bottom)'), 'safe-area-inset ausente nos modais');
  assert(!html.includes('rgba(29,185,84,0.35)'), 'Borda verde legada ainda presente em homeResumeCard');
  assert(/Versão\\s+1\\.0\\.(\\d{2,})/.test(html), 'Versão >= 1.0.10 ausente em index.html');

  const gradle = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle'), 'utf8');
  const vcMatch = gradle.match(/versionCode\\s+(\\d+)/);
  assert(vcMatch && Number(vcMatch[1]) >= 10, \`versionCode deve ser >= 10, encontrado: \${vcMatch ? vcMatch[1] : 'nenhum'}\`);
});

console.log(\`\\nResultado v1.0.10: \${passed} passou, \${failed} falhou.\`);
if (failed > 0) process.exit(1);
`;
  write('tests/test_pacote_media_v1010.js', testContent);
  console.log('  [CRIADO] tests/test_pacote_media_v1010.js');
}

console.log('\n✅ Pacote de Melhorias Médias (v1.0.10) aplicado com sucesso!');
console.log('Próximo passo: execute "npm test && npm run cap:sync" para validar todas as 37 suítes.\n');