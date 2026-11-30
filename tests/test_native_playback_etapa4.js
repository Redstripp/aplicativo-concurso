/**
 * tests/test_native_playback_etapa4.js
 * ============================================================================
 * ETAPA 4 — REPRODUÇÃO NATIVA (TELEMETRIA COMPACTADA, FILA LIMITADA E MEDIACONTROLLER)
 * ============================================================================
 * Critério de aprovação:
 * Reprodução prolongada em segundo plano (milhares de ticks), interrupções,
 * reconexões com inicialização assíncrona do MediaController e sincronização
 * sem perda nem crescimento descontrolado da fila após fechar e reabrir o app.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' ETAPA 4 — REPRODUÇÃO NATIVA (TELEMETRIA, LIMITE DE FILA E MEDIACONTROLLER)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

async function runTest(code, title, fn) {
  try {
    await fn();
    console.log(`[PASSOU] ${code} — ${title}`);
    passed++;
  } catch (err) {
    console.error(`[FALHOU] ${code} — ${title}`);
    console.error('   Motivo:', err && err.stack ? err.stack : err);
    failed++;
  }
}

function createLongSessionState() {
  const st = StudyEngine.createInitialState();
  st.subjects.push({ id: 'sub_1', name: 'Direito Administrativo', currentCycleNumber: 1 });
  st.audios.push(
    {
      id: 'aud_long_1', subjectId: 'sub_1', customName: 'Aula Longa 1 (1h)',
      originalFileName: 'long1.mp3', nativeRelativePath: 'audios/aud_long_1.mp3',
      duration: 3600, order: 0, status: 'not_started', currentTime: 0, listenedIntervals: []
    },
    {
      id: 'aud_long_2', subjectId: 'sub_1', customName: 'Aula Longa 2 (30m)',
      originalFileName: 'long2.mp3', nativeRelativePath: 'audios/aud_long_2.mp3',
      duration: 1800, order: 1, status: 'not_started', currentTime: 0, listenedIntervals: []
    }
  );
  st.playbackState.activeAudioId = 'aud_long_1';
  st.playbackState.autoPlayNext = true;
  st.playbackState.playbackRate = 1.0;
  return st;
}

(async () => {
  // NAT-01: Reprodução prolongada (1 hora = 3600 ticks de 1s) compacta para 1 único intervalo contíguo sem perda de segundos
  await runTest('NAT-01', 'Reprodução prolongada em segundo plano (3600 ticks) coalescida com precisão total e fila controlada', async () => {
    const state = createLongSessionState();
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });

    // Simula 3600 ticks de 1s + interrupção telefônica no meio + retomada + naturalEnded
    const events = [];
    let seq = 1;
    for (let s = 0; s < 1800; s++) {
      events.push({ seqId: seq++, type: 'tick', audioId: 'aud_long_1', startSec: s, endSec: s + 1, playbackRate: 1.0, emittedAtMs: 1700000000000 + s * 1000 });
    }
    events.push({ seqId: seq++, type: 'audioFocusInterruption', interruptionState: 'AUDIO_FOCUS_LOST_CALL_OR_ALARM', pausedAtSec: 1800 });
    for (let s = 1800; s < 3600; s++) {
      events.push({ seqId: seq++, type: 'tick', audioId: 'aud_long_1', startSec: s, endSec: s + 1, playbackRate: 1.0, emittedAtMs: 1700000000000 + s * 1000 });
    }
    events.push({ seqId: seq++, type: 'naturalEnded', audioId: 'aud_long_1', finalPositionSec: 3600, durationSec: 3600 });

    const compacted = AudioPlayerController.compactTelemetryQueue(events);
    assert.strictEqual(compacted.events.length, 4, '3602 eventos devem ser compactados em exatamente 4 (tick 0..1800, interrupção, tick 1800..3600, naturalEnded)');
    assert.strictEqual(compacted.events[0].startSec, 0);
    assert.strictEqual(compacted.events[0].endSec, 1800);
    assert.strictEqual(compacted.events[1].type, 'audioFocusInterruption');
    assert.strictEqual(compacted.events[2].startSec, 1800);
    assert.strictEqual(compacted.events[2].endSec, 3600);
    assert.strictEqual(compacted.events[3].type, 'naturalEnded');

    const syncReport = ctrl.syncQueuedNativeEvents(events);
    assert.strictEqual(syncReport.processedCount, events.length, 'Todos os eventos lógicos devem ser contabilizados');
    assert.strictEqual(syncReport.compactedEventsCount, 4, 'Apenas 4 eventos compactados precisam ser aplicados');
    assert.strictEqual(state.audios[0].status, 'completed', 'Áudio longo de 1h deve concluir após fim natural sem lacunas');
    assert.strictEqual(state.playbackState.activeAudioId, 'aud_long_2', 'Deve avançar automaticamente para a próxima faixa');
  });

  // NAT-02: Controle de crescimento da fila (limite máximo preservando eventos críticos)
  await runTest('NAT-02', 'Fila com excesso acima do limite máximo descarta eventos não-críticos e preserva eventos críticos', async () => {
    const events = [];
    let seq = 1;
    // Gera 650 eventos não-contíguos (stateChanged) misturados com eventos críticos
    for (let i = 0; i < 600; i++) {
      events.push({ seqId: seq++, type: 'stateChanged', audioId: 'aud_long_1', isPlaying: i % 2 === 0, currentPositionSec: i });
      if (i === 50) {
        events.push({ seqId: seq++, type: 'naturalEnded', audioId: 'aud_long_1', finalPositionSec: 3600, durationSec: 3600 });
      }
      if (i === 100) {
        events.push({ seqId: seq++, type: 'audioFocusInterruption', interruptionState: 'HEADPHONES_DISCONNECTED', pausedAtSec: 120 });
      }
    }

    const res = AudioPlayerController.compactTelemetryQueue(events, 500);
    assert.strictEqual(res.events.length, 500, 'Fila compactada jamais pode exceder o limite configurado (500)');
    assert.ok(res.droppedOverflowCount > 0, 'Deve contabilizar eventos descartados por overflow');
    assert.ok(res.events.some(e => e.type === 'naturalEnded'), 'Evento crítico naturalEnded deve ser preservado');
    assert.ok(res.events.some(e => e.type === 'audioFocusInterruption'), 'Evento crítico audioFocusInterruption deve ser preservado');
  });

  // NAT-03: Reconexão após fechar e reabrir com MediaController inicializando de forma assíncrona (retry até ficar pronto)
  await runTest('NAT-03', 'SessionRecoveryCoordinator aguarda inicialização assíncrona do MediaController e sincroniza retomada após reabertura', async () => {
    const state = createLongSessionState();
    state.audios[0].currentTime = 450;
    state.playbackState.currentTime = 450;

    let snapshotAttempts = 0;
    const fakePlugin = {
      async getPlaybackSnapshot() {
        snapshotAttempts++;
        if (snapshotAttempts < 3) {
          // Simula MediaController ainda conectando logo após reabrir o app
          return { ok: false, available: false, hasLoadedMedia: false };
        }
        return {
          ok: true,
          available: true,
          hasLoadedMedia: false,
          persistedCheckpoint: {
            hasCheckpoint: true,
            activeAudioId: 'aud_long_1',
            positionSec: 480,
            playbackRate: 1.5,
            repeatMode: 'none',
            autoPlayNext: true
          }
        };
      },
      async restoreSessionAndPlay(opts) {
        return {
          ok: true,
          stateReady: true,
          confirmedPositionSec: Math.max(0, opts.startPositionSec - opts.smartRewindSec),
          smartRewindApplied: opts.smartRewindSec > 0,
          rewindSecondsApplied: opts.smartRewindSec,
          isPlaying: opts.autoPlay,
          playbackRate: opts.playbackRate,
          repeatMode: opts.repeatMode,
          autoPlayNext: opts.autoPlayNext
        };
      }
    };

    const coordinator = AudioPlayerController.createSessionRecoveryCoordinator({
      state,
      buildQueueFn: () => state.audios.map(a => ({ id: a.id, relativePath: a.nativeRelativePath })),
      nativePlugin: fakePlugin
    });

    const out = await coordinator.recoverAndResumePlayback({
      autoPlay: true,
      applySmartRewind: true,
      smartRewindSeconds: 3,
      resumeSessionId: 'reopen_1',
      maxControllerRetries: 3,
      retryDelayMs: 5
    });

    assert.strictEqual(snapshotAttempts, 3, 'Deve ter aguardado a conexão do MediaController com retry');
    assert.strictEqual(out.ok, true, 'Retomada após inicialização do MediaController deve ter sucesso');
    assert.strictEqual(out.confirmedPositionSec, 477, 'Deve usar checkpoint nativo (480s) menos retrocesso inteligente (3s)');
    assert.strictEqual(out.smartRewindApplied, true);
  });

  // NAT-04: Auditoria dos arquivos Java nativos (telemetria com apply/coalescência/limite + awaitMediaController em todos os comandos)
  await runTest('NAT-04', 'StudyAudioMediaService.java e StudyAudioPlugin.java implementam coalescência, limite de fila, apply() e awaitMediaController em todos os comandos', async () => {
    const svcSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'),
      'utf-8'
    );
    const plugSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'),
      'utf-8'
    );

    assert.ok(svcSrc.includes('MAX_PENDING_TELEMETRY_EVENTS = 500'), 'Service deve impor limite máximo da fila de telemetria');
    assert.ok(svcSrc.includes('compactAndBoundTelemetryQueue'), 'Service deve compactar/coalescer ticks contíguos');
    assert.ok(svcSrc.includes('editor.apply();'), 'Service deve usar apply() para ticks/checkpoints periódicos');
    assert.ok(svcSrc.includes('emitAudioFocusInterruption('), 'Service deve persistir interrupções de áudio mesmo com WebView desconectada');
    assert.ok(svcSrc.includes('emitManualSkipped('), 'Service deve persistir pulos manuais mesmo com WebView desconectada');

    assert.ok(plugSrc.includes('MAX_PENDING_TELEMETRY_EVENTS = 500'), 'Plugin deve impor limite máximo da fila de telemetria');
    assert.ok(plugSrc.includes('mediaController.isConnected()'), 'awaitMediaController deve verificar isConnected() e reconectar se necessário');
    // Verifica que nenhum comando de controle rejeita imediatamente sem aguardar awaitMediaController
    const awaitCalls = (plugSrc.match(/awaitMediaController\(CONTROLLER_CONNECT_TIMEOUT_MS\)/g) || []).length;
    assert.ok(awaitCalls >= 11, `Todos os comandos de reprodução devem aguardar awaitMediaController (encontrados: ${awaitCalls})`);
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO ETAPA 4 (REPRODUÇÃO NATIVA): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();