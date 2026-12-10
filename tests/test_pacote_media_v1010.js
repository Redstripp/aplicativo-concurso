'use strict';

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
    console.log(`  [PASS] ${id}: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${id}: ${name} -> ${err.message}`);
    failed++;
  }
}

console.log('\n=== Suíte de Regressão: Pacote de Melhorias Médias (v1.0.10) ===\n');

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
  const genIncrements = (javaSrc.match(/NATIVE_INTERVAL_GENERATION\.incrementAndGet\(\)/g) || []).length;
  assert(genIncrements >= 3, `Esperado >= 3 incrementos de geração nos métodos clear*, encontrado ${genIncrements}`);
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
  const naturalSorts = (appSrc.match(/numeric:\s*true,\s*sensitivity:\s*'base'/g) || []).length;
  assert(naturalSorts >= 2, `Esperado >= 2 ordenações numéricas naturais (nativa + web), encontrado ${naturalSorts}`);

  const sample = ['Aula 10', 'Aula 2', 'Aula 1', 'Aula 11', 'Aula 3'];
  sample.sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' }));
  assert.deepStrictEqual(sample, ['Aula 1', 'Aula 2', 'Aula 3', 'Aula 10', 'Aula 11']);
});

// V1010-06: Polimento CSS em index.html e bump de versão 1.0.10 / versionCode 10
runTest('V1010-06', 'index.html CSS fixes (flex-shrink, safe-area, neutral border) and versionCode >= 10', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert(!/[^-]shrink:\s*0/.test(html), 'CSS inválido shrink:0 ainda presente em index.html');
  assert(html.includes('flex-shrink:0;'), 'flex-shrink:0 ausente em index.html');
  assert(html.includes('env(safe-area-inset-top)') && html.includes('env(safe-area-inset-bottom)'), 'safe-area-inset ausente nos modais');
  assert(!html.includes('rgba(29,185,84,0.35)'), 'Borda verde legada ainda presente em homeResumeCard');
  assert(/Versão\s+1\.0\.(\d{2,})/.test(html), 'Versão >= 1.0.10 ausente em index.html');

  const gradle = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle'), 'utf8');
  const vcMatch = gradle.match(/versionCode\s+(\d+)/);
  assert(vcMatch && Number(vcMatch[1]) >= 10, `versionCode deve ser >= 10, encontrado: ${vcMatch ? vcMatch[1] : 'nenhum'}`);
});

console.log(`\nResultado v1.0.10: ${passed} passou, ${failed} falhou.`);
if (failed > 0) process.exit(1);
