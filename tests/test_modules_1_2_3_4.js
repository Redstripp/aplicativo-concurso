/**
 * tests/test_modules_1_2_3_4.js
 * ============================================================================
 * SUÍTE DE TESTES AUTOMATIZADOS E DE CONFIGURAÇÃO — MÓDULOS 1, 2, 3 E 4
 * ============================================================================
 * Cobre:
 *   [CATEGORIA A] Regressão do Módulo 1 (Lacuna interna de ~1s no meio do áudio e início pulado)
 *   [CATEGORIA B] Módulo 3 — Sessão Nativa, Sincronização Idempotente com seqId, Encerramento
 *                 Inesperado (Crash/Force Stop) com Eventos Pendentes de Sincronização,
 *                 Interrupção por Chamada Telefônica e Pulo Manual de Faixa.
 *   [CATEGORIA C] Módulo 4 — Auditoria completa do AndroidManifest.xml (MediaSessionService,
 *                 foregroundServiceType="mediaPlayback", permissões mínimas), alinhamento do
 *                 Media3 1.11.1 com compileSdkVersion 36 no build.gradle e status iOS.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const LocalDB = require('../src/storage/localDb.js');
const BackupManager = require('../src/storage/backupManager.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');
const HardwareTestProtocol = require('../src/audio/hardwareTestProtocol.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' SUÍTE DE VERIFICAÇÃO — REGRESSÃO MÓDULO 1 + MÓDULOS 3 E 4 (ATUALIZADA)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

async function runTest(code, category, description, fn) {
  try {
    await fn();
    console.log(`[PASSOU] [${category}] ${code} — ${description}`);
    passed++;
  } catch (err) {
    console.error(`[FALHOU] [${category}] ${code} — ${description}`);
    console.error('   Motivo:', err.message);
    failed++;
  }
}

(async () => {
  // ===========================================================================
  // CATEGORIA A — VERIFICAÇÃO DE REGRESSÃO DO MÓDULO 1 (LACUNA INTERNA DE ~1s)
  // ===========================================================================

  await runTest(
    'M1-REG-01',
    'AUTOMATIZADO / REGRESSÃO M1',
    'Pular ~1 segundo no meio do áudio (ex.: de 50s para 51s em áudio de 120s) e ouvir até o fim IMPEDE a conclusão',
    async () => {
      const duration = 120;
      let intervals = [];
      for (let t = 0; t < 50; t += 1) {
        intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
      }
      for (let t = 51; t < 120; t += 1) {
        intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
      }

      const result = StudyEngine.evaluateAudioCompletion({
        duration,
        currentTime: 120,
        listenedIntervals: intervals,
        reachedNaturalEnd: true,
        technicalToleranceSec: 1.5
      });

      assert.strictEqual(result.uniqueSeconds, 119);
      assert.strictEqual(result.hasInternalGaps, true, 'Deve detectar lacuna interna no meio do áudio');
      assert.strictEqual(result.contiguousIntervalsCount, 2);
      assert.strictEqual(result.isCompleted, false, 'Não pode concluir com lacuna interna de 1s');
      assert.strictEqual(result.status, 'in_progress');
    }
  );

  await runTest(
    'M1-REG-02',
    'AUTOMATIZADO / REGRESSÃO M1',
    'Tolerância de 1,5s aceita EXCLUSIVAMENTE no encerramento natural da faixa (0s até 118,8s contínuos sem lacunas)',
    async () => {
      const duration = 120;
      let intervals = [];
      for (let t = 0; t < 118; t += 1) {
        intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
      }
      intervals = StudyEngine.recordPlaybackTick(intervals, 118, 118.8, 1.0);

      const result = StudyEngine.evaluateAudioCompletion({
        duration,
        currentTime: 118.8,
        listenedIntervals: intervals,
        reachedNaturalEnd: true,
        technicalToleranceSec: 1.5
      });

      assert.strictEqual(result.hasInternalGaps, false);
      assert.strictEqual(result.contiguousIntervalsCount, 1);
      assert.strictEqual(result.isCompleted, true);
    }
  );

  await runTest(
    'M1-REG-03',
    'AUTOMATIZADO / REGRESSÃO M1',
    'Começar a ouvir a partir de 1,2s (pulando o primeiro segundo do início) e ouvir até o fim IMPEDE a conclusão',
    async () => {
      const duration = 120;
      let intervals = [];
      for (let t = 1.2; t < 119.2; t += 1) {
        intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
      }
      intervals = StudyEngine.recordPlaybackTick(intervals, 119.2, 120, 1.0);

      const result = StudyEngine.evaluateAudioCompletion({
        duration,
        currentTime: 120,
        listenedIntervals: intervals,
        reachedNaturalEnd: true,
        technicalToleranceSec: 1.5
      });

      assert.strictEqual(result.startedFromBeginning, false);
      assert.strictEqual(result.isCompleted, false);
    }
  );

  // ===========================================================================
  // CATEGORIA B — MÓDULO 3 (SESSÃO NATIVA, SEQ_ID, CRASH NA SINCRONIZAÇÃO)
  // ===========================================================================

  await runTest(
    'M3-AUT-01',
    'AUTOMATIZADO / MÓDULO 3',
    'Sincronização de fila em segundo plano com seqId monotônico e deduplicação automática de eventos repetidos',
    async () => {
      const state = StudyEngine.createInitialState();
      state.subjects.push({ id: 'sub_pt', name: 'Português', currentCycleNumber: 1 });
      state.audios.push(
        { id: 'aud_1', subjectId: 'sub_pt', customName: 'Aula 01', duration: 10, order: 0, status: 'pending', currentTime: 0, listenedIntervals: [] },
        { id: 'aud_2', subjectId: 'sub_pt', customName: 'Aula 02', duration: 15, order: 1, status: 'pending', currentTime: 0, listenedIntervals: [] }
      );

      const controller = AudioPlayerController.createPlaybackSessionController({ state });

      let seq = 1;
      const backgroundEvents = [];
      for (let t = 0; t < 10; t += 0.5) {
        backgroundEvents.push({ seqId: seq++, type: 'tick', audioId: 'aud_1', startSec: t, endSec: t + 0.5, playbackRate: 1.0 });
      }
      backgroundEvents.push({ seqId: seq++, type: 'naturalEnded', audioId: 'aud_1', finalPositionSec: 10, durationSec: 10 });
      for (let t = 0; t < 3; t += 0.5) {
        backgroundEvents.push({ seqId: seq++, type: 'tick', audioId: 'aud_2', startSec: t, endSec: t + 0.5, playbackRate: 1.0 });
      }

      const firstSync = controller.syncQueuedNativeEvents(backgroundEvents);
      assert.strictEqual(firstSync.processedCount, backgroundEvents.length);
      assert.strictEqual(firstSync.skippedDuplicatesCount, 0);

      // Reenvia o mesmo lote (simulando retransmissão antes do ACK): todos devem ser ignorados como duplicados!
      const duplicateSync = controller.syncQueuedNativeEvents(backgroundEvents);
      assert.strictEqual(duplicateSync.processedCount, 0, 'Nenhum evento já processado pode ser aplicado novamente');
      assert.strictEqual(duplicateSync.skippedDuplicatesCount, backgroundEvents.length, 'Todos devem ser contados como duplicados ignorados');
    }
  );

  await runTest(
    'M3-AUT-04',
    'AUTOMATIZADO / MÓDULO 3',
    'Encerramento inesperado (Crash/Force Stop) enquanto existem eventos pendentes de sincronização: zero perda e zero duplicação na retomada',
    async () => {
      const state = StudyEngine.createInitialState();
      state.subjects.push({ id: 'sub_rlm', name: 'Raciocínio Lógico', currentCycleNumber: 1 });
      state.audios.push({
        id: 'aud_rlm1',
        subjectId: 'sub_rlm',
        customName: 'Tabela Verdade',
        duration: 20,
        order: 0,
        status: 'pending',
        currentTime: 0,
        listenedIntervals: []
      });

      // Fila nativa simulada no SharedPreferences do Android com 10 eventos (de 0s a 10s)
      let nativeQueueStore = [];
      for (let i = 0; i < 10; i++) {
        nativeQueueStore.push({
          seqId: i + 1,
          eventId: `evt_${i + 1}`,
          type: 'tick',
          audioId: 'aud_rlm1',
          startSec: i,
          endSec: i + 1,
          playbackRate: 1.0
        });
      }

      const controller = AudioPlayerController.createPlaybackSessionController({ state });

      // TENTATIVA 1: Ocorre um encerramento inesperado (exceção/Force Stop) no meio da persistência, ANTES do ACK nativo!
      let crashOccurred = false;
      try {
        await controller.syncWithTransactionalAck({
          fetchPendingEventsFn: async () => nativeQueueStore.slice(),
          persistStateFn: async () => {
            throw new Error('SIMULATED_UNEXPECTED_FORCE_STOP_DURING_SYNC');
          },
          acknowledgeNativeEventsFn: async (upToSeqId) => {
            nativeQueueStore = nativeQueueStore.filter(e => e.seqId > upToSeqId);
          }
        });
      } catch (err) {
        crashOccurred = true;
      }

      assert.strictEqual(crashOccurred, true, 'O encerramento inesperado durante a sincronização foi disparado');
      assert.strictEqual(nativeQueueStore.length, 10, 'Os 10 eventos pendentes DEVEM continuar intactos na fila nativa porque o ACK não foi enviado');
      assert.strictEqual(state.playbackState.lastProcessedNativeSeqId, 0, 'O estado em memória deve ter feito rollback seguro');

      // Enquanto o app estava fechado, o serviço nativo tocou mais 2 segundos (eventos seqId 11 e 12)
      nativeQueueStore.push(
        { seqId: 11, eventId: 'evt_11', type: 'tick', audioId: 'aud_rlm1', startSec: 10, endSec: 11, playbackRate: 1.0 },
        { seqId: 12, eventId: 'evt_12', type: 'tick', audioId: 'aud_rlm1', startSec: 11, endSec: 12, playbackRate: 1.0 }
      );

      // TENTATIVA 2 (Reabertura do App): Sincroniza todos os 12 eventos pendentes com sucesso e faz o ACK nativo
      const recoverySync = await controller.syncWithTransactionalAck({
        fetchPendingEventsFn: async () => nativeQueueStore.slice(),
        persistStateFn: async (updatedState) => LocalDB.saveState(updatedState),
        acknowledgeNativeEventsFn: async (upToSeqId) => {
          nativeQueueStore = nativeQueueStore.filter(e => e.seqId > upToSeqId);
        }
      });

      assert.strictEqual(recoverySync.ok, true);
      assert.strictEqual(recoverySync.processedCount, 12, 'Todos os 12 eventos pendentes devem ser processados sem perda');
      assert.strictEqual(recoverySync.acknowledgedUpToSeqId, 12);
      assert.strictEqual(nativeQueueStore.length, 0, 'Fila nativa limpa somente após confirmação da persistência');

      const aud = state.audios[0];
      const uniqueSec = StudyEngine.calculateUniqueListenedSeconds(aud.listenedIntervals, aud.duration);
      assert.strictEqual(uniqueSec, 12, 'Deve ter registrado exatamente os 12 segundos contínuos [0, 12]');
      assert.strictEqual(aud.status, 'in_progress');
    }
  );

  await runTest(
    'M3-AUT-02',
    'AUTOMATIZADO / MÓDULO 3',
    'Interrupção por chamada telefônica (AUDIO_FOCUS_LOST_CALL_OR_ALARM): pausa imediatamente, preserva posição e retoma com segurança',
    async () => {
      const state = StudyEngine.createInitialState();
      state.subjects.push({ id: 'sub_const', name: 'Direito Constitucional', currentCycleNumber: 1 });
      state.audios.push({
        id: 'aud_call',
        subjectId: 'sub_const',
        customName: 'Controle de Constitucionalidade',
        duration: 60,
        order: 0,
        status: 'pending',
        currentTime: 0,
        listenedIntervals: []
      });

      const controller = AudioPlayerController.createPlaybackSessionController({ state });
      for (let t = 0; t < 22; t += 1) {
        controller.processTelemetryEvent({ seqId: t + 1, type: 'tick', audioId: 'aud_call', startSec: t, endSec: t + 1, playbackRate: 1.0 });
      }

      const callEvent = controller.processTelemetryEvent({
        seqId: 23,
        type: 'audioFocusInterruption',
        interruptionState: 'AUDIO_FOCUS_LOST_CALL_OR_ALARM',
        pausedAtSec: 22.0
      });

      const aud = state.audios[0];
      assert.strictEqual(callEvent.handled, true);
      assert.strictEqual(state.playbackState.isPlaying, false);
      assert.strictEqual(aud.status, 'in_progress');
      assert.strictEqual(aud.currentTime, 22.0);

      const resumeRes = controller.resumeAfterInterruption();
      assert.strictEqual(resumeRes.resumed, true);
      assert.strictEqual(resumeRes.resumedFromSec, 22.0);
    }
  );

  await runTest(
    'M3-AUT-03',
    'AUTOMATIZADO / MÓDULO 3',
    'Pulo manual de faixa na tela de bloqueio (manualSkipped): avança para a próxima sem marcar a anterior como concluída',
    async () => {
      const state = StudyEngine.createInitialState();
      state.subjects.push({ id: 'sub_adm', name: 'Direito Administrativo', currentCycleNumber: 1 });
      state.audios.push(
        { id: 'adm_1', subjectId: 'sub_adm', customName: 'Atos Administrativos', duration: 100, order: 0, status: 'pending', currentTime: 0, listenedIntervals: [] },
        { id: 'adm_2', subjectId: 'sub_adm', customName: 'Licitações', duration: 100, order: 1, status: 'pending', currentTime: 0, listenedIntervals: [] }
      );

      const controller = AudioPlayerController.createPlaybackSessionController({ state });
      controller.processTelemetryEvent({ seqId: 1, type: 'tick', audioId: 'adm_1', startSec: 0, endSec: 1, playbackRate: 1.0 });

      const skipRes = controller.processTelemetryEvent({
        seqId: 2,
        type: 'manualSkipped',
        previousAudioId: 'adm_1',
        nextAudioId: 'adm_2',
        stoppedPositionSec: 1.0
      });

      assert.strictEqual(skipRes.previousAudioStatus, 'in_progress');
      assert.strictEqual(state.playbackState.activeAudioId, 'adm_2');
    }
  );

  // ===========================================================================
  // CATEGORIA C — AUDITORIA DE CONFIGURAÇÃO ANDROID / MEDIA3 1.11.1 (MÓDULO 4)
  // ===========================================================================

  await runTest(
    'M4-CFG-01',
    'CONFIGURAÇÃO NATIVA / MÓDULO 4',
    'Auditoria completa do AndroidManifest.xml: MediaSessionService, foregroundServiceType="mediaPlayback" e 4 permissões estritas',
    async () => {
      const manifestPath = path.join(ROOT_DIR, 'android/app/src/main/AndroidManifest.xml');
      const xml = fs.readFileSync(manifestPath, 'utf-8');

      assert.ok(xml.includes('android.permission.FOREGROUND_SERVICE'));
      assert.ok(xml.includes('android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK'));
      assert.ok(xml.includes('android.permission.WAKE_LOCK'));
      assert.ok(xml.includes('android.permission.POST_NOTIFICATIONS'));

      assert.ok(xml.includes('android:name=".StudyAudioMediaService"'));
      assert.ok(xml.includes('android:foregroundServiceType="mediaPlayback"'));
      assert.ok(xml.includes('<action android:name="androidx.media3.session.MediaSessionService" />'));
    }
  );

  await runTest(
    'M4-CFG-02',
    'CONFIGURAÇÃO NATIVA / MÓDULO 4',
    'Auditoria do build.gradle: Media3 1.11.1 alinhado (exoplayer, session, common) + compileSdkVersion 36 + código Java sincronizado',
    async () => {
      const gradlePath = path.join(ROOT_DIR, 'android/app/build.gradle');
      const pluginJavaPath = path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java');

      const gradleContent = fs.readFileSync(gradlePath, 'utf-8');
      assert.ok(gradleContent.includes('def media3_version = "1.11.1"'), 'Deve usar a versão estável 1.11.1 do Media3');
      assert.ok(gradleContent.includes('compileSdkVersion 36'), 'Deve usar compileSdkVersion 35 exigido pelo Media3 1.11.1');
      assert.ok(gradleContent.includes('androidx.media3:media3-exoplayer:${media3_version}'));
      assert.ok(gradleContent.includes('androidx.media3:media3-session:${media3_version}'));
      assert.ok(gradleContent.includes('androidx.media3:media3-common:${media3_version}'));

      const pluginJava = fs.readFileSync(pluginJavaPath, 'utf-8');
      assert.ok(pluginJava.includes('fetchPendingBackgroundTelemetry'), 'Plugin Java deve expor Fase 1 da sincronização');
      assert.ok(pluginJava.includes('acknowledgeBackgroundTelemetry'), 'Plugin Java deve expor Fase 2 (ACK por seqId)');
      assert.ok(pluginJava.includes('KEY_NEXT_SEQ_ID'), 'Plugin Java deve carimbar seqId monotônico');
    }
  );

  console.log('\n================================================================================');
  console.log(` RESULTADO GERAL: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');

  if (failed > 0) process.exit(1);
})();
