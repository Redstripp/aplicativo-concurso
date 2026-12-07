/**
 * tests/test_doze_wallclock_and_interleaved_persist.js
 * ============================================================================
 * TESTES DE REGRESSÃO — TELA APAGADA (DOZE/SAMSUNG) E PERSISTÊNCIA INTERCALADA
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function runTest(code, title, fn) {
  try {
    fn();
    passed++;
    console.log('[PASS] ' + code + ' — ' + title);
  } catch (err) {
    failed++;
    console.error('[FAIL] ' + code + ' — ' + title);
    console.error('       ', err && err.message ? err.message : err);
  }
}

function makeState(durationSec) {
  return {
    subjects: [{ id: 's1', name: 'Português', currentCycleNumber: 1 }],
    audios: [{ id: 'a1', subjectId: 's1', customName: 'Aula', duration: durationSec, order: 0, status: 'pending', currentTime: 0, listenedIntervals: [] }],
    playbackState: { activeAudioId: 'a1', activeSubjectId: 's1', currentTime: 0, isPlaying: true, playbackRate: 1.0, autoPlayNext: true, repeatMode: 'none' },
    studyLogs: []
  };
}

console.log('=== Suíte de Regressão: Tela Apagada (Doze) e Persistência do Modo Intercalado ===');

runTest('DZ-01', 'Aulas de 6s, 23:28 (com timer congelado 64s em tela apagada) e 2h em 1.5x (timer congelado 180s) concluem sem lacunas falsas', () => {
  // Caso A: Aula curta de 6s
  const stShort = makeState(6);
  const cShort = AudioPlayerController.createPlaybackSessionController({ state: stShort });
  for (let i = 0; i < 12; i++) {
    cShort.processTelemetryEvent({ seqId: i + 1, type: 'tick', audioId: 'a1', startSec: i * 0.5, endSec: (i + 1) * 0.5, playbackRate: 1.0, wallClockDeltaSec: 0.5 });
  }
  const endShort = cShort.processTelemetryEvent({ seqId: 13, type: 'naturalEnded', audioId: 'a1', finalPositionSec: 6, durationSec: 6 });
  assert.strictEqual(endShort.isCompleted, true, 'Aula de 6s deve concluir');

  // Caso B: Aula de 23:28 (1408s) com congelamento de timer de 64s em tela apagada (cenário real do print 95.42%)
  const stMed = makeState(1408);
  const cMed = AudioPlayerController.createPlaybackSessionController({ state: stMed });
  cMed.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'a1', startSec: 0, endSec: 55, playbackRate: 1.0, wallClockDeltaSec: 55.0 });
  cMed.processTelemetryEvent({ seqId: 2, type: 'tick', audioId: 'a1', startSec: 55, endSec: 119.5, playbackRate: 1.0, wallClockDeltaSec: 64.5 });
  cMed.processTelemetryEvent({ seqId: 3, type: 'tick', audioId: 'a1', startSec: 119.5, endSec: 1408, playbackRate: 1.0, wallClockDeltaSec: 1288.5 });
  assert.strictEqual(stMed.audios[0].listenedIntervals.length, 1, 'Não deve criar lacuna falsa durante Doze/tela apagada');
  const endMed = cMed.processTelemetryEvent({ seqId: 4, type: 'naturalEnded', audioId: 'a1', finalPositionSec: 1408, durationSec: 1408 });
  assert.strictEqual(endMed.isCompleted, true, 'Aula de 23:28 deve concluir integralmente');

  // Caso C: Aula de 2 horas (7200s) em 1.5x com timer congelado por 3 minutos (180s reais -> 270s de áudio)
  const stLong = makeState(7200);
  const cLong = AudioPlayerController.createPlaybackSessionController({ state: stLong });
  cLong.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'a1', startSec: 0, endSec: 270, playbackRate: 1.5, wallClockDeltaSec: 180.0 });
  cLong.processTelemetryEvent({ seqId: 2, type: 'tick', audioId: 'a1', startSec: 270, endSec: 3870, playbackRate: 1.5, wallClockDeltaSec: 2400.0 });
  cLong.processTelemetryEvent({ seqId: 3, type: `tick`, audioId: `a1`, startSec: 3870, endSec: 7200, playbackRate: 1.5, wallClockDeltaSec: 2220.0 });
  const endLong = cLong.processTelemetryEvent({ seqId: 4, type: `naturalEnded`, audioId: 'a1', finalPositionSec: 7200, durationSec: 7200 });
  assert.strictEqual(endLong.isCompleted, true, 'Aula de 2h em 1.5x deve concluir sem lacunas falsas');
});

runTest('DZ-02', 'Salto manual real (+15s ou +60s em 0.5s de relógio real) continua 100% bloqueado', () => {
  const st = makeState(1408);
  const c = AudioPlayerController.createPlaybackSessionController({ state: st });
  c.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'a1', startSec: 0, endSec: 55, playbackRate: 1.0, wallClockDeltaSec: 55.0 });
  // Pulo manual de 60s em apenas 0.5s reais: DEVE ser rejeitado!
  c.processTelemetryEvent({ seqId: 2, type: 'tick', audioId: 'a1', startSec: 55, endSec: 115, playbackRate: 1.0, wallClockDeltaSec: 0.5 });
  c.processTelemetryEvent({ seqId: 3, type: 'tick', audioId: 'a1', startSec: 115, endSec: 1408, playbackRate: 1.0, wallClockDeltaSec: 1293.0 });
  assert.strictEqual(st.audios[0].listenedIntervals.length, 2, 'Salto manual real deve manter lacuna');
  const endRes = c.processTelemetryEvent({ seqId: 4, type: 'naturalEnded', audioId: 'a1', finalPositionSec: 1408, durationSec: 1408 });
  assert.strictEqual(endRes.isCompleted, false, 'Salto manual real nunca pode gerar conclusão falsa');
});

runTest('DZ-03', 'Teto artificial de 3.5s removido de StudyAudioMediaService, StudyAudioPlugin e audioPlayerController', () => {
  const svc = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
  const plg = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');
  const ctl = fs.readFileSync(path.join(ROOT, 'src/audio/audioPlayerController.js'), 'utf8');
  assert.ok(!svc.includes('Math.min(3.5,'), 'StudyAudioMediaService não deve mais ter teto de 3.5s');
  assert.ok(!plg.includes('Math.min(3.5,'), 'StudyAudioPlugin não deve mais ter teto de 3.5s');
  assert.ok(!ctl.includes('Math.min(3.5,'), 'audioPlayerController não deve mais ter teto de 3.5s');
});

runTest('DZ-04', 'app.js persiste e restaura appState.playbackState.interleavedQueueIds ao fechar e reabrir', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  assert.ok(appSrc.includes('appState.playbackState.interleavedQueueIds = Array.isArray(queue)'), 'Deve persistir interleavedQueueIds ao ativar');
  assert.ok(appSrc.includes('interleavedQueueIds = appState.playbackState.interleavedQueueIds.slice();'), 'Deve restaurar interleavedQueueIds ao reabrir');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
