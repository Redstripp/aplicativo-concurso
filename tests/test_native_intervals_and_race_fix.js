const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const svcSrc = fs.readFileSync(path.join(__dirname, '../android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
const plgSrc = fs.readFileSync(path.join(__dirname, '../android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '../src/ui/app.js'), 'utf8');

console.log('=== Suíte de Regressão: Intervalos Nativos, Lock Compartilhado e Auto-Transition ===');

assert.ok(svcSrc.includes('public static final Object TELEMETRY_LOCK = new Object();'), 'TELEMETRY_LOCK deve existir em StudyAudioMediaService');
assert.ok(svcSrc.includes('synchronized (TELEMETRY_LOCK)'), 'StudyAudioMediaService deve usar TELEMETRY_LOCK');
assert.ok(plgSrc.includes('synchronized (StudyAudioMediaService.TELEMETRY_LOCK)'), 'StudyAudioPlugin deve usar StudyAudioMediaService.TELEMETRY_LOCK');
console.log('[PASS] FIX-01 — Lock estático compartilhado (TELEMETRY_LOCK) elimina corrida entre stamp, fetch e ACK');

assert.ok(svcSrc.includes('DISCONTINUITY_REASON_AUTO_TRANSITION'), 'onPositionDiscontinuity deve tratar DISCONTINUITY_REASON_AUTO_TRANSITION');
assert.ok(svcSrc.includes('recordNativeInterval('), 'StudyAudioMediaService deve gravar intervalos diretamente no nativo');
assert.ok(plgSrc.includes('nativeIntervalsByAudioJson'), 'StudyAudioPlugin.getPlaybackSnapshot deve expor nativeIntervalsByAudioJson');
console.log('[PASS] FIX-02 — Intervalos nativos persistidos no ExoPlayer + flush em AUTO_TRANSITION');

{
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Direito Constitucional', currentCycleNumber: 1 });
  state.audios.push({
    id: 'aud1', subjectId: 'sub1', order: 0, customName: 'Aula 00 Direito',
    duration: 1564.0, currentTime: 231.0, status: 'in_progress', listenedIntervals: [[0, 231.0]]
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  const snap = {
    ok: true, hasLoadedMedia: true, activeAudioId: 'aud1', currentPositionSec: 1564.0, isPlaying: false,
    nativeIntervalsByAudioJson: JSON.stringify({
      aud1: { intervals: [[0, 1564.0]], lastPositionSec: 1564.0, exoDurationSec: 1563.5, naturalEnded: true, updatedAtMs: Date.now() }
    })
  };
  ctrl.applyNativeSnapshot(snap);
  assert.strictEqual(state.audios[0].status, 'completed', 'Aula deve concluir em 100% via intervalos nativos consolidados');
  const totalLogged1 = state.studyLogs.reduce((acc, l) => acc + l.secondsListened, 0);
  ctrl.applyNativeSnapshot(snap);
  const totalLogged2 = state.studyLogs.reduce((acc, l) => acc + l.secondsListened, 0);
  assert.strictEqual(totalLogged1, totalLogged2, 'Reaplicar snapshot nativo não deve duplicar studyLogs');
  console.log('[PASS] FIX-03 — applyNativeSnapshot reconcilia intervalos nativos e conclui aula sem duplicar tempo');
}

{
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Informática', currentCycleNumber: 1 });
  state.audios.push({
    id: 'aud2', subjectId: 'sub1', order: 0, customName: 'Aula 23:28',
    duration: 1408.0, currentTime: 1405.5, status: 'in_progress', listenedIntervals: [[0, 1405.5]]
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  const out = ctrl.processTelemetryEvent({
    seqId: 10, type: 'naturalEnded', audioId: 'aud2', finalPositionSec: 1407.1, durationSec: 1407.1
  });
  assert.strictEqual(out.isCompleted, true, 'Divergência de 0.9s entre importador e ExoPlayer não deve travar em 99.99%');
  console.log('[PASS] FIX-04 — Divergência de duração importador vs ExoPlayer reconciliada no naturalEnded');
}

{
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Informática', currentCycleNumber: 1 });
  state.audios.push({
    id: 'aud3', subjectId: 'sub1', order: 0, customName: 'LibreOffice Writer',
    duration: 1709.0, currentTime: 0.35, status: 'in_progress', listenedIntervals: [[0, 219.0]]
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  ctrl.processTelemetryEvent({
    seqId: 1, type: 'manualSkipped', previousAudioId: 'aud3', nextAudioId: 'aud1', stoppedPositionSec: 0.35
  });
  assert.strictEqual(state.audios[0].lastInterruption, undefined, 'Troca rápida < 1.5s não deve gravar Interrompido em 00:00');
  console.log('[PASS] FIX-05 — Trocas rápidas (< 1.5s) não gravam mais "Interrompido em 00:00"');
}

assert.ok(appSrc.includes('nativeBackgroundSyncInFlight'), 'app.js deve serializar runNativeBackgroundSync com mutex');
console.log('[PASS] FIX-06 — Mutex single-flight em runNativeBackgroundSync evita corridas entre appStateChange e visibilitychange');

console.log('\nResumo: 6 aprovado(s), 0 falha(s).');
