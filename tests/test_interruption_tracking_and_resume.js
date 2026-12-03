/**
 * tests/test_interruption_tracking_and_resume.js
 * ============================================================================
 * TESTES DE REGRESSÃO — REGISTRO DE INTERRUPÇÃO (lastInterruption) E RETOMADA
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const ROOT = path.resolve(__dirname, '..');
const SERVICE_PATH = path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java');
const MANIFEST_PATH = path.join(ROOT, 'android/app/src/main/AndroidManifest.xml');
const APP_PATH = path.join(ROOT, 'src/ui/app.js');

let passed = 0;
let failed = 0;

async function runTest(code, title, fn) {
  try {
    await fn();
    passed++;
    console.log('[PASS] ' + code + ' — ' + title);
  } catch (err) {
    failed++;
    console.error('[FAIL] ' + code + ' — ' + title);
    console.error('       ', err && err.message ? err.message : err);
  }
}

function makeTestState() {
  return {
    subjects: [{ id: 'sub1', name: 'Direito Constitucional', color: '#3b82f6', currentCycleNumber: 1 }],
    audios: [
      {
        id: 'aud1',
        subjectId: 'sub1',
        customName: 'Aula 01 - Princípios',
        duration: 100,
        order: 0,
        status: 'in_progress',
        currentTime: 0,
        listenedIntervals: []
      },
      {
        id: 'aud2',
        subjectId: 'sub1',
        customName: 'Aula 02 - Direitos Fundamentais',
        duration: 120,
        order: 1,
        status: 'pending',
        currentTime: 0,
        listenedIntervals: []
      }
    ],
    playbackState: {
      activeAudioId: 'aud1',
      activeSubjectId: 'sub1',
      currentTime: 0,
      isPlaying: true,
      playbackRate: 1.0,
      autoPlayNext: true,
      repeatMode: 'none'
    },
    studyLogs: []
  };
}

(async function main() {
  console.log('=== Suíte de Regressão: Registro de Interrupção e Retomada por Faixa ===');

  const serviceSrc = fs.readFileSync(SERVICE_PATH, 'utf8');
  const manifestSrc = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const appSrc = fs.readFileSync(APP_PATH, 'utf8');

  await runTest('INT-01', 'Trocar de áudio pelo aplicativo e voltar à faixa anterior registra lastInterruption e retoma da posição salva', () => {
    const state = makeTestState();
    const aud1 = state.audios[0];
    aud1.listenedIntervals = [[0, 42.5]];
    aud1.currentTime = 42.5;

    const intr = StudyEngine.recordAudioInterruption(aud1, { stoppedAtSec: 42.5, reason: 'manual_skip_app' });
    assert.ok(intr, 'lastInterruption deve ser criado');
    assert.strictEqual(intr.stoppedAtSec, 42.5);
    assert.strictEqual(intr.continuousUntilSec, 42.5);
    assert.strictEqual(intr.reason, 'manual_skip_app');
    assert.strictEqual(aud1.status, 'in_progress');
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(aud1), 42.5);

    assert.ok(appSrc.includes('StudyEngine.recordAudioInterruption(prevAudio'), 'app.js deve registrar interrupção ao trocar de áudio');
    assert.ok(appSrc.includes('StudyEngine.resolveAudioResumePosition(audioObj)'), 'app.js deve usar resolveAudioResumePosition');
    assert.ok(appSrc.includes('fullPlayerInterruptionNotice'), 'app.js deve exibir a observação visual de interrupção');
  });

  await runTest('INT-02', 'Avançar pelo Bluetooth e voltar pelo Bluetooth preserva posição via manualSkipped e StudyAudioMediaService', () => {
    const state = makeTestState();
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    state.audios[0].listenedIntervals = [[0, 68.0]];
    state.audios[0].currentTime = 68.0;

    const out1 = ctrl.processTelemetryEvent({
      seqId: 1,
      type: 'manualSkipped',
      previousAudioId: 'aud1',
      nextAudioId: 'aud2',
      stoppedPositionSec: 68.0
    });
    assert.strictEqual(out1.handled, true);
    assert.strictEqual(state.audios[0].lastInterruption.stoppedAtSec, 68.0);
    assert.strictEqual(state.audios[0].lastInterruption.continuousUntilSec, 68.0);
    assert.strictEqual(state.playbackState.activeAudioId, 'aud2');

    const out2 = ctrl.processTelemetryEvent({
      seqId: 2,
      type: 'manualSkipped',
      previousAudioId: 'aud2',
      nextAudioId: 'aud1',
      stoppedPositionSec: 5.0
    });
    assert.strictEqual(out2.handled, true);
    assert.strictEqual(state.playbackState.activeAudioId, 'aud1');
    assert.strictEqual(state.playbackState.currentTime, 68.0, 'Ao voltar para aud1 deve restaurar 68.0s e não 0');
  });

  await runTest('INT-03', 'Avançar pela tela de bloqueio e retornar restaura posição diretamente no ExoPlayer (StudyAudioMediaService)', () => {
    assert.ok(serviceSrc.includes('TRACK_POSITIONS_PREFS'), 'SharedPreferences por faixa deve existir no StudyAudioMediaService');
    assert.ok(serviceSrc.includes('saveTrackPositionSec(currentActiveAudioId, lastRecordedPositionSec)'), 'Deve salvar posição da faixa anterior em MEDIA_ITEM_TRANSITION_REASON_SEEK');
    assert.ok(serviceSrc.includes('double savedNext = getSavedTrackPositionSec(nextAudioId)'), 'Deve consultar posição salva da faixa de destino');
    assert.ok(serviceSrc.includes('player.seekTo(targetMs);'), 'Deve posicionar ExoPlayer no ponto salvo ao voltar faixa');
    assert.ok(serviceSrc.includes('applyPendingTrackRestoreIfReady()'), 'Deve aplicar restauração após atingir STATE_READY');
    assert.ok(serviceSrc.includes('oldPosition.mediaItemIndex != newPosition.mediaItemIndex'), 'Deve capturar oldPosition.positionMs antes do onMediaItemTransition');
    assert.ok(serviceSrc.includes('lastRecordedPositionSec = restoredNextPosSec;'), 'Não deve zerar lastRecordedPositionSec quando houver posição restaurada');
  });

  await runTest('INT-04', 'Interromper uma aula em diferentes posições (início, meio e quase no fim) nunca zera para 00:00', () => {
    const state = makeTestState();
    const aud1 = state.audios[0];

    aud1.listenedIntervals = [[0, 12]];
    StudyEngine.recordAudioInterruption(aud1, { stoppedAtSec: 12, reason: 'manual_skip_app' });
    assert.strictEqual(aud1.lastInterruption.stoppedAtSec, 12);
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(aud1), 12);

    aud1.listenedIntervals = [[0, 55.5]];
    StudyEngine.recordAudioInterruption(aud1, { stoppedAtSec: 55.5, reason: 'manual_skip_native' });
    assert.strictEqual(aud1.lastInterruption.stoppedAtSec, 55.5);
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(aud1), 55.5);

    aud1.listenedIntervals = [[0, 99.8]];
    StudyEngine.recordAudioInterruption(aud1, { stoppedAtSec: 99.8, reason: 'manual_skip_native' });
    assert.strictEqual(aud1.lastInterruption.stoppedAtSec, 99.8);
    const nearEndResume = StudyEngine.resolveAudioResumePosition(aud1);
    assert.ok(nearEndResume >= 96.0 && nearEndResume <= 97.5, 'Quase no fim (99.8s de 100s) deve aplicar retrocesso de segurança de 3s (~96.8s) e nunca zerar para 0');
  });

  await runTest('INT-05', 'Retoma exatamente do ponto salvo mesmo se currentTime for zerado e mantém compatibilidade com backups antigos', () => {
    const interruptedAudio = {
      id: 'a_intr',
      duration: 200,
      status: 'in_progress',
      currentTime: 0,
      listenedIntervals: [[0, 140]],
      lastInterruption: { stoppedAtSec: 140, continuousUntilSec: 140, interruptedAt: '2026-12-02T16:00:00.000Z', reason: 'manual_skip_native' }
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(interruptedAudio), 140);

    const legacyBackupAudio = {
      id: 'a_old',
      duration: 200,
      status: 'in_progress',
      currentTime: 73.2,
      listenedIntervals: [[0, 73.2]]
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(legacyBackupAudio), 73.2);

    const completedAudio = {
      id: 'a_done',
      duration: 200,
      status: 'completed',
      currentTime: 0,
      listenedIntervals: [[0, 200]]
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(completedAudio), 0);
  });

  await runTest('INT-06', 'Preserva integralmente listenedIntervals sem corrupção ao interromper e retomar', () => {
    const state = makeTestState();
    const aud1 = state.audios[0];
    aud1.listenedIntervals = [[0, 30], [45, 70]];
    aud1.currentTime = 70;

    StudyEngine.recordAudioInterruption(aud1, { stoppedAtSec: 70, reason: 'manual_skip_app' });
    assert.deepStrictEqual(aud1.listenedIntervals, [[0, 30], [45, 70]], 'listenedIntervals deve permanecer intacto');
    assert.strictEqual(aud1.lastInterruption.continuousUntilSec, 30, 'Trecho contínuo desde o início é 30s');
    assert.strictEqual(aud1.lastInterruption.stoppedAtSec, 70, 'Ponto exato da troca é 70s');
  });

  await runTest('INT-07', 'Não gera conclusão falsa nem duplica tempo de estudo; limpa lastInterruption somente na conclusão natural e preserva correção Bluetooth/Media3', () => {
    const state = makeTestState();
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    const aud1 = state.audios[0];
    aud1.listenedIntervals = [[0, 99.2]];
    aud1.currentTime = 99.2;

    ctrl.processTelemetryEvent({
      seqId: 10,
      type: 'manualSkipped',
      previousAudioId: 'aud1',
      nextAudioId: 'aud2',
      stoppedPositionSec: 99.2
    });
    assert.strictEqual(aud1.status, 'in_progress', 'Interrupção nunca pode concluir o áudio');
    assert.ok(aud1.lastInterruption, 'lastInterruption deve permanecer gravado');
    assert.strictEqual(state.studyLogs.length, 0, 'Pulo manual não pode duplicar nem inventar tempo de estudo');

    const endRes = ctrl.processTelemetryEvent({
      seqId: 11,
      type: 'naturalEnded',
      audioId: 'aud1',
      finalPositionSec: 100.0,
      durationSec: 100.0
    });
    assert.strictEqual(endRes.isCompleted, true);
    assert.strictEqual(aud1.status, 'completed');
    assert.strictEqual(aud1.lastInterruption, undefined, 'lastInterruption deve ser limpo após conclusão natural confirmada');

    assert.ok(manifestSrc.includes('androidx.media3.session.MediaButtonReceiver'), 'MediaButtonReceiver deve permanecer no manifesto');
    assert.ok(serviceSrc.includes('onPlaybackResumption('), 'onPlaybackResumption deve permanecer no StudyAudioMediaService');
    assert.ok(serviceSrc.includes('stopSelf();'), 'stopSelf() em onTaskRemoved deve permanecer preservado');
  });

  console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
  if (failed > 0) process.exit(1);
})();
