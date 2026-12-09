const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const svcSrc = fs.readFileSync(path.join(__dirname, '../android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
const plgSrc = fs.readFileSync(path.join(__dirname, '../android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');

console.log('=== Suíte de Regressão: Uso Dirigindo/Academia, Tela Apagada e Caso 99.93% ===');

assert.ok(svcSrc.includes('boolean sameTrack = (audioId != null && audioId.equals(currentActiveAudioId));'), 'onIsPlayingChanged(true) deve preservar continuidade na mesma faixa');
assert.ok(svcSrc.includes('effectiveWallSec = Math.min(3600.0, neededWallSec);'), 'progressTickRunnable não deve limitar ajuste contínuo a 2.5s');
assert.ok(svcSrc.includes('flushWall = Math.min(3600.0, neededWall);'), 'onIsPlayingChanged(false) não deve limitar flush contínuo a 2.5s');
assert.ok(svcSrc.includes('if (pendingRestoreAudioId != null && !pendingRestoreAudioId.equals(nextAudioId))'), 'onMediaItemTransition deve limpar pendingRestoreAudioId obsoleto');
assert.ok(plgSrc.includes('data.put("nativeIntervalsJson", StudyAudioMediaService.getNativeIntervalsForAudioJson('), 'StudyAudioPlugin deve anexar nativeIntervalsJson em onTrackNaturalEnded');
console.log('[PASS] DRV-01 — Camada nativa protege início, retomada (Waze/Bluetooth), Doze pós-buffering e transição de faixas');

{
  // Simula 2 aulas passando em sequência com tela apagada enquanto dirige (JS perdeu trechos, ExoPlayer gravou 100%)
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Biologia', currentCycleNumber: 1 });
  state.audios.push(
    { id: 'bio1', subjectId: 'sub1', order: 0, customName: 'Aula 01 Biologia', duration: 1428.0, currentTime: 1427.5, status: 'in_progress', listenedIntervals: [[1.0, 1427.5]] },
    { id: 'bio2', subjectId: 'sub1', order: 1, customName: 'Aula 02 Biologia', duration: 1600.0, currentTime: 1500.0, status: 'in_progress', listenedIntervals: [[0, 900.0], [1020.0, 1500.0]] }
  );
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  const out1 = ctrl.processTelemetryEvent({
    seqId: 50, type: 'naturalEnded', audioId: 'bio1', finalPositionSec: 1428.0, durationSec: 1428.0,
    nativeIntervalsJson: JSON.stringify([[0, 1428.0]])
  });
  const out2 = ctrl.processTelemetryEvent({
    seqId: 51, type: 'naturalEnded', audioId: 'bio2', finalPositionSec: 1600.0, durationSec: 1600.0,
    nativeIntervalsJson: JSON.stringify([[0, 1600.0]])
  });
  assert.strictEqual(out1.isCompleted, true, 'Aula 1 (99.93% no JS) deve concluir em 100% via nativeIntervalsJson');
  assert.strictEqual(out2.isCompleted, true, 'Aula 2 (com perda de 120s no JS) deve concluir em 100% via nativeIntervalsJson');
  console.log('[PASS] DRV-02 — Múltiplas aulas em sequência com tela apagada concluem em 100% via nativeIntervalsJson');
}

{
  // Garante que salto manual real (+15s) continua bloqueando conclusão
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Biologia', currentCycleNumber: 1 });
  state.audios.push({
    id: 'bio3', subjectId: 'sub1', order: 2, customName: 'Aula 03 Biologia',
    duration: 1428.0, currentTime: 1428.0, status: 'in_progress',
    listenedIntervals: [[0, 600.0], [615.0, 1428.0]]
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  const out = ctrl.processTelemetryEvent({
    seqId: 52, type: 'naturalEnded', audioId: 'bio3', finalPositionSec: 1428.0, durationSec: 1428.0,
    nativeIntervalsJson: JSON.stringify([[0, 600.0], [615.0, 1428.0]])
  });
  assert.strictEqual(out.isCompleted, false, 'Salto real de 15s deve continuar bloqueando conclusão');
  console.log('[PASS] DRV-03 — Salto manual real continua bloqueado');
}

console.log('\nResumo: 3 aprovado(s), 0 falha(s).');
