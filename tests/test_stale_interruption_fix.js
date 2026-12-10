const assert = require('assert');
const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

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

runTest('STALE-01', 'Limpa aviso antigo "Interrompido em 00:12" após escuta contínua até 13:16', () => {
  const audio = {
    id: 'a1',
    subjectId: 's1',
    customName: 'As pegadinhas das Leis de Newton',
    duration: 1852,
    status: 'in_progress',
    currentTime: 796,
    listenedIntervals: [[0, 796]],
    lastInterruption: { stoppedAtSec: 12, continuousUntilSec: 21, reason: 'manual_skip_native' }
  };
  const res = StudyEngine.reconcileAudioInterruption(audio);
  assert.strictEqual(res, null);
  assert.strictEqual(audio.lastInterruption, undefined);
});

runTest('STALE-02', 'Preserva interrupção recém-gravada após retrocesso antes do pulo (00:12 / 00:21)', () => {
  const audio = {
    id: 'a2',
    subjectId: 's1',
    duration: 1852,
    status: 'in_progress',
    currentTime: 12,
    listenedIntervals: [[0, 21]],
    lastInterruption: { stoppedAtSec: 12, continuousUntilSec: 21, reason: 'manual_skip_native' }
  };
  const res = StudyEngine.reconcileAudioInterruption(audio);
  assert.ok(res);
  assert.strictEqual(audio.lastInterruption.stoppedAtSec, 12);
  assert.strictEqual(audio.lastInterruption.continuousUntilSec, 21);
});

runTest('STALE-03', 'Atualiza continuousUntilSec ao avançar antes de ultrapassar stoppedAtSec', () => {
  const audio = {
    id: 'a3',
    subjectId: 's1',
    duration: 1000,
    status: 'in_progress',
    currentTime: 120,
    listenedIntervals: [[0, 120], [200, 300]],
    lastInterruption: { stoppedAtSec: 300, continuousUntilSec: 30, reason: 'manual_skip_app' }
  };
  const res = StudyEngine.reconcileAudioInterruption(audio);
  assert.ok(res);
  assert.strictEqual(audio.lastInterruption.stoppedAtSec, 300);
  assert.strictEqual(audio.lastInterruption.continuousUntilSec, 120);
});

runTest('STALE-04', 'Não limpa interrupção se o usuário apenas arrastar a barra pulando uma lacuna', () => {
  const audio = {
    id: 'a4',
    subjectId: 's1',
    duration: 1000,
    status: 'in_progress',
    currentTime: 700,
    listenedIntervals: [[0, 30], [200, 300]],
    lastInterruption: { stoppedAtSec: 300, continuousUntilSec: 30, reason: 'manual_skip_app' }
  };
  const res = StudyEngine.reconcileAudioInterruption(audio);
  assert.ok(res, 'Deve manter lastInterruption pois o trecho contínuo ainda está em 30s');
});

runTest('STALE-05', 'tick nativo e getInterruptedOrGappedAudios limpam lastInterruption obsoleto automaticamente', () => {
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 's1', name: 'Física', currentCycle: 1, cycleHistory: [] });
  state.audios.push({
    id: 'a5',
    subjectId: 's1',
    customName: 'Aula 1',
    duration: 600,
    order: 0,
    status: 'in_progress',
    currentTime: 21,
    listenedIntervals: [[0, 21]],
    lastInterruption: { stoppedAtSec: 12, continuousUntilSec: 21, reason: 'manual_skip_native' }
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  ctrl.processTelemetryEvent({
    seqId: 1,
    type: 'tick',
    audioId: 'a5',
    startSec: 21,
    endSec: 23,
    playbackRate: 1.0,
    wallClockDeltaSec: 2.0
  });
  assert.strictEqual(state.audios[0].lastInterruption, undefined, 'Ultrapassou 21 + 1.5s: deve limpar');
  assert.strictEqual(StudyEngine.getInterruptedOrGappedAudios(state).length, 0);
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
