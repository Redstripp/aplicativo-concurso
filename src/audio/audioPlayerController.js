/**
 * src/audio/audioPlayerController.js
 * ============================================================================
 * MÓDULO 3 (PARTE JS/BRIDGE) — SINCRONIZAÇÃO NATIVA COMPLETA + ESTATÍSTICAS LOCAIS
 * ============================================================================
 * Correções da Auditoria 2:
 * 1. Processa explicitamente `stateChanged` (pausa/play pela tela de bloqueio,
 *    mudança de faixa ou retomada) com idempotência por `seqId`.
 * 2. Alimenta `state.studyLogs` (estatísticas diárias/semanais/mensais em data local)
 *    diretamente no processamento de `tick` nativo, usando delta de segundos únicos
 *    (`newUnique - prevUnique`) para garantir ZERO duplicação em retransmissões!
 * 3. Expõe `applyNativeSnapshot(snapshot)` para reconciliar o retrato atual do
 *    ExoPlayer ao retornar do segundo plano.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const StudyEngine = require('../core/studyEngine.js');
    module.exports = factory(StudyEngine);
  } else {
    root.AudioPlayerController = factory(root.StudyEngine);
  }
})(typeof self !== 'undefined' ? self : this, function (StudyEngine) {
  'use strict';

  const PLATFORM_AUDIO_CAPABILITIES = Object.freeze({
    android: {
      status: 'IMPLEMENTADO_EM_CODIGO_NATIVO_PRONTO_PARA_COMPILACAO_LOCAL',
      engine: 'AndroidX Media3 1.11.1 (ExoPlayer + MediaSessionService com foregroundServiceType=mediaPlayback)',
      compileSdkRequired: 36,
      nativeFiles: [
        'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java',
        'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java',
        'android/app/src/main/AndroidManifest.xml'
      ],
      backgroundQueueIndependentOfWebView: true,
      transactionalSyncWithSeqId: true,
      lockScreenControls: true,
      phoneCallAudioFocusHandling: true,
      hardwareValidationStatus: 'PENDENTE_COMPILACAO_APK_E_TESTE_EM_APARELHO_FISICO'
    },
    ios: {
      status: 'ARQUITETURA_PREPARADA_NAO_HOMOLOGADO_NEM_IMPLEMENTADO_EM_SWIFT',
      engine: 'Previsto: AVQueuePlayer + AVAudioSession (.playback) + MPRemoteCommandCenter',
      nativeFiles: ['ios/PluginStub/README_IOS_ARCHITECTURE.md'],
      backgroundQueueIndependentOfWebView: false,
      transactionalSyncWithSeqId: false,
      lockScreenControls: 'Pendente de implementação Swift nativa',
      phoneCallAudioFocusHandling: 'Pendente de implementação Swift nativa',
      hardwareValidationStatus: 'NAO_IMPLEMENTADO_EM_SWIFT_NATIVO_AINDA'
    },
    web: {
      status: 'IMPLEMENTADO_COMO_AMBIENTE_INTERATIVO_E_PWA',
      engine: 'HTML5 Audio Element + navigator.mediaSession API',
      backgroundQueueIndependentOfWebView: false,
      transactionalSyncWithSeqId: true,
      lockScreenControls: true,
      phoneCallAudioFocusHandling: 'Limitado ao navegador',
      hardwareValidationStatus: 'EXECUCAO_EM_NAVEGADOR'
    }
  });

  function recordDailyStudyDelta(state, subjectId, audioId, secondsDelta, timestampMs = Date.now()) {
    const delta = Number(secondsDelta);
    if (!delta || delta <= 0 || isNaN(delta)) return;
    const dateISO = typeof StudyEngine.getLocalDateISO === 'function'
      ? StudyEngine.getLocalDateISO(new Date(timestampMs))
      : new Date(timestampMs).toISOString().slice(0, 10);

    if (!Array.isArray(state.studyLogs)) state.studyLogs = [];
    let log = state.studyLogs.find(l => l.dateISO === dateISO && l.subjectId === subjectId);
    if (!log) {
      log = {
        id: 'log_' + timestampMs + '_' + Math.random().toString(36).slice(2, 5),
        dateISO,
        subjectId,
        audioId,
        secondsListened: 0,
        timestamp: new Date(timestampMs).toISOString()
      };
      state.studyLogs.push(log);
    }
    log.secondsListened = Number((log.secondsListened + delta).toFixed(3));
  }

  const MAX_TELEMETRY_QUEUE_SIZE = 500;
  const TICK_COALESCE_TOLERANCE_SEC = 0.35;
  const CRITICAL_TELEMETRY_TYPES = new Set([
    'naturalEnded',
    'audioFocusInterruption',
    'manualSkipped',
    'sleepTimerTriggered',
    'pomodoroPhaseChanged'
  ]);

  /**
   * Compacta a fila de telemetria nativa fundindo ticks contíguos do mesmo áudio/velocidade
   * e controlando o crescimento máximo (preservando eventos críticos).
   */
  function compactTelemetryQueue(eventsArray, maxQueueSize = MAX_TELEMETRY_QUEUE_SIZE) {
    if (!Array.isArray(eventsArray) || eventsArray.length === 0) {
      return { events: [], coalescedCount: 0, droppedOverflowCount: 0 };
    }
    const sorted = eventsArray.slice().sort((a, b) => (Number(a && a.seqId) || 0) - (Number(b && b.seqId) || 0));
    const merged = [];
    let coalescedCount = 0;

    for (const ev of sorted) {
      if (!ev || !ev.type) continue;
      const copy = Object.assign({}, ev);
      if (copy.type === 'tick' && merged.length > 0) {
        const prev = merged[merged.length - 1];
        const incRate = Math.max(0.5, Number(copy.playbackRate) || 1);
        const incDelta = Number(copy.endSec) - Number(copy.startSec);
        const incWall = Math.max(0.25, Math.min(3600.0, Number(copy.wallClockDeltaSec) || 1.15));
        const maxSingleStep = (Math.max(1.15, incWall) * incRate) + 0.25;
        if (
          prev.type === 'tick' &&
          prev.audioId === copy.audioId &&
          Math.abs((Number(prev.playbackRate) || 1) - incRate) < 0.01 &&
          Number(copy.startSec) >= 0 &&
          Number(copy.endSec) >= Number(prev.endSec) &&
          incDelta <= maxSingleStep &&
          Math.abs(Number(copy.startSec) - Number(prev.endSec)) <= TICK_COALESCE_TOLERANCE_SEC
        ) {
          prev.endSec = Number(copy.endSec);
          if (typeof copy.seqId === 'number') prev.seqId = copy.seqId;
          if (copy.eventId) prev.eventId = copy.eventId;
          if (copy.emittedAtMs) prev.emittedAtMs = copy.emittedAtMs;
          prev.coalescedTicks = (Number(prev.coalescedTicks) || 1) + (Number(copy.coalescedTicks) || 1);
          prev.wallClockDeltaSec = (Number(prev.wallClockDeltaSec) || 1.05) + incWall;
          prev._mergedCount = (prev._mergedCount || 1) + 1;
          coalescedCount++;
          continue;
        }
      }
      merged.push(copy);
    }

    const limit = Math.max(1, Number(maxQueueSize) || MAX_TELEMETRY_QUEUE_SIZE);
    let droppedOverflowCount = 0;
    let finalEvents = merged;
    if (finalEvents.length > limit) {
      let excess = finalEvents.length - limit;
      const filtered = [];
      for (const item of finalEvents) {
        if (excess > 0 && !CRITICAL_TELEMETRY_TYPES.has(item.type)) {
          excess--;
          droppedOverflowCount++;
          continue;
        }
        filtered.push(item);
      }
      if (filtered.length > limit) {
        droppedOverflowCount += (filtered.length - limit);
        finalEvents = filtered.slice(filtered.length - limit);
      } else {
        finalEvents = filtered;
      }
    }

    return { events: finalEvents, coalescedCount, droppedOverflowCount };
  }

  function createPlaybackSessionController({ state, onStateMutated }) {
    let interruptionSnapshot = null;

    if (!state.playbackState) state.playbackState = {};
    if (typeof state.playbackState.lastProcessedNativeSeqId !== 'number') {
      state.playbackState.lastProcessedNativeSeqId = 0;
    }

    function notifyChange() {
      if (typeof onStateMutated === 'function') onStateMutated(state);
    }

    function processTelemetryEvent(event) {
      if (!event || !event.type) return { handled: false, skippedDuplicate: false };

      if (typeof event.seqId === 'number') {
        const lastSeq = state.playbackState.lastProcessedNativeSeqId || 0;
        if (event.seqId <= lastSeq) {
          return { handled: false, skippedDuplicate: true, seqId: event.seqId, lastProcessedNativeSeqId: lastSeq };
        }
      }

      let outcome = { handled: false };

      if (event.type === 'tick') {
        const audio = state.audios.find(a => a.id === event.audioId);
        if (audio) {
          const rate = Number(event.playbackRate) || state.playbackState.playbackRate || 1.0;
          const coalescedSteps = Math.max(1, Number(event.coalescedTicks) || 1);
          const singleWallStep = (Number(event.wallClockDeltaSec) > 0) ? Math.max(0.25, Math.min(3600.0, Number(event.wallClockDeltaSec))) : 1.05;
          const maxWallStep = coalescedSteps > 1 ? Math.max(coalescedSteps * 1.15, singleWallStep) : singleWallStep;
          const prevUnique = StudyEngine.calculateUniqueListenedSeconds(audio.listenedIntervals || [], audio.duration);
          audio.listenedIntervals = StudyEngine.recordPlaybackTick(audio.listenedIntervals || [], event.startSec, event.endSec, rate, maxWallStep);
          const newUnique = StudyEngine.calculateUniqueListenedSeconds(audio.listenedIntervals, audio.duration);

          // Alimenta estatísticas diárias/semanais/mensais no Android usando apenas delta único (zero duplicação!)
          const addedUniqueSeconds = Math.max(0, newUnique - prevUnique);
          if (addedUniqueSeconds > 0) {
            recordDailyStudyDelta(state, audio.subjectId, audio.id, addedUniqueSeconds, event.emittedAtMs || Date.now());
          }

          audio.currentTime = Number(event.endSec);
          state.playbackState.activeAudioId = audio.id;
          state.playbackState.activeSubjectId = audio.subjectId;
          state.playbackState.currentTime = Number(event.endSec);
          state.playbackState.isPlaying = true;
          state.playbackState.updatedAt = new Date().toISOString();

          if (audio.status !== 'completed') {
            audio.status = StudyEngine.evaluateAudioCompletion({
              duration: audio.duration, currentTime: audio.currentTime, listenedIntervals: audio.listenedIntervals, reachedNaturalEnd: false
            }).status;
            if (audio.lastInterruption && typeof StudyEngine.reconcileAudioInterruption === 'function') {
              StudyEngine.reconcileAudioInterruption(audio);
            }
          }
          outcome = { handled: true, type: 'tick', audioId: audio.id, status: audio.status, currentPositionSec: audio.currentTime, addedUniqueSeconds };
        }
      } else if (event.type === 'stateChanged') {
        // Sincronização explícita de Play/Pause pela Tela de Bloqueio ou Notificação!
        const audio = event.audioId ? state.audios.find(a => a.id === event.audioId) : null;
        if (audio) {
          state.playbackState.activeAudioId = audio.id;
          state.playbackState.activeSubjectId = audio.subjectId;
          if (typeof event.currentPositionSec === 'number' && !isNaN(event.currentPositionSec)) {
            audio.currentTime = Number(event.currentPositionSec);
            state.playbackState.currentTime = Number(event.currentPositionSec);
          }
        } else if (typeof event.currentPositionSec === 'number' && !isNaN(event.currentPositionSec)) {
          state.playbackState.currentTime = Number(event.currentPositionSec);
        }
        state.playbackState.isPlaying = Boolean(event.isPlaying);
        state.playbackState.updatedAt = new Date().toISOString();
        outcome = {
          handled: true,
          type: 'stateChanged',
          audioId: state.playbackState.activeAudioId,
          isPlaying: state.playbackState.isPlaying,
          currentPositionSec: state.playbackState.currentTime
        };
      } else if (event.type === 'naturalEnded') {
        const audio = state.audios.find(a => a.id === event.audioId);
        if (audio) {
          const nativeDur = Number(event.durationSec) || 0;
          const effectiveDuration = (nativeDur > 0 && audio.duration > 0 && Math.abs(audio.duration - nativeDur) <= 3.0)
            ? Math.min(audio.duration, nativeDur)
            : audio.duration;
          const finalPos = Math.max(Number(event.finalPositionSec) || 0, nativeDur || 0) || effectiveDuration;
          // Mescla os intervalos consolidados diretamente do ExoPlayer antes de avaliar a conclusão
          if (event.nativeIntervalsJson || Array.isArray(event.nativeIntervals)) {
            let nativeIvs = Array.isArray(event.nativeIntervals) ? event.nativeIntervals : null;
            if (!nativeIvs && typeof event.nativeIntervalsJson === 'string') {
              try {
                const parsed = JSON.parse(event.nativeIntervalsJson);
                if (Array.isArray(parsed)) nativeIvs = parsed;
              } catch (e) {
                nativeIvs = null;
              }
            }
            if (Array.isArray(nativeIvs) && nativeIvs.length > 0) {
              const prevU = StudyEngine.calculateUniqueListenedSeconds(audio.listenedIntervals || [], effectiveDuration);
              audio.listenedIntervals = StudyEngine.mergeIntervals((audio.listenedIntervals || []).concat(nativeIvs));
              const newU = StudyEngine.calculateUniqueListenedSeconds(audio.listenedIntervals, effectiveDuration);
              if (newU > prevU) {
                recordDailyStudyDelta(state, audio.subjectId, audio.id, newU - prevU, event.emittedAtMs || Date.now());
              }
            }
          }
          if (audio.currentTime > 0 && finalPos >= audio.currentTime) {
            const tailDelta = finalPos - audio.currentTime;
            const rate = Number(state.playbackState.playbackRate) || 1.0;
            const tailWallStep = tailDelta <= 5.0 ? Math.max(1.5, (tailDelta / Math.max(0.5, rate)) + 0.25) : 1.05;
            const prevUnique = StudyEngine.calculateUniqueListenedSeconds(audio.listenedIntervals || [], effectiveDuration);
            audio.listenedIntervals = StudyEngine.recordPlaybackTick(
              audio.listenedIntervals || [], audio.currentTime, finalPos, rate, tailWallStep
            );
            const newUnique = StudyEngine.calculateUniqueListenedSeconds(audio.listenedIntervals, effectiveDuration);
            if (newUnique > prevUnique) {
              recordDailyStudyDelta(state, audio.subjectId, audio.id, newUnique - prevUnique, event.emittedAtMs || Date.now());
            }
          }

          const evalRes = StudyEngine.evaluateAudioCompletion({
            duration: effectiveDuration, currentTime: finalPos, listenedIntervals: audio.listenedIntervals || [], reachedNaturalEnd: true
          });

          if (evalRes.isCompleted) {
            audio.status = 'completed';
            audio.completedAt = new Date().toISOString();
            audio.currentTime = 0;
            if (typeof StudyEngine.clearAudioInterruption === 'function') {
              StudyEngine.clearAudioInterruption(audio);
            }
          } else {
            audio.status = evalRes.status;
            audio.currentTime = finalPos;
          }

          let nextTrackId = null;
          if (state.playbackState.autoPlayNext) {
            const interQueue = Array.isArray(state.playbackState.interleavedQueueIds)
              ? state.playbackState.interleavedQueueIds
              : [];
            const interIdx = interQueue.length > 0 ? interQueue.indexOf(audio.id) : -1;
            if (interIdx !== -1) {
              let foundNext = null;
              for (let k = interIdx + 1; k < interQueue.length; k++) {
                const candidate = state.audios.find(a => a.id === interQueue[k]);
                if (candidate) {
                  foundNext = candidate;
                  break;
                }
              }
              if (foundNext) {
                nextTrackId = foundNext.id;
                state.playbackState.activeAudioId = nextTrackId;
                if (foundNext.subjectId) {
                  state.playbackState.activeSubjectId = foundNext.subjectId;
                }
                state.playbackState.currentTime = 0;
                state.playbackState.isPlaying = true;
              } else {
                state.playbackState.isPlaying = false;
              }
            } else {
              const subjectAudios = state.audios.filter(a => a.subjectId === audio.subjectId).sort((a, b) => a.order - b.order);
              const idx = subjectAudios.findIndex(a => a.id === audio.id);
              if (idx !== -1 && idx + 1 < subjectAudios.length) {
                nextTrackId = subjectAudios[idx + 1].id;
                state.playbackState.activeAudioId = nextTrackId;
                state.playbackState.currentTime = 0;
                state.playbackState.isPlaying = true;
              } else {
                state.playbackState.isPlaying = false;
              }
            }
          }

          outcome = {
            handled: true, type: 'naturalEnded', audioId: audio.id,
            isCompleted: evalRes.isCompleted, hasInternalGaps: evalRes.hasInternalGaps,
            status: audio.status, autoAdvancedToAudioId: nextTrackId
          };
        }
      } else if (event.type === 'manualSkipped') {
        const prevAudio = state.audios.find(a => a.id === event.previousAudioId);
        let recordedInterruption = null;
        if (prevAudio && prevAudio.status !== 'completed') {
          const stoppedAt = Number(event.stoppedPositionSec) || prevAudio.currentTime || 0;
          if (stoppedAt >= 1.5 && typeof StudyEngine.recordAudioInterruption === 'function') {
            recordedInterruption = StudyEngine.recordAudioInterruption(prevAudio, {
              stoppedAtSec: stoppedAt,
              reason: 'manual_skip_native',
              interruptedAt: new Date(event.emittedAtMs || Date.now()).toISOString()
            });
          } else {
            prevAudio.currentTime = stoppedAt;
            prevAudio.status = StudyEngine.evaluateAudioCompletion({
              duration: prevAudio.duration, currentTime: prevAudio.currentTime, listenedIntervals: prevAudio.listenedIntervals || [], reachedNaturalEnd: false
            }).status;
          }
        }
        if (event.nextAudioId) {
          const nextAudio = state.audios.find(a => a.id === event.nextAudioId);
          const nextResumePos = (nextAudio && typeof StudyEngine.resolveAudioResumePosition === 'function')
            ? StudyEngine.resolveAudioResumePosition(nextAudio)
            : 0;
          state.playbackState.activeAudioId = event.nextAudioId;
          if (nextAudio) state.playbackState.activeSubjectId = nextAudio.subjectId;
          state.playbackState.currentTime = nextResumePos;
        }
        outcome = { handled: true, type: 'manualSkipped', previousAudioStatus: prevAudio ? prevAudio.status : null, nextAudioId: event.nextAudioId, lastInterruption: recordedInterruption };
      } else if (event.type === 'loopJump') {
        const pos = Number(event.currentPositionSec);
        if (!isNaN(pos)) {
          state.playbackState.currentTime = pos;
          const aud = event.audioId ? state.audios.find(a => a.id === event.audioId) : null;
          if (aud) aud.currentTime = pos;
        }
        state.playbackState.updatedAt = new Date().toISOString();
        outcome = { handled: true, type: 'loopJump', audioId: event.audioId || null, currentPositionSec: state.playbackState.currentTime };
      } else if (event.type === 'sleepTimerTriggered') {
        state.playbackState.isPlaying = false;
        if (typeof event.currentPositionSec === 'number' && !isNaN(event.currentPositionSec)) {
          state.playbackState.currentTime = Number(event.currentPositionSec);
        }
        state.playbackState.nativeTimers = Object.assign({}, state.playbackState.nativeTimers || {}, {
          sleepTimer: { mode: 'off', expiresAtMs: 0 }
        });
        state.playbackState.updatedAt = new Date().toISOString();
        outcome = { handled: true, type: 'sleepTimerTriggered', audioId: event.audioId || null, isPlaying: false };
      } else if (event.type === 'pomodoroPhaseChanged') {
        const nextPhase = event.phase === 'break' ? 'break' : 'focus';
        if (nextPhase === 'break') {
          state.playbackState.isPlaying = false;
        }
        if (typeof event.currentPositionSec === 'number' && !isNaN(event.currentPositionSec)) {
          state.playbackState.currentTime = Number(event.currentPositionSec);
        }
        const prevPomo = (state.playbackState.nativeTimers && state.playbackState.nativeTimers.pomodoro) || {};
        state.playbackState.nativeTimers = Object.assign({}, state.playbackState.nativeTimers || {}, {
          pomodoro: Object.assign({}, prevPomo, {
            active: true,
            phase: nextPhase,
            phaseEndsAtMs: Number(event.phaseEndsAtMs) || 0
          })
        });
        state.playbackState.updatedAt = new Date().toISOString();
        outcome = { handled: true, type: 'pomodoroPhaseChanged', phase: nextPhase, phaseEndsAtMs: Number(event.phaseEndsAtMs) || 0, isPlaying: state.playbackState.isPlaying };
      } else if (event.type === 'audioFocusInterruption') {
        const activeId = state.playbackState.activeAudioId;
        const audio = state.audios.find(a => a.id === activeId);
        const pausedAt = Number(event.pausedAtSec) || (audio ? audio.currentTime : 0) || 0;
        if (audio) {
          audio.currentTime = pausedAt;
          if (audio.status !== 'completed') {
            audio.status = StudyEngine.evaluateAudioCompletion({
              duration: audio.duration, currentTime: pausedAt, listenedIntervals: audio.listenedIntervals || [], reachedNaturalEnd: false
            }).status;
          }
        }
        state.playbackState.isPlaying = false;
        state.playbackState.currentTime = pausedAt;
        state.playbackState.updatedAt = new Date().toISOString();
        interruptionSnapshot = {
          reason: event.interruptionState || 'AUDIO_FOCUS_LOST_CALL_OR_ALARM',
          audioId: activeId, pausedAtSec: pausedAt, timestamp: state.playbackState.updatedAt
        };
        outcome = { handled: true, type: 'audioFocusInterruption', interruptionSnapshot };
      }

      if (outcome.handled && typeof event.seqId === 'number') {
        state.playbackState.lastProcessedNativeSeqId = event.seqId;
        outcome.seqId = event.seqId;
      }

      if (outcome.handled) notifyChange();
      return outcome;
    }

    /**
     * Reconcilia o retrato instantâneo retornado por StudyAudioNative.getPlaybackSnapshot()
     * ao retornar do segundo plano, sem depender apenas dos últimos eventos recebidos.
     */
    function applyNativeSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return { applied: false };
      const hasLoadedMedia = snapshot.hasLoadedMedia !== false && (typeof snapshot.mediaItemCount !== 'number' || snapshot.mediaItemCount > 0);

      if (hasLoadedMedia && snapshot.activeAudioId) {
        const audio = state.audios.find(a => a.id === snapshot.activeAudioId);
        if (audio) {
          state.playbackState.activeAudioId = audio.id;
          state.playbackState.activeSubjectId = audio.subjectId;
          if (typeof snapshot.currentPositionSec === 'number' && !isNaN(snapshot.currentPositionSec)) {
            audio.currentTime = Number(snapshot.currentPositionSec);
            state.playbackState.currentTime = Number(snapshot.currentPositionSec);
          }
        }
      } else if (snapshot.persistedCheckpoint && snapshot.persistedCheckpoint.hasCheckpoint && snapshot.persistedCheckpoint.activeAudioId) {
        // Serviço reiniciou vazio: reconcilia com checkpoint nativo persistido sem zerar posição nem concluir áudio!
        const cp = snapshot.persistedCheckpoint;
        const cpAudio = state.audios.find(a => a.id === cp.activeAudioId);
        if (cpAudio) {
          state.playbackState.activeAudioId = cpAudio.id;
          state.playbackState.activeSubjectId = cpAudio.subjectId;
          const cpPos = Math.max(0, Number(cp.positionSec) || 0);
          if (cpPos > (Number(cpAudio.currentTime) || 0)) {
            cpAudio.currentTime = cpPos;
            state.playbackState.currentTime = cpPos;
          }
          if (typeof cp.playbackRate === 'number' && cp.playbackRate > 0) {
            state.playbackState.playbackRate = cp.playbackRate;
          }
          if (cp.repeatMode === 'none' || cp.repeatMode === 'one' || cp.repeatMode === 'all') {
            state.playbackState.repeatMode = cp.repeatMode;
          }
          if (typeof cp.autoPlayNext === 'boolean') {
            state.playbackState.autoPlayNext = cp.autoPlayNext;
          }
        }
      }

      if (typeof snapshot.isPlaying === 'boolean') {
        state.playbackState.isPlaying = hasLoadedMedia ? snapshot.isPlaying : false;
      }
      if (typeof snapshot.playbackRate === 'number' && snapshot.playbackRate > 0) {
        state.playbackState.playbackRate = snapshot.playbackRate;
      }
      if (snapshot.repeatMode === 'none' || snapshot.repeatMode === 'one' || snapshot.repeatMode === 'all') {
        state.playbackState.repeatMode = snapshot.repeatMode;
      }
      if (typeof snapshot.autoPlayNext === 'boolean') {
        state.playbackState.autoPlayNext = snapshot.autoPlayNext;
      }
      if (snapshot.loopAB || snapshot.sleepTimer || snapshot.pomodoro) {
        const prevTimers = state.playbackState.nativeTimers || {};
        state.playbackState.nativeTimers = {
          loopAB: snapshot.loopAB || prevTimers.loopAB || { audioId: null, pointASec: -1, pointBSec: -1 },
          sleepTimer: snapshot.sleepTimer || prevTimers.sleepTimer || { mode: 'off', expiresAtMs: 0 },
          pomodoro: snapshot.pomodoro || prevTimers.pomodoro || { active: false, phase: 'focus', focusMin: 25, breakMin: 5, phaseEndsAtMs: 0 }
        };
      }
      if (snapshot.nativeIntervalsByAudioJson || snapshot.nativeIntervalsByAudio) {
        let nativeMap = snapshot.nativeIntervalsByAudio || null;
        if (!nativeMap && typeof snapshot.nativeIntervalsByAudioJson === 'string') {
          try {
            nativeMap = JSON.parse(snapshot.nativeIntervalsByAudioJson);
          } catch (e) {
            nativeMap = null;
          }
        }
        if (nativeMap && typeof nativeMap === 'object') {
          Object.keys(nativeMap).forEach((audId) => {
            const entry = nativeMap[audId];
            if (!entry || !Array.isArray(entry.intervals) || entry.intervals.length === 0) return;
            const targetAudio = state.audios.find(a => a.id === audId);
            if (!targetAudio) return;
            const exoDur = Number(entry.exoDurationSec) || 0;
            const effDur = (exoDur > 0 && targetAudio.duration > 0 && Math.abs(targetAudio.duration - exoDur) <= 3.0)
              ? Math.min(targetAudio.duration, exoDur)
              : targetAudio.duration;
            const prevUnique = StudyEngine.calculateUniqueListenedSeconds(targetAudio.listenedIntervals || [], effDur);
            const combined = (Array.isArray(targetAudio.listenedIntervals) ? targetAudio.listenedIntervals : []).concat(entry.intervals);
            targetAudio.listenedIntervals = StudyEngine.mergeIntervals(combined);
            const newUnique = StudyEngine.calculateUniqueListenedSeconds(targetAudio.listenedIntervals, effDur);
            if (newUnique > prevUnique) {
              recordDailyStudyDelta(state, targetAudio.subjectId, targetAudio.id, newUnique - prevUnique, entry.updatedAtMs || Date.now());
            }
            if (targetAudio.status !== 'completed') {
              const evalCheck = StudyEngine.evaluateAudioCompletion({
                duration: effDur,
                currentTime: Math.max(Number(targetAudio.currentTime) || 0, Number(entry.lastPositionSec) || 0),
                listenedIntervals: targetAudio.listenedIntervals,
                reachedNaturalEnd: Boolean(entry.naturalEnded)
              });
              if (evalCheck.isCompleted) {
                targetAudio.status = 'completed';
                targetAudio.completedAt = new Date().toISOString();
                targetAudio.currentTime = 0;
                if (typeof StudyEngine.clearAudioInterruption === 'function') {
                  StudyEngine.clearAudioInterruption(targetAudio);
                }
              } else {
                targetAudio.status = evalCheck.status;
                if (targetAudio.lastInterruption && typeof StudyEngine.reconcileAudioInterruption === 'function') {
                  StudyEngine.reconcileAudioInterruption(targetAudio);
                }
              }
            }
          });
        }
      }
      state.playbackState.updatedAt = new Date().toISOString();
      notifyChange();
      return { applied: true, isPlaying: state.playbackState.isPlaying, activeAudioId: state.playbackState.activeAudioId, currentTime: state.playbackState.currentTime };
    }

    function resumeAfterInterruption() {
      if (!interruptionSnapshot || !interruptionSnapshot.audioId) return { resumed: false };
      const audio = state.audios.find(a => a.id === interruptionSnapshot.audioId);
      if (!audio) return { resumed: false };
      state.playbackState.activeAudioId = audio.id;
      state.playbackState.currentTime = interruptionSnapshot.pausedAtSec;
      state.playbackState.isPlaying = true;
      const resumedFrom = interruptionSnapshot.pausedAtSec;
      interruptionSnapshot = null;
      notifyChange();
      return { resumed: true, audioId: audio.id, resumedFromSec: resumedFrom, status: audio.status };
    }

    function syncQueuedNativeEvents(eventsArray, options = {}) {
      if (!Array.isArray(eventsArray)) {
        return { processedCount: 0, skippedDuplicatesCount: 0, coalescedCount: 0, compactedEventsCount: 0, droppedOverflowCount: 0, maxAckSeqId: state.playbackState.lastProcessedNativeSeqId || 0, results: [] };
      }
      const lastSeq = state.playbackState.lastProcessedNativeSeqId || 0;
      const sorted = eventsArray.slice().sort((a, b) => (Number(a && a.seqId) || 0) - (Number(b && b.seqId) || 0));
      const freshEvents = [];
      const results = [];
      let processedCount = 0;
      let skippedDuplicatesCount = 0;

      for (const ev of sorted) {
        if (ev && typeof ev.seqId === 'number' && ev.seqId <= lastSeq) {
          const dupRes = processTelemetryEvent(ev);
          results.push(dupRes);
          if (dupRes.skippedDuplicate) skippedDuplicatesCount++;
        } else {
          freshEvents.push(ev);
        }
      }

      const compacted = compactTelemetryQueue(freshEvents, options.maxQueueSize || MAX_TELEMETRY_QUEUE_SIZE);
      for (const ev of compacted.events) {
        const mergedWeight = Number(ev._mergedCount) || 1;
        const res = processTelemetryEvent(ev);
        results.push(res);
        if (res.skippedDuplicate) skippedDuplicatesCount += mergedWeight;
        else if (res.handled) processedCount += mergedWeight;
      }

      return {
        processedCount,
        skippedDuplicatesCount,
        coalescedCount: compacted.coalescedCount,
        compactedEventsCount: compacted.events.length,
        droppedOverflowCount: compacted.droppedOverflowCount,
        maxAckSeqId: state.playbackState.lastProcessedNativeSeqId || 0,
        results
      };
    }

    async function syncWithTransactionalAck({ fetchPendingEventsFn, persistStateFn, acknowledgeNativeEventsFn, fetchSnapshotFn }) {
      const pendingEvents = await fetchPendingEventsFn();
      let processedCount = 0;
      let skippedDuplicatesCount = 0;
      let maxAckSeqId = state.playbackState.lastProcessedNativeSeqId || 0;
      let ackConfirmed = true;
      let ackError = null;
      let snapshotApplied = false;

      if (Array.isArray(pendingEvents) && pendingEvents.length > 0) {
        const snapshotBeforeSync = JSON.stringify(state);
        try {
          const syncReport = syncQueuedNativeEvents(pendingEvents);
          processedCount = syncReport.processedCount;
          skippedDuplicatesCount = syncReport.skippedDuplicatesCount;
          maxAckSeqId = syncReport.maxAckSeqId;

          if (typeof persistStateFn === 'function') {
            const saveRes = await persistStateFn(state);
            if (saveRes && saveRes.ok === false) {
              throw new Error(saveRes.error || 'Falha ao persistir estado sincronizado.');
            }
          }
        } catch (err) {
          // Falha antes ou durante a persistência: reverte estado em memória integralmente
          const restored = JSON.parse(snapshotBeforeSync);
          Object.keys(state).forEach(k => { state[k] = restored[k]; });
          throw err;
        }

        // Fase 2 (ACK) somente após persistência confirmada: se o ACK falhar, NÃO reverte o progresso já salvo
        // pois lastProcessedNativeSeqId impede qualquer duplicação na próxima sincronização.
        if (typeof acknowledgeNativeEventsFn === 'function' && maxAckSeqId > 0) {
          try {
            await acknowledgeNativeEventsFn(maxAckSeqId);
          } catch (err) {
            ackConfirmed = false;
            ackError = err && err.message ? err.message : String(err);
          }
        }
      }

      if (typeof fetchSnapshotFn === 'function') {
        const snap = await fetchSnapshotFn();
        if (snap) {
          const snapRes = applyNativeSnapshot(snap);
          snapshotApplied = Boolean(snapRes && snapRes.applied);
        }
      }

      if (!ackConfirmed) {
        return {
          ok: false,
          ackConfirmed: false,
          error: ackError,
          processedCount,
          skippedDuplicatesCount,
          acknowledgedUpToSeqId: 0,
          snapshotApplied
        };
      }

      return {
        ok: true,
        ackConfirmed: true,
        processedCount,
        skippedDuplicatesCount,
        acknowledgedUpToSeqId: maxAckSeqId,
        snapshotApplied
      };
    }

    return {
      processTelemetryEvent,
      applyNativeSnapshot,
      resumeAfterInterruption,
      syncQueuedNativeEvents,
      syncWithTransactionalAck,
      getLastInterruptionSnapshot: () => interruptionSnapshot
    };
  }


  /**
   * Coordenador completo de recuperação de sessão de reprodução e retrocesso inteligente idempotente.
   */
  function createSessionRecoveryCoordinator({
    state,
    buildQueueFn,
    verifyAudioFileFn,
    nativePlugin,
    persistStateFn = null
  }) {
    const appliedSmartRewindSessionIds = new Set();

    async function recoverAndResumePlayback({
      autoPlay = true,
      applySmartRewind = true,
      smartRewindSeconds = 3,
      resumeSessionId = null
    } = {}) {
      const activeId = state && state.playbackState ? state.playbackState.activeAudioId : null;
      if (!activeId) {
        return { ok: false, errorCode: 'NO_ACTIVE_AUDIO', error: 'Nenhum áudio ativo salvo para retomar.' };
      }

      const audioObj = (state.audios || []).find(a => a.id === activeId);
      if (!audioObj) {
        return { ok: false, errorCode: 'AUDIO_NOT_FOUND', error: 'Áudio da sessão anterior não foi encontrado na biblioteca.' };
      }

      if (typeof verifyAudioFileFn === 'function') {
        const fileCheck = await verifyAudioFileFn(audioObj);
        if (!fileCheck || fileCheck.ok === false) {
          return {
            ok: false,
            errorCode: 'AUDIO_FILE_MISSING_OR_CORRUPT',
            error: (fileCheck && fileCheck.error) || ('Arquivo físico ausente ou ilegível: ' + (audioObj.nativeRelativePath || audioObj.customName))
          };
        }
      }

      if (!nativePlugin) {
        return { ok: false, errorCode: 'MEDIA_CONTROLLER_UNAVAILABLE', error: 'Plugin nativo de áudio indisponível.' };
      }

      const maxControllerRetries = Math.max(0, Number(arguments[0] && arguments[0].maxControllerRetries != null ? arguments[0].maxControllerRetries : 2));
      const retryDelayMs = Math.max(0, Number(arguments[0] && arguments[0].retryDelayMs != null ? arguments[0].retryDelayMs : 150));

      async function waitMs(ms) {
        if (ms <= 0) return;
        await new Promise(resolve => setTimeout(resolve, ms));
      }

      let snapshot = null;
      if (typeof nativePlugin.getPlaybackSnapshot === 'function') {
        let lastSnapErr = null;
        for (let attempt = 0; attempt <= maxControllerRetries; attempt++) {
          try {
            const candidate = await nativePlugin.getPlaybackSnapshot();
            if (candidate && candidate.available === false && attempt < maxControllerRetries) {
              await waitMs(retryDelayMs);
              continue;
            }
            snapshot = candidate;
            lastSnapErr = null;
            break;
          } catch (snapErr) {
            lastSnapErr = snapErr;
            if (attempt < maxControllerRetries) {
              await waitMs(retryDelayMs);
            }
          }
        }
        if (lastSnapErr) {
          return {
            ok: false,
            errorCode: 'MEDIA_CONTROLLER_UNAVAILABLE',
            error: 'Falha ao conectar ao MediaController: ' + (lastSnapErr && lastSnapErr.message ? lastSnapErr.message : String(lastSnapErr))
          };
        }
      }

      let savedPosSec = Math.max(0, Number(audioObj.currentTime || state.playbackState.currentTime || 0));
      if (
        snapshot &&
        snapshot.persistedCheckpoint &&
        snapshot.persistedCheckpoint.hasCheckpoint &&
        snapshot.persistedCheckpoint.activeAudioId === audioObj.id
      ) {
        const cpPos = Math.max(0, Number(snapshot.persistedCheckpoint.positionSec) || 0);
        if (cpPos > savedPosSec) savedPosSec = cpPos;
      }

      const playbackRate = Number(state.playbackState.playbackRate) || 1.0;
      const repeatMode = state.playbackState.repeatMode || 'none';
      const autoPlayNext = state.playbackState.autoPlayNext !== false;

      const alreadyAppliedRewind = Boolean(resumeSessionId && appliedSmartRewindSessionIds.has(resumeSessionId));
      const desiredRewindSec = (applySmartRewind && !alreadyAppliedRewind && smartRewindSeconds > 0 && savedPosSec > 0)
        ? Math.max(0, Number(smartRewindSeconds) || 0)
        : 0;

      const serviceHasActiveTrackReady = Boolean(
        snapshot &&
        snapshot.ok &&
        snapshot.hasLoadedMedia === true &&
        snapshot.activeAudioId === audioObj.id &&
        snapshot.playbackState === 'STATE_READY'
      );

      if (serviceHasActiveTrackReady) {
        const liveBasePos = typeof snapshot.currentPositionSec === 'number' && !isNaN(snapshot.currentPositionSec)
          ? Math.max(0, Number(snapshot.currentPositionSec))
          : savedPosSec;
        let confirmedPosSec = liveBasePos;
        let smartRewindApplied = false;
        let rewindSecondsApplied = 0;
        let smartRewindFallbackUsed = false;
        let smartRewindError = null;

        if (desiredRewindSec > 0 && liveBasePos > 0) {
          const targetRewindPos = Math.max(0, liveBasePos - desiredRewindSec);
          try {
            const seekRes = await nativePlugin.seekTo({ positionSec: targetRewindPos });
            confirmedPosSec = (seekRes && typeof seekRes.positionSec === 'number') ? seekRes.positionSec : targetRewindPos;
            smartRewindApplied = true;
            rewindSecondsApplied = Number(Math.max(0, liveBasePos - confirmedPosSec).toFixed(2));
            if (resumeSessionId) appliedSmartRewindSessionIds.add(resumeSessionId);
          } catch (seekErr) {
            smartRewindFallbackUsed = true;
            smartRewindError = seekErr && seekErr.message ? seekErr.message : String(seekErr);
          }
        }

        if (autoPlay) {
          const playRes = await nativePlugin.play();
          if (playRes && typeof playRes.confirmedPositionSec === 'number') {
            confirmedPosSec = playRes.confirmedPositionSec;
          }
        }

        audioObj.currentTime = confirmedPosSec;
        state.playbackState.currentTime = confirmedPosSec;
        state.playbackState.isPlaying = Boolean(autoPlay);
        state.playbackState.updatedAt = new Date().toISOString();
        if (typeof persistStateFn === 'function') await persistStateFn(state);

        return {
          ok: true,
          reconnectedExistingService: true,
          queueRebuilt: false,
          stateReady: true,
          activeAudioId: audioObj.id,
          confirmedPositionSec: confirmedPosSec,
          smartRewindApplied,
          rewindSecondsApplied,
          smartRewindFallbackUsed,
          smartRewindError,
          isPlaying: Boolean(autoPlay),
          playbackRate
        };
      }

      const queue = typeof buildQueueFn === 'function' ? buildQueueFn(audioObj) : [];
      if (!Array.isArray(queue) || queue.length === 0) {
        return { ok: false, errorCode: 'EMPTY_QUEUE', error: 'Não foi possível reconstruir a fila de reprodução.' };
      }
      const startIndex = Math.max(0, queue.findIndex(item => item.id === audioObj.id));

      let restoreRes;
      let smartRewindFallbackUsed = false;
      let smartRewindError = null;
      try {
        restoreRes = await nativePlugin.restoreSessionAndPlay({
          queue,
          startIndex,
          startPositionSec: savedPosSec,
          smartRewindSec: desiredRewindSec,
          playbackRate,
          repeatMode,
          autoPlayNext,
          autoPlay
        });
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (desiredRewindSec > 0 && !/MEDIA_CONTROLLER_UNAVAILABLE|AUDIO_FILE_MISSING_OR_CORRUPT/i.test(msg)) {
          smartRewindFallbackUsed = true;
          smartRewindError = msg;
          restoreRes = await nativePlugin.restoreSessionAndPlay({
            queue,
            startIndex,
            startPositionSec: savedPosSec,
            smartRewindSec: 0,
            playbackRate,
            repeatMode,
            autoPlayNext,
            autoPlay
          });
        } else {
          const code = /MEDIA_CONTROLLER_UNAVAILABLE/i.test(msg)
            ? 'MEDIA_CONTROLLER_UNAVAILABLE'
            : (/AUDIO_FILE_MISSING_OR_CORRUPT/i.test(msg) ? 'AUDIO_FILE_MISSING_OR_CORRUPT' : 'RESTORE_SESSION_FAILED');
          return { ok: false, errorCode: code, error: msg };
        }
      }

      if (!restoreRes || restoreRes.ok === false || restoreRes.stateReady !== true) {
        return {
          ok: false,
          errorCode: 'STATE_READY_NOT_CONFIRMED',
          error: (restoreRes && restoreRes.error) || 'ExoPlayer não confirmou STATE_READY.'
        };
      }

      const confirmedPosSec = Math.max(0, Number(restoreRes.confirmedPositionSec != null ? restoreRes.confirmedPositionSec : savedPosSec));
      const smartRewindApplied = Boolean(restoreRes.smartRewindApplied && !smartRewindFallbackUsed);
      const rewindSecondsApplied = Number(restoreRes.rewindSecondsApplied || 0);
      if (smartRewindApplied && resumeSessionId) {
        appliedSmartRewindSessionIds.add(resumeSessionId);
      }

      audioObj.currentTime = confirmedPosSec;
      state.playbackState.activeAudioId = audioObj.id;
      state.playbackState.activeSubjectId = audioObj.subjectId;
      state.playbackState.currentTime = confirmedPosSec;
      state.playbackState.isPlaying = Boolean(restoreRes.isPlaying);
      state.playbackState.playbackRate = Number(restoreRes.playbackRate) || playbackRate;
      state.playbackState.repeatMode = restoreRes.repeatMode || repeatMode;
      state.playbackState.autoPlayNext = typeof restoreRes.autoPlayNext === 'boolean' ? restoreRes.autoPlayNext : autoPlayNext;
      state.playbackState.updatedAt = new Date().toISOString();
      if (typeof persistStateFn === 'function') await persistStateFn(state);

      return {
        ok: true,
        reconnectedExistingService: false,
        queueRebuilt: true,
        queuedCount: queue.length,
        stateReady: true,
        activeAudioId: audioObj.id,
        confirmedPositionSec: confirmedPosSec,
        smartRewindApplied,
        rewindSecondsApplied,
        smartRewindFallbackUsed,
        smartRewindError,
        isPlaying: Boolean(restoreRes.isPlaying),
        playbackRate: state.playbackState.playbackRate
      };
    }

    return {
      recoverAndResumePlayback,
      hasAppliedSmartRewind: (resumeSessionId) => appliedSmartRewindSessionIds.has(resumeSessionId)
    };
  }

  return {
    PLATFORM_AUDIO_CAPABILITIES,
    MAX_TELEMETRY_QUEUE_SIZE,
    compactTelemetryQueue,
    recordDailyStudyDelta,
    createPlaybackSessionController,
    createSessionRecoveryCoordinator
  };
});