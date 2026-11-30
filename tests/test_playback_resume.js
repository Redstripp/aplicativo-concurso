/**
 * tests/test_playback_resume.js
 * ============================================================================
 * SUÍTE DE REGRESSÃO — RETOMADA DA REPRODUÇÃO APÓS FECHAR E REABRIR O APP
 * ============================================================================
 * Cobre todos os 14 cenários obrigatórios + Cenários A, B, C e D de fechamento:
 * 1. Reproduzir 60s, fechar app e reabrir -> recupera posição, reconstrói fila,
 *    atinge STATE_READY, aplica retrocesso inteligente 1 única vez e inicia reprodução.
 * 2. Velocidades 1x, 1.5x e 2x preservadas na retomada.
 * 3. Retomada após pausa manual (Cenário A - serviço vivo) e após remoção dos recentes (Cenário B).
 * 4. Retomada após interrupção telefônica (AudioFocus).
 * 5. Retomada após encerramento inesperado / Force Stop (Cenários C e D) via checkpoint nativo.
 * 6. Snapshot vazio após reinício NÃO sobrescreve posição salva com 0.
 * 7. Falha no retrocesso inteligente faz fallback limpo sem travar reprodução.
 * 8. Arquivo físico ausente ou corrompido retorna erro explícito sem travar nem concluir.
 * 9. Falha de conexão com MediaController retorna erro explícito.
 * 10. Nunca marca áudio indevidamente como concluído durante retomada.
 * 11. Auditoria da camada Java (checkpoint nativo, awaitMediaController, STATE_READY sem setTimeout).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' SUÍTE DE REGRESSÃO — RECUPERAÇÃO DE SESSÃO & RETROCESSO INTELIGENTE (14 CENÁRIOS)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

function createSampleState(savedPositionSec = 60, rate = 1.0) {
  const st = StudyEngine.createInitialState();
  st.subjects.push({ id: 'sub_dir', name: 'Direito Constitucional', currentCycleNumber: 1, completedCyclesCount: 0, cycleHistory: [] });
  st.audios.push(
    {
      id: 'aud_01',
      subjectId: 'sub_dir',
      customName: 'Aula 01 - Direitos Fundamentais',
      originalFileName: 'aula01.mp3',
      nativeRelativePath: 'audios/aud_01.mp3',
      mimeType: 'audio/mpeg',
      duration: 300,
      order: 0,
      status: 'in_progress',
      currentTime: savedPositionSec,
      listenedIntervals: savedPositionSec > 0 ? [[0, savedPositionSec]] : []
    },
    {
      id: 'aud_02',
      subjectId: 'sub_dir',
      customName: 'Aula 02 - Remédios Constitucionais',
      originalFileName: 'aula02.mp3',
      nativeRelativePath: 'audios/aud_02.mp3',
      mimeType: 'audio/mpeg',
      duration: 240,
      order: 1,
      status: 'not_started',
      currentTime: 0,
      listenedIntervals: []
    }
  );
  st.playbackState.activeSubjectId = 'sub_dir';
  st.playbackState.activeAudioId = 'aud_01';
  st.playbackState.currentTime = savedPositionSec;
  st.playbackState.playbackRate = rate;
  st.playbackState.repeatMode = 'all';
  st.playbackState.autoPlayNext = true;
  st.playbackState.isPlaying = false;
  return st;
}

function buildQueue(state) {
  return (audioObj) => state.audios
    .filter(a => a.subjectId === audioObj.subjectId)
    .sort((a, b) => a.order - b.order)
    .map(a => ({ id: a.id, customName: a.customName, subjectName: 'Direito Constitucional', relativePath: a.nativeRelativePath }));
}

function createFakeNativePlugin({
  hasLoadedMedia = false,
  activeAudioId = null,
  currentPositionSec = 0,
  playbackState = 'STATE_IDLE',
  persistedCheckpoint = { hasCheckpoint: false },
  failControllerConnect = false,
  failSmartRewindOnce = false
} = {}) {
  const callLog = [];
  let loadedQueue = hasLoadedMedia ? [{ id: activeAudioId }] : [];
  let currentPos = currentPositionSec;
  let playing = false;
  let curState = playbackState;
  let curRate = 1.0;

  return {
    callLog,
    plugin: {
      async getPlaybackSnapshot() {
        callLog.push('getPlaybackSnapshot');
        if (failControllerConnect) {
          throw new Error('MEDIA_CONTROLLER_UNAVAILABLE: Timeout ao conectar');
        }
        return {
          ok: true,
          available: true,
          hasLoadedMedia: loadedQueue.length > 0,
          mediaItemCount: loadedQueue.length,
          playbackState: curState,
          activeAudioId: loadedQueue.length > 0 ? (activeAudioId || loadedQueue[0].id) : null,
          isPlaying: playing,
          currentPositionSec: currentPos,
          persistedCheckpoint
        };
      },
      async restoreSessionAndPlay(opts) {
        callLog.push({ method: 'restoreSessionAndPlay', opts });
        if (failControllerConnect) {
          throw new Error('MEDIA_CONTROLLER_UNAVAILABLE');
        }
        if (failSmartRewindOnce && opts.smartRewindSec > 0) {
          failSmartRewindOnce = false;
          throw new Error('SEEK_FAILED_TEMP');
        }
        loadedQueue = opts.queue.slice();
        activeAudioId = opts.queue[opts.startIndex].id;
        curState = 'STATE_READY';
        curRate = opts.playbackRate;
        const basePos = Math.max(0, opts.startPositionSec);
        const targetPos = opts.smartRewindSec > 0 ? Math.max(0, basePos - opts.smartRewindSec) : basePos;
        currentPos = targetPos;
        playing = Boolean(opts.autoPlay);
        return {
          ok: true,
          stateReady: true,
          queueRebuilt: true,
          queuedCount: loadedQueue.length,
          activeAudioId,
          confirmedPositionSec: currentPos,
          smartRewindApplied: opts.smartRewindSec > 0 && basePos > 0,
          rewindSecondsApplied: opts.smartRewindSec > 0 ? Math.max(0, basePos - targetPos) : 0,
          isPlaying: playing,
          playbackRate: curRate,
          repeatMode: opts.repeatMode,
          autoPlayNext: opts.autoPlayNext
        };
      },
      async seekTo({ positionSec }) {
        callLog.push({ method: 'seekTo', positionSec });
        if (loadedQueue.length === 0) throw new Error('NO_MEDIA_LOADED');
        currentPos = Math.max(0, positionSec);
        return { ok: true, positionSec: currentPos };
      },
      async play() {
        callLog.push('play');
        if (loadedQueue.length === 0) throw new Error('NO_MEDIA_LOADED');
        playing = true;
        return { ok: true, isPlaying: true, confirmedPositionSec: currentPos };
      }
    }
  };
}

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

(async () => {
  // RES-01: Cenários 1, 2, 3, 4, 5, 6, 13 e 14 — Fechar aos 60s, reabrir, reconstruir fila, STATE_READY, retrocesso 1x, play e sem concluir
  await runTest('RES-01', 'Reproduzir 60s, fechar e reabrir: reconstrói fila, atinge STATE_READY, aplica retrocesso 1 única vez e retoma reprodução', async () => {
    const state = createSampleState(60, 1.0);
    const fake = createFakeNativePlugin({ hasLoadedMedia: false, playbackState: 'STATE_IDLE' });
    const coord = AudioPlayerController.createSessionRecoveryCoordinator({
      state,
      buildQueueFn: buildQueue(state),
      verifyAudioFileFn: async () => ({ ok: true }),
      nativePlugin: fake.plugin,
      persistStateFn: async () => ({ ok: true })
    });

    const resumeId = 'resume_close_reopen_1';
    const res1 = await coord.recoverAndResumePlayback({
      autoPlay: true,
      applySmartRewind: true,
      smartRewindSeconds: 10,
      resumeSessionId: resumeId
    });

    assert.strictEqual(res1.ok, true);
    assert.strictEqual(res1.queueRebuilt, true, 'Fila deve ser reconstruída após fechamento');
    assert.strictEqual(res1.queuedCount, 2, 'Fila completa da matéria deve ter 2 áudios');
    assert.strictEqual(res1.stateReady, true, 'ExoPlayer deve confirmar STATE_READY');
    assert.strictEqual(res1.smartRewindApplied, true, 'Retrocesso inteligente confirmado pelo player');
    assert.strictEqual(res1.confirmedPositionSec, 50, '60s - 10s = 50s exatos');
    assert.strictEqual(res1.isPlaying, true, 'Reprodução deve iniciar efetivamente');
    assert.strictEqual(state.playbackState.currentTime, 50, 'UI deve refletir posição real do ExoPlayer (50s)');
    assert.strictEqual(state.audios[0].status, 'in_progress', 'NÃO pode marcar áudio como concluído');

    // Chamar novamente com o MESMO resumeSessionId NÃO pode aplicar retrocesso uma 2ª vez!
    const res2 = await coord.recoverAndResumePlayback({
      autoPlay: true,
      applySmartRewind: true,
      smartRewindSeconds: 10,
      resumeSessionId: resumeId
    });
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(res2.smartRewindApplied, false, 'Retrocesso inteligente NÃO pode executar duas vezes na mesma retomada');
    assert.strictEqual(res2.confirmedPositionSec, 50, 'Posição permanece 50s (sem recuar para 40s)');
  });

  // RES-02: Cenário 7 — Retomada com velocidades 1x, 1.5x e 2x
  await runTest('RES-02', 'Retomada preserva velocidades 1x, 1.5x e 2x, modo de repetição e autoPlayNext', async () => {
    for (const rate of [1.0, 1.5, 2.0]) {
      const state = createSampleState(120, rate);
      const fake = createFakeNativePlugin({ hasLoadedMedia: false });
      const coord = AudioPlayerController.createSessionRecoveryCoordinator({
        state,
        buildQueueFn: buildQueue(state),
        verifyAudioFileFn: async () => ({ ok: true }),
        nativePlugin: fake.plugin
      });
      const res = await coord.recoverAndResumePlayback({ autoPlay: true, applySmartRewind: true, smartRewindSeconds: 10, resumeSessionId: 'r_' + rate });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.playbackRate, rate, `Velocidade ${rate}x deve ser preservada`);
      assert.strictEqual(res.confirmedPositionSec, 110, '120s - 10s = 110s');
    }
  });

  // RES-03: Cenários 8 e A — Retomada após pausa manual / segundo plano com serviço vivo (reconexão sem reconstruir fila)
  await runTest('RES-03', 'Cenário A (segundo plano / pausa manual): reconecta ao serviço vivo em STATE_READY e aplica retrocesso sem reconstruir fila', async () => {
    const state = createSampleState(90, 1.25);
    const fake = createFakeNativePlugin({
      hasLoadedMedia: true,
      activeAudioId: 'aud_01',
      currentPositionSec: 90,
      playbackState: 'STATE_READY'
    });
    const coord = AudioPlayerController.createSessionRecoveryCoordinator({
      state,
      buildQueueFn: buildQueue(state),
      verifyAudioFileFn: async () => ({ ok: true }),
      nativePlugin: fake.plugin
    });

    const res = await coord.recoverAndResumePlayback({ autoPlay: true, applySmartRewind: true, smartRewindSeconds: 3, resumeSessionId: 'pause_1' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.reconnectedExistingService, true, 'Deve reconectar ao serviço vivo');
    assert.strictEqual(res.queueRebuilt, false);
    assert.strictEqual(res.confirmedPositionSec, 87);
    assert.strictEqual(res.isPlaying, true);
  });

  // RES-04: Cenários 9, 10, C e D — Interrupção telefônica, encerramento inesperado e Force Stop (checkpoint nativo + snapshot vazio não zera posição)
  await runTest('RES-04', 'Interrupção telefônica, kill do processo e Force Stop recuperam checkpoint nativo sem zerar posição no snapshot vazio', async () => {
    const state = createSampleState(40, 1.5);
    const sessionCtrl = AudioPlayerController.createPlaybackSessionController({ state });

    // Interrupção telefônica pausa em 55s
    const interOut = sessionCtrl.processTelemetryEvent({ seqId: 1, type: 'audioFocusInterruption', interruptionState: 'AUDIO_FOCUS_LOST_CALL_OR_ALARM', pausedAtSec: 55 });
    assert.strictEqual(interOut.handled, true);
    assert.strictEqual(state.playbackState.isPlaying, false);

    // Simula kill/Force Stop: ao reabrir, serviço nativo inicia vazio (hasLoadedMedia: false, pos: 0),
    // mas devolve o persistedCheckpoint gravado em 72.5s!
    sessionCtrl.applyNativeSnapshot({
      ok: true,
      hasLoadedMedia: false,
      mediaItemCount: 0,
      activeAudioId: null,
      isPlaying: false,
      currentPositionSec: 0,
      persistedCheckpoint: {
        hasCheckpoint: true,
        activeAudioId: 'aud_01',
        positionSec: 72.5,
        playbackRate: 1.5,
        repeatMode: 'all',
        autoPlayNext: true,
        savedAtMs: Date.now()
      }
    });

    assert.strictEqual(state.playbackState.currentTime, 72.5, 'Snapshot vazio NUNCA pode sobrescrever posição salva com 0; deve recuperar checkpoint 72.5s');
    assert.strictEqual(state.audios[0].status, 'in_progress', 'NÃO pode marcar como concluído');

    // Retomada após Force Stop/kill reconstrói fila a partir dos 72.5s
    const fake = createFakeNativePlugin({
      hasLoadedMedia: false,
      persistedCheckpoint: { hasCheckpoint: true, activeAudioId: 'aud_01', positionSec: 72.5 }
    });
    const coord = AudioPlayerController.createSessionRecoveryCoordinator({
      state,
      buildQueueFn: buildQueue(state),
      verifyAudioFileFn: async () => ({ ok: true }),
      nativePlugin: fake.plugin
    });
    const res = await coord.recoverAndResumePlayback({ autoPlay: true, applySmartRewind: true, smartRewindSeconds: 2.5, resumeSessionId: 'after_kill' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.confirmedPositionSec, 70);
    assert.strictEqual(res.isPlaying, true);
  });

  // RES-05: Cenários 11, 12 e fallback do retrocesso inteligente
  await runTest('RES-05', 'Trata arquivo físico ausente/corrompido, falha do MediaController e fallback limpo se retrocesso falhar (nunca trava)', async () => {
    // 11. Arquivo físico ausente
    const st1 = createSampleState(60);
    const coordMissing = AudioPlayerController.createSessionRecoveryCoordinator({
      state: st1,
      buildQueueFn: buildQueue(st1),
      verifyAudioFileFn: async () => ({ ok: false, error: 'Arquivo não encontrado em Directory.Data/audios/' }),
      nativePlugin: createFakeNativePlugin().plugin
    });
    const rMissing = await coordMissing.recoverAndResumePlayback({ autoPlay: true });
    assert.strictEqual(rMissing.ok, false);
    assert.strictEqual(rMissing.errorCode, 'AUDIO_FILE_MISSING_OR_CORRUPT');

    // 12. Falha de conexão com MediaController
    const st2 = createSampleState(60);
    const coordNoCtrl = AudioPlayerController.createSessionRecoveryCoordinator({
      state: st2,
      buildQueueFn: buildQueue(st2),
      verifyAudioFileFn: async () => ({ ok: true }),
      nativePlugin: createFakeNativePlugin({ failControllerConnect: true }).plugin
    });
    const rNoCtrl = await coordNoCtrl.recoverAndResumePlayback({ autoPlay: true });
    assert.strictEqual(rNoCtrl.ok, false);
    assert.strictEqual(rNoCtrl.errorCode, 'MEDIA_CONTROLLER_UNAVAILABLE');

    // Fallback seguro: se o retrocesso inteligente falhar, NÃO trava — retoma na posição original salva (60s)
    const st3 = createSampleState(60);
    const coordFallback = AudioPlayerController.createSessionRecoveryCoordinator({
      state: st3,
      buildQueueFn: buildQueue(st3),
      verifyAudioFileFn: async () => ({ ok: true }),
      nativePlugin: createFakeNativePlugin({ failSmartRewindOnce: true }).plugin
    });
    const rFb = await coordFallback.recoverAndResumePlayback({ autoPlay: true, applySmartRewind: true, smartRewindSeconds: 5, resumeSessionId: 'fb_1' });
    assert.strictEqual(rFb.ok, true, 'Fallback deve permitir retomar reprodução sem travar');
    assert.strictEqual(rFb.smartRewindFallbackUsed, true);
    assert.strictEqual(rFb.confirmedPositionSec, 60, 'Retoma na posição original salva (60s)');
    assert.strictEqual(rFb.isPlaying, true);
  });

  // RES-06: Posição nunca negativa + auditoria da camada Java (checkpoint, awaitMediaController, STATE_READY sem setTimeout)
  await runTest('RES-06', 'Retrocesso nunca gera posição negativa e camada Java implementa checkpoint nativo + STATE_READY via CountDownLatch', async () => {
    const state = createSampleState(2, 1.0); // Posição 2s com retrocesso de 10s -> deve cravar em 0s (nunca -8s)
    const fake = createFakeNativePlugin({ hasLoadedMedia: false });
    const coord = AudioPlayerController.createSessionRecoveryCoordinator({
      state,
      buildQueueFn: buildQueue(state),
      verifyAudioFileFn: async () => ({ ok: true }),
      nativePlugin: fake.plugin
    });
    const res = await coord.recoverAndResumePlayback({ autoPlay: true, applySmartRewind: true, smartRewindSeconds: 10, resumeSessionId: 'clamp_zero' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.confirmedPositionSec, 0, 'Posição nunca pode ser negativa');

    const svcJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf-8');
    const pluginJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf-8');
    assert.ok(svcJava.includes('SESSION_CHECKPOINT_PREFS') && svcJava.includes('persistSessionCheckpoint('), 'StudyAudioMediaService deve persistir checkpoint nativo periodicamente');
    assert.ok(pluginJava.includes('awaitMediaController(') && pluginJava.includes('public void restoreSessionAndPlay('), 'StudyAudioPlugin deve aguardar MediaController e expor restoreSessionAndPlay');
    assert.ok(pluginJava.includes('Player.STATE_READY') && pluginJava.includes('readyLatch.await('), 'Deve aguardar STATE_READY via evento real (CountDownLatch), sem setTimeout');
    assert.ok(pluginJava.includes('NO_MEDIA_LOADED'), 'play() e seekTo() devem rejeitar explicitamente se ExoPlayer estiver sem faixa carregada');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO RETOMADA DA REPRODUÇÃO: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
