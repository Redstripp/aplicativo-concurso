/**
 * tests/test_coalesce_ack_screen_off.js
 * ============================================================================
 * TESTES DE REGRESSÃO — PERDA DE SEGUNDOS NO ACK APÓS COALESCING EM TELA APAGADA
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

console.log('=== Suíte de Regressão: Coalescing + ACK sem Perda em Tela Apagada ===');

runTest('CA-01', 'StudyAudioPlugin propaga bloco acumulado completo (startSec, endSec, coalescedTicks, wallClockDeltaSec) no evento emitido', () => {
  const plg = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');
  assert.ok(plg.includes('data.put("startSec", last.optDouble("startSec", incStart));'), 'Deve propagar startSec acumulado para data');
  assert.ok(plg.includes('data.put("coalescedTicks", accTicks);'), 'Deve propagar coalescedTicks acumulado para data');
  assert.ok(plg.includes('data.put("wallClockDeltaSec", accWall);'), 'Deve propagar wallClockDeltaSec acumulado para data');
});

runTest('CA-02', 'Aula de 26:04 (1564s) com 113.5s acumulados em tela apagada + despertar da tela conclui em 100% sem lacunas', () => {
  const state = {
    subjects: [{ id: 's1', name: 'Direito', currentCycleNumber: 1 }],
    audios: [{ id: 'a1', subjectId: 's1', customName: 'Aula 00 Direito', duration: 1564, order: 0, status: 'pending', currentTime: 0, listenedIntervals: [] }],
    playbackState: { activeAudioId: 'a1', activeSubjectId: 's1', currentTime: 0, isPlaying: true, playbackRate: 1.0, autoPlayNext: true, repeatMode: 'none' },
    studyLogs: []
  };
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });

  // 0 -> 300s com tela acesa
  ctrl.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'a1', startSec: 0, endSec: 300, playbackRate: 1.0, coalescedTicks: 600, wallClockDeltaSec: 300 });
  // Tela apaga por 113.5s -> ao acender, StudyAudioPlugin envia o bloco completo 300 -> 413.5 no seqId 801
  ctrl.processTelemetryEvent({ seqId: 801, type: 'tick', audioId: 'a1', startSec: 300, endSec: 413.5, playbackRate: 1.0, coalescedTicks: 227, wallClockDeltaSec: 113.5 });
  // Restante 413.5 -> 1564s
  ctrl.processTelemetryEvent({ seqId: 802, type: 'tick', audioId: 'a1', startSec: 413.5, endSec: 1564, playbackRate: 1.0, coalescedTicks: 2301, wallClockDeltaSec: 1150.5 });

  assert.strictEqual(state.audios[0].listenedIntervals.length, 1, 'Não deve haver lacuna após despertar da tela');
  const endRes = ctrl.processTelemetryEvent({ seqId: 803, type: 'naturalEnded', audioId: 'a1', finalPositionSec: 1564, durationSec: 1564 });
  assert.strictEqual(endRes.isCompleted, true, 'Aula de 26:04 deve concluir integralmente');
  assert.strictEqual(state.audios[0].status, 'completed');
});

runTest('CA-03', 'Bloco acumulado com sobreposição parcial NÃO duplica tempo de estudo em studyLogs', () => {
  const state = {
    subjects: [{ id: 's1', name: 'Direito', currentCycleNumber: 1 }],
    audios: [{ id: 'a1', subjectId: 's1', customName: 'Aula 00', duration: 600, order: 0, status: 'in_progress', currentTime: 350, listenedIntervals: [[0, 350]] }],
    playbackState: { activeAudioId: 'a1', activeSubjectId: 's1', currentTime: 350, isPlaying: true, playbackRate: 1.0, autoPlayNext: true, repeatMode: 'none' },
    studyLogs: []
  };
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  // Recebe bloco acumulado 300 -> 413.5 sobrepondo 300..350 já gravado: deve somar SOMENTE 63.5s novos
  ctrl.processTelemetryEvent({ seqId: 10, type: 'tick', audioId: 'a1', startSec: 300, endSec: 413.5, playbackRate: 1.0, coalescedTicks: 227, wallClockDeltaSec: 113.5 });
  const totalLogged = state.studyLogs.reduce((acc, l) => acc + l.secondsListened, 0);
  assert.strictEqual(totalLogged, 63.5, 'Deve contabilizar exatamente 63.5s únicos, sem duplicação');
});

runTest('CA-04', 'StudyAudioMediaService e audioPlayerController acumulam wallClockDeltaSec na compactação', () => {
  const svc = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
  const ctl = fs.readFileSync(path.join(ROOT, 'src/audio/audioPlayerController.js'), 'utf8');
  assert.ok(svc.includes('last.put("wallClockDeltaSec", last.optDouble("wallClockDeltaSec", 1.05) + incWall);'));
  assert.ok(ctl.includes(`.wallClockDeltaSec = (Number(`));
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
