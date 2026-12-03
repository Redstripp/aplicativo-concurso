/**
 * tests/test_precision_and_near_end_resume.js
 * ============================================================================
 * TESTES DE REGRESSÃO — PROBLEMA 1 (PRECISÃO DOS INTERVALOS + BARRA FLUIDA)
 *                       PROBLEMA 2 (RETOMADA COM RETROCESSO DE 3s PERTO DO FIM)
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
const PLUGIN_PATH = path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java');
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

function makeState(durationSec = 120) {
  return {
    subjects: [{ id: 'sub1', name: 'Direito Administrativo', color: '#10b981', currentCycleNumber: 1 }],
    audios: [
      {
        id: 'aud1',
        subjectId: 'sub1',
        customName: 'Aula Teste',
        duration: durationSec,
        order: 0,
        status: 'pending',
        currentTime: 0,
        listenedIntervals: []
      },
      {
        id: 'aud2',
        subjectId: 'sub1',
        customName: 'Aula Seguinte',
        duration: 90,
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
  console.log('=== Suíte de Regressão: Precisão dos Intervalos (P1) e Retomada Perto do Fim (P2) ===');

  const serviceSrc = fs.readFileSync(SERVICE_PATH, 'utf8');
  const pluginSrc = fs.readFileSync(PLUGIN_PATH, 'utf8');
  const manifestSrc = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const appSrc = fs.readFileSync(APP_PATH, 'utf8');

  // --- PROBLEMA 1 ---
  await runTest('P1-01', 'Áudio curto (10s) em 1x com ticks de 500ms e jitter real do Android registra 0 lacunas falsas e conclui naturalmente', () => {
    const state = makeState(10);
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    // Simula ticks de ~500ms incluindo um atraso real de escalonamento Android de 1.35s (wallClockDeltaSec = 1.35)
    const steps = [
      [0.0, 0.5, 0.5], [0.5, 1.0, 0.5], [1.0, 2.35, 1.35], [2.35, 2.85, 0.5],
      [2.85, 3.5, 0.65], [3.5, 4.9, 1.4], [4.9, 5.5, 0.6], [5.5, 6.0, 0.5],
      [6.0, 7.25, 1.25], [7.25, 8.0, 0.75], [8.0, 9.0, 1.0], [9.0, 9.8, 0.8]
    ];
    let seq = 1;
    for (const [s, e, wall] of steps) {
      ctrl.processTelemetryEvent({ seqId: seq++, type: 'tick', audioId: 'aud1', startSec: s, endSec: e, playbackRate: 1.0, wallClockDeltaSec: wall });
    }
    assert.strictEqual(state.audios[0].listenedIntervals.length, 1, 'Não deve haver lacunas falsas em reprodução contínua');
    assert.strictEqual(state.audios[0].listenedIntervals[0][0], 0);
    assert.strictEqual(state.audios[0].listenedIntervals[0][1], 9.8);

    const endRes = ctrl.processTelemetryEvent({ seqId: seq++, type: 'naturalEnded', audioId: 'aud1', finalPositionSec: 10.0, durationSec: 10.0 });
    assert.strictEqual(endRes.isCompleted, true);
    assert.strictEqual(state.audios[0].status, 'completed');
  });

  await runTest('P1-02', 'Diferencia atraso normal do Android de salto manual real (seek) sem preencher lacunas artificialmente', () => {
    const state = makeState(60);
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    // Ouve 0 -> 10s normalmente
    ctrl.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'aud1', startSec: 0, endSec: 0.5, playbackRate: 1.0, wallClockDeltaSec: 0.5 });
    // Salto manual real de 0.5s -> 5.0s em apenas 0.5s de relógio real: DEVE ser rejeitado!
    ctrl.processTelemetryEvent({ seqId: 2, type: 'tick', audioId: 'aud1', startSec: 0.5, endSec: 5.0, playbackRate: 1.0, wallClockDeltaSec: 0.5 });
    // Continua ouvindo de 5.0 -> 5.5s
    ctrl.processTelemetryEvent({ seqId: 3, type: 'tick', audioId: 'aud1', startSec: 5.0, endSec: 5.5, playbackRate: 1.0, wallClockDeltaSec: 0.5 });

    assert.strictEqual(state.audios[0].listenedIntervals.length, 2, 'Salto manual real deve manter a lacuna detectada');
    const uniqueSec = StudyEngine.calculateUniqueListenedSeconds(state.audios[0].listenedIntervals, 60);
    assert.strictEqual(uniqueSec, 1.0, 'Não pode inventar os 4.5s pulados');
  });

  await runTest('P1-03', 'Áudio intermediário em 1x e em outras velocidades (1.5x, 2x) sem contagem duplicada de tempo', () => {
    const state = makeState(60);
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    // Reprodução em 2.0x: em 0.5s de relógio real avança 1.0s de áudio
    ctrl.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'aud1', startSec: 0, endSec: 1.0, playbackRate: 2.0, wallClockDeltaSec: 0.5 });
    ctrl.processTelemetryEvent({ seqId: 2, type: 'tick', audioId: 'aud1', startSec: 1.0, endSec: 2.0, playbackRate: 2.0, wallClockDeltaSec: 0.5 });
    // Reouve o mesmo trecho [0, 2.0] em 1.5x (não pode duplicar studyLogs!)
    ctrl.processTelemetryEvent({ seqId: 3, type: 'tick', audioId: 'aud1', startSec: 0, endSec: 0.75, playbackRate: 1.5, wallClockDeltaSec: 0.5 });
    ctrl.processTelemetryEvent({ seqId: 4, type: 'tick', audioId: 'aud1', startSec: 0.75, endSec: 1.5, playbackRate: 1.5, wallClockDeltaSec: 0.5 });

    assert.strictEqual(state.audios[0].listenedIntervals.length, 1);
    const totalLogged = state.studyLogs.reduce((acc, l) => acc + l.secondsListened, 0);
    assert.strictEqual(totalLogged, 2.0, 'Tempo estudado deve contabilizar apenas segundos únicos (2.0s), sem duplicação');
  });

  await runTest('P1-04', 'Compactação de fila agrupa ticks de 500ms sem crescer a fila e camada nativa + UI estão sincronizadas', () => {
    const events = [];
    for (let i = 0; i < 40; i++) {
      events.push({ seqId: i + 1, type: 'tick', audioId: 'aud1', startSec: i * 0.5, endSec: (i + 1) * 0.5, playbackRate: 1.0, wallClockDeltaSec: 0.5 });
    }
    const compacted = AudioPlayerController.compactTelemetryQueue(events, 500);
    assert.strictEqual(compacted.events.length, 1, '40 ticks contíguos de 500ms devem ser fundidos em 1 único evento');
    assert.strictEqual(compacted.events[0].startSec, 0);
    assert.strictEqual(compacted.events[0].endSec, 20);

    assert.ok(serviceSrc.includes('PROGRESS_TICK_INTERVAL_MS = 500L'), 'Amostragem nativa deve ser 500ms');
    assert.ok(serviceSrc.includes('SystemClock.elapsedRealtime()'), 'Serviço nativo deve usar relógio monotônico elapsedRealtime');
    assert.ok(serviceSrc.includes('Player.STATE_BUFFERING'), 'Serviço nativo deve detectar buffering e resetar relógio');
    assert.ok(pluginSrc.includes('data.put("wallClockDeltaSec", wallClockDeltaSec)'), 'Plugin nativo deve encaminhar wallClockDeltaSec');
    assert.ok(appSrc.includes('visualProgressTimer') && appSrc.includes('syncVisualProgressAnchor('), 'app.js deve ter atualizador visual independente de 250ms');
  });

  // --- PROBLEMA 2 ---
  await runTest('P2-01', 'Interromper áudio (120s) faltando 10s, 5s, 3s, 2s e 1s aplica retrocesso de 3s somente abaixo de 3s', () => {
    const cases = [
      { stop: 110, expected: 110 }, // falta 10s
      { stop: 115, expected: 115 }, // falta 5s
      { stop: 117, expected: 117 }, // falta 3s exatos
      { stop: 118, expected: 115 }, // falta 2s -> recua 3s (01:55)
      { stop: 119, expected: 116 }  // falta 1s -> recua 3s (01:56)
    ];
    for (const c of cases) {
      const audio = {
        id: 'aud_test',
        duration: 120,
        status: 'in_progress',
        currentTime: c.stop,
        listenedIntervals: [[0, c.stop]]
      };
      StudyEngine.recordAudioInterruption(audio, { stoppedAtSec: c.stop, reason: 'manual_skip_app' });
      const resumed = StudyEngine.resolveAudioResumePosition(audio);
      assert.strictEqual(resumed, c.expected, 'Falha para stop=' + c.stop + 's');
      assert.strictEqual(audio.lastInterruption.stoppedAtSec, c.stop, 'lastInterruption.stoppedAtSec original deve ser preservado');
      assert.strictEqual(audio.currentTime, c.stop, 'currentTime não pode ser sobrescrito indevidamente');
      assert.strictEqual(audio.status, 'in_progress', 'Interrupção nunca pode concluir o áudio');
    }
  });

  await runTest('P2-02', 'Pausa normal (sem interrupção manual) NÃO aplica retrocesso de 3s e áudio curto nunca fica abaixo de 0', () => {
    // Pausa normal faltando 1.5s: sem lastInterruption -> retoma do ponto exato
    const pausedAudio = {
      id: 'aud_pause',
      duration: 120,
      status: 'in_progress',
      currentTime: 118.5,
      listenedIntervals: [[0, 118.5]]
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(pausedAudio), 118.5, 'Pausa normal não deve recuar 3s');

    // Áudio curto de 2.5s interrompido em 2.0s: nunca negativo
    const shortAudio = {
      id: 'aud_short',
      duration: 2.5,
      status: 'in_progress',
      currentTime: 2.0,
      listenedIntervals: [[0, 2.0]]
    };
    StudyEngine.recordAudioInterruption(shortAudio, { stoppedAtSec: 2.0, reason: 'manual_skip_native' });
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(shortAudio), 0, 'Retrocesso nunca pode gerar posição negativa');
  });

  await runTest('P2-03', 'Voltar pelo app, tela de bloqueio ou Bluetooth preserva intervalos, não duplica tempo e mantém avanço automático após conclusão real', () => {
    const state = makeState(120);
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    state.audios[0].listenedIntervals = [[0, 118]];
    state.audios[0].currentTime = 118;

    // 1. Interrupção manual em 01:58 pelo Bluetooth/tela de bloqueio
    ctrl.processTelemetryEvent({ seqId: 1, type: 'manualSkipped', previousAudioId: 'aud1', nextAudioId: 'aud2', stoppedPositionSec: 118 });
    assert.strictEqual(state.audios[0].status, 'in_progress');
    assert.strictEqual(state.audios[0].lastInterruption.stoppedAtSec, 118);

    // 2. Volta para aud1: deve retomar em 115s (01:55)
    ctrl.processTelemetryEvent({ seqId: 2, type: 'manualSkipped', previousAudioId: 'aud2', nextAudioId: 'aud1', stoppedPositionSec: 4 });
    assert.strictEqual(state.playbackState.activeAudioId, 'aud1');
    assert.strictEqual(state.playbackState.currentTime, 115, 'Retomada nativa/JS deve recuar 3s para 01:55');

    // 3. Reouve 115 -> 118 (não pode duplicar tempo!) e depois 118 -> 120 (adiciona apenas os 2s novos)
    const ticks = [[115, 116], [116, 117], [117, 118], [118, 119], [119, 120]];
    let seq = 3;
    for (const [s, e] of ticks) {
      ctrl.processTelemetryEvent({ seqId: seq++, type: 'tick', audioId: 'aud1', startSec: s, endSec: e, playbackRate: 1.0, wallClockDeltaSec: 1.0 });
    }
    const logged = state.studyLogs.reduce((acc, l) => acc + l.secondsListened, 0);
    assert.strictEqual(logged, 2.0, 'Reouvir 115..118 não pode duplicar tempo; apenas 118..120 (2s) deve ser somado');

    // 4. Conclusão natural real conclui aud1, limpa lastInterruption e avança automaticamente para aud2
    const endRes = ctrl.processTelemetryEvent({ seqId: seq++, type: 'naturalEnded', audioId: 'aud1', finalPositionSec: 120, durationSec: 120 });
    assert.strictEqual(endRes.isCompleted, true);
    assert.strictEqual(state.audios[0].status, 'completed');
    assert.strictEqual(state.audios[0].lastInterruption, undefined);
    assert.strictEqual(endRes.autoAdvancedToAudioId, 'aud2', 'Avanço automático após conclusão real deve ser preservado');

    // 5. Verifica camada nativa (3s rewind + correções anteriores intactas)
    assert.ok(serviceSrc.includes('(durMs - targetMs) < 3000L') && serviceSrc.includes('Math.max(0L, targetMs - 3000L)'), 'StudyAudioMediaService deve aplicar retrocesso de 3s');
    assert.ok(manifestSrc.includes('androidx.media3.session.MediaButtonReceiver'), 'MediaButtonReceiver preservado');
    assert.ok(serviceSrc.includes('onPlaybackResumption('), 'onPlaybackResumption preservado');
  });

  console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
  if (failed > 0) process.exit(1);
})();
