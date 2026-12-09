const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const svcSrc = fs.readFileSync(path.join(__dirname, '../android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
const plgSrc = fs.readFileSync(path.join(__dirname, '../android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');

console.log('=== Suíte de Regressão: Caso 99.93% (Início/Retomada e naturalEnded com intervalos nativos) ===');

assert.ok(svcSrc.includes('boolean sameTrack = (audioId != null && audioId.equals(currentActiveAudioId));'), 'onIsPlayingChanged(true) deve preservar continuidade na mesma faixa');
assert.ok(svcSrc.includes('if (pendingRestoreAudioId == null && posSec > 0.0 && posSec <= 2.5)'), 'Nova faixa iniciando com latência <= 2.5s deve ancorar em 0.0');
assert.ok(svcSrc.includes('getNativeIntervalsForAudioJson('), 'StudyAudioMediaService deve expor getNativeIntervalsForAudioJson');
assert.ok(plgSrc.includes('data.put("nativeIntervalsJson", StudyAudioMediaService.getNativeIntervalsForAudioJson('), 'StudyAudioPlugin deve anexar nativeIntervalsJson em onTrackNaturalEnded');
console.log('[PASS] P99-01 — Camada nativa ancora início em 0.0, preserva retomada e anexa intervalos nativos no naturalEnded');

{
  // Simula o cenário exato do print: JS perdeu 1s no início ou meio (99.93%), mas ExoPlayer gravou [0, 1428.0]
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Biologia', currentCycleNumber: 1 });
  state.audios.push({
    id: 'bio1',
    subjectId: 'sub1',
    order: 0,
    customName: 'Aula 01 Biologia',
    duration: 1428.0,
    currentTime: 1427.5,
    status: 'in_progress',
    listenedIntervals: [[1.0, 1427.5]] // 99.93% no JS
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  const out = ctrl.processTelemetryEvent({
    seqId: 50,
    type: 'naturalEnded',
    audioId: 'bio1',
    finalPositionSec: 1428.0,
    durationSec: 1428.0,
    nativeIntervalsJson: JSON.stringify([[0, 1428.0]])
  });
  assert.strictEqual(out.isCompleted, true, 'Aula deve concluir em 100% usando nativeIntervalsJson no naturalEnded');
  assert.strictEqual(state.audios[0].status, 'completed');
  console.log('[PASS] P99-02 — naturalEnded mescla nativeIntervalsJson em tempo real e conclui em 100% (elimina 99.93%)');
}

{
  // Garante que lacuna REAL de seek (ex.: pulou 15s no meio) continua bloqueando conclusão mesmo com nativeIntervalsJson
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub1', name: 'Biologia', currentCycleNumber: 1 });
  state.audios.push({
    id: 'bio2',
    subjectId: 'sub1',
    order: 1,
    customName: 'Aula 02 Biologia',
    duration: 1428.0,
    currentTime: 1428.0,
    status: 'in_progress',
    listenedIntervals: [[0, 600.0], [615.0, 1428.0]]
  });
  const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
  const out = ctrl.processTelemetryEvent({
    seqId: 51,
    type: 'naturalEnded',
    audioId: 'bio2',
    finalPositionSec: 1428.0,
    durationSec: 1428.0,
    nativeIntervalsJson: JSON.stringify([[0, 600.0], [615.0, 1428.0]])
  });
  assert.strictEqual(out.isCompleted, false, 'Salto real de 15s deve continuar bloqueando conclusão');
  console.log('[PASS] P99-03 — Salto real de seek continua bloqueado mesmo com nativeIntervalsJson');
}

console.log('\nResumo: 3 aprovado(s), 0 falha(s).');
