/**
 * src/core/studyEngine.js
 * ============================================================================
 * MÓDULO 1 — MOTOR DE REGRAS DE NEGÓCIO, RASTREAMENTO DE INTERVALOS E CICLOS
 * ============================================================================
 * Responsabilidades:
 * 1. Rastreamento estrito de intervalos efetivamente reproduzidos ([início, fim]).
 * 2. Critério rigoroso de conclusão (~100% da duração do arquivo, ZERO lacunas internas):
 *    - A lista de intervalos mesclados DEVE formar um ÚNICO bloco contínuo ([start, end]),
 *      isto é, mergedIntervals.length === 1 (qualquer salto/lacuna no meio do áudio,
 *      mesmo de 1 segundo, gera dois intervalos separados e IMPEDE a conclusão).
 *    - O início do intervalo contínuo deve partir do começo do áudio (start <= 0.5s).
 *    - O fim do intervalo contínuo deve atingir o encerramento natural da faixa,
 *      admitindo tolerância técnica máxima de 1 a 2 segundos EXCLUSIVAMENTE no
 *      encerramento natural do player (reachedNaturalEnd === true).
 * 3. Proteção contra conclusão falsa: avanços manuais na barra (seek), pausas,
 *    pulos manuais de faixa ou fechamentos forçados jamais preenchem intervalos
 *    não ouvidos e jamais concluem o áudio.
 * 4. DECLARAÇÃO EXPLÍCITA DE LIMITAÇÃO FÍSICA (AUDITABILIDADE):
 *    O sistema verifica matematicamente a reprodução registrada pelo player e a
 *    cobertura integral e contínua dos intervalos de tempo do arquivo, mas NÃO
 *    consegue determinar se o usuário estava prestando atenção cognitiva ou se o
 *    áudio estava efetivamente audível no ambiente físico.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.StudyEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COMPLETION_POLICY = Object.freeze({
    MAX_TECHNICAL_TOLERANCE_SECONDS: 2.0, // Tolerância técnica máxima exclusivamente no encerramento da faixa
    DEFAULT_TECHNICAL_TOLERANCE_SECONDS: 1.5, // Tolerância padrão no encerramento natural (1.5s)
    MAX_START_OFFSET_TOLERANCE_SECONDS: 0.5, // Tolerância máxima para o primeiro frame de áudio no início (0.5s)
    MERGE_ADJACENCY_EPSILON_SECONDS: 0.12, // Colagem apenas para jitter normal de ticks consecutivos (<= 0.35s)
    VERIFICATION_LIMITATION_NOTICE:
      'O sistema verifica a reprodução registrada pelo player e a cobertura integral e sem lacunas internas dos intervalos de tempo do arquivo (com tolerância técnica máxima de 1 a 2 segundos exclusivamente no encerramento natural), mas não consegue determinar se você estava prestando atenção ou se o áudio estava efetivamente audível para você.'
  });

  const DAYS_OF_WEEK = Object.freeze([
    { id: 0, key: 'domingo', label: 'Domingo', short: 'Dom' },
    { id: 1, key: 'segunda', label: 'Segunda-feira', short: 'Seg' },
    { id: 2, key: 'terca', label: 'Terça-feira', short: 'Ter' },
    { id: 3, key: 'quarta', label: 'Quarta-feira', short: 'Qua' },
    { id: 4, key: 'quinta', label: 'Quinta-feira', short: 'Qui' },
    { id: 5, key: 'sexta', label: 'Sexta-feira', short: 'Sex' },
    { id: 6, key: 'sabado', label: 'Sábado', short: 'Sáb' }
  ]);

  /**
   * Mescla intervalos numéricos [inicio, fim] válidos que se sobrepõem ou são imediatamente adjacentes.
   * Lacunas maiores que MERGE_ADJACENCY_EPSILON_SECONDS (0.35s) permanecem como intervalos separados,
   * permitindo detectar qualquer trecho pulado no meio do áudio.
   */
  function mergeIntervals(intervals) {
    if (!Array.isArray(intervals) || intervals.length === 0) return [];
    const valid = intervals
      .filter(i => Array.isArray(i) && i.length === 2 && !isNaN(i[0]) && !isNaN(i[1]) && Number(i[1]) > Number(i[0]))
      .map(i => [Math.max(0, Number(i[0])), Number(i[1])])
      .sort((a, b) => a[0] - b[0]);

    if (valid.length === 0) return [];
    const merged = [[valid[0][0], valid[0][1]]];

    for (let i = 1; i < valid.length; i++) {
      const prev = merged[merged.length - 1];
      const curr = valid[i];
      if (curr[0] <= prev[1] + COMPLETION_POLICY.MERGE_ADJACENCY_EPSILON_SECONDS) {
        prev[1] = Math.max(prev[1], curr[1]);
      } else {
        merged.push([curr[0], curr[1]]);
      }
    }
    return merged;
  }

  /**
   * Calcula o total exato de segundos únicos reproduzidos dentro da duração do áudio.
   */
  function calculateUniqueListenedSeconds(intervals, duration) {
    const merged = mergeIntervals(intervals);
    const maxDur = Number(duration) > 0 ? Number(duration) : Infinity;
    let total = 0;
    for (const [start, end] of merged) {
      const clampedStart = Math.min(start, maxDur);
      const clampedEnd = Math.min(end, maxDur);
      if (clampedEnd > clampedStart) {
        total += (clampedEnd - clampedStart);
      }
    }
    return Number(total.toFixed(3));
  }

  /**
   * Registra um tick contínuo de reprodução emitido pelo player.
   * Qualquer salto maior que o passo do relógio multiplicado pela velocidade é descartado.
   */
  function recordPlaybackTick(intervals, startSec, endSec, playbackRate = 1.0, maxWallClockStepSec = 1.05) {
    const s = Number(startSec);
    const e = Number(endSec);
    if (isNaN(s) || isNaN(e) || e <= s || s < 0) {
      return mergeIntervals(intervals);
    }
    const rate = Math.max(0.5, Math.min(4.0, Number(playbackRate) || 1.0));
    const maxAllowedAudioDelta = (maxWallClockStepSec * rate) + 0.15;
    const delta = e - s;

    // Salto manual na barra de progresso (seek) detectado: não preenche o intervalo pulado!
    if (delta > maxAllowedAudioDelta) {
      return mergeIntervals(intervals);
    }

    const updated = Array.isArray(intervals) ? intervals.slice() : [];
    updated.push([s, e]);
    return mergeIntervals(updated);
  }

  /**
   * Avalia com rigor se o áudio cumpriu os requisitos de reprodução integral (~100%):
   * 1. reachedNaturalEnd === true (o áudio terminou naturalmente no player).
   * 2. ZERO LACUNAS INTERNAS: mergedIntervals.length === 1. Se houver qualquer buraco não ouvido
   *    no meio do áudio (mesmo de ~1s), haverá 2 ou mais intervalos desconectados e a conclusão será NEGADA.
   * 3. Início desde o princípio da faixa: mergedIntervals[0][0] <= MAX_START_OFFSET_TOLERANCE_SECONDS (0.5s).
   * 4. Término natural no final da faixa: mergedIntervals[0][1] >= duration - clampedEndTolerance,
   *    onde clampedEndTolerance existe EXCLUSIVAMENTE para diferenças técnicas de encerramento do player (máx 1 a 2s).
   */
  function evaluateAudioCompletion({
    duration,
    currentTime,
    listenedIntervals,
    reachedNaturalEnd = false,
    technicalToleranceSec = COMPLETION_POLICY.DEFAULT_TECHNICAL_TOLERANCE_SECONDS
  }) {
    const dur = Number(duration);
    if (!dur || dur <= 0 || isNaN(dur)) {
      return {
        isCompleted: false,
        hasInternalGaps: false,
        contiguousIntervalsCount: 0,
        coverageRatio: 0,
        uniqueSeconds: 0,
        requiredSeconds: 0,
        missingSeconds: 0,
        reachedNaturalEnd: false,
        status: 'pending',
        limitationNotice: COMPLETION_POLICY.VERIFICATION_LIMITATION_NOTICE
      };
    }

    const clampedEndTolerance = Math.min(
      COMPLETION_POLICY.MAX_TECHNICAL_TOLERANCE_SECONDS,
      Math.max(0.2, Number(technicalToleranceSec) || COMPLETION_POLICY.DEFAULT_TECHNICAL_TOLERANCE_SECONDS),
      dur * 0.1
    );

    const merged = mergeIntervals(listenedIntervals);
    const uniqueSeconds = calculateUniqueListenedSeconds(merged, dur);
    const startTolerance = Math.min(COMPLETION_POLICY.MAX_START_OFFSET_TOLERANCE_SECONDS, dur * 0.05);

    // Verifica se há lacunas internas (mais de 1 bloco significa que algum trecho intermediário foi pulado)
    const hasInternalGaps = merged.length > 1;
    const startedFromBeginning = merged.length === 1 && merged[0][0] <= startTolerance;
    const reachedContiguousEnd = merged.length === 1 && merged[0][1] >= (dur - clampedEndTolerance);
    const cursorAtEnd = Number(currentTime) >= (dur - clampedEndTolerance);

    const requiredSeconds = Number(Math.max(0.1, dur - clampedEndTolerance).toFixed(3));
    const coverageRatio = Math.min(100, Number(((uniqueSeconds / dur) * 100).toFixed(2)));
    const missingSeconds = Number(Math.max(0, dur - uniqueSeconds).toFixed(3));

    const isCompleted = Boolean(
      reachedNaturalEnd &&
      cursorAtEnd &&
      !hasInternalGaps &&
      startedFromBeginning &&
      reachedContiguousEnd &&
      uniqueSeconds >= requiredSeconds
    );

    let status = 'pending';
    if (isCompleted) {
      status = 'completed';
    } else if (uniqueSeconds > 0.1 || Number(currentTime) > 0.1) {
      status = 'in_progress';
    }

    return {
      isCompleted,
      hasInternalGaps,
      contiguousIntervalsCount: merged.length,
      startedFromBeginning,
      reachedContiguousEnd,
      coverageRatio,
      uniqueSeconds,
      requiredSeconds,
      missingSeconds,
      technicalToleranceAppliedSec: Number(clampedEndTolerance.toFixed(2)),
      reachedNaturalEnd: Boolean(reachedNaturalEnd),
      cursorAtEnd,
      status,
      limitationNotice: COMPLETION_POLICY.VERIFICATION_LIMITATION_NOTICE
    };
  }

  function computeAudioSignature(fileMeta) {
    const origName = String(fileMeta.originalFileName || fileMeta.name || '').trim().toLowerCase();
    const size = Number(fileMeta.fileSize || fileMeta.size || 0);
    const duration = Math.round(Number(fileMeta.duration || 0));
    return `${origName}::${size}::${duration}`;
  }

  function createInitialState() {
    return {
      version: '2.0.0',
      subjects: [],
      audios: [],
      cycleHistory: [],
      routine: {
        0: [],
        1: [],
        2: [],
        3: [],
        4: [],
        5: [],
        6: []
      },
      studyLogs: [],
      playbackState: {
        activeSubjectId: null,
        activeAudioId: null,
        currentTime: 0,
        playbackRate: 1.0,
        repeatMode: 'none',
        autoPlayNext: true,
        isPlaying: false,
        updatedAt: null
      },
      settings: {
        theme: 'dark',
        notificationsEnabled: true,
        dailyReminderTime: '08:00'
      }
    };
  }

  function getSubjectProgress(state, subjectId) {
    const subject = state.subjects.find(s => s.id === subjectId);
    const subjectAudios = state.audios
      .filter(a => a.subjectId === subjectId)
      .sort((a, b) => a.order - b.order);

    const total = subjectAudios.length;
    const completed = subjectAudios.filter(a => a.status === 'completed').length;
    const inProgress = subjectAudios.filter(a => a.status === 'in_progress').length;
    const pending = total - completed;
    const notStarted = subjectAudios.filter(a => a.status === 'pending').length;
    const percentage = total > 0 ? Math.round((completed / total) * 100) : 0;

    let statusLabel = 'Sem áudios';
    let statusCode = 'empty';
    if (total > 0) {
      if (completed === total) {
        statusLabel = 'Concluída';
        statusCode = 'completed';
      } else if (completed > 0 || inProgress > 0) {
        statusLabel = 'Em andamento';
        statusCode = 'in_progress';
      } else {
        statusLabel = 'Pendente';
        statusCode = 'pending';
      }
    }

    const totalDuration = subjectAudios.reduce((acc, a) => acc + (Number(a.duration) || 0), 0);
    const listenedDuration = subjectAudios.reduce(
      (acc, a) => acc + calculateUniqueListenedSeconds(a.listenedIntervals || [], a.duration),
      0
    );

    const completedCyclesCount = state.cycleHistory.filter(c => c.subjectId === subjectId).length;
    const canStartNewCycle = total > 0 && completed === total;

    return {
      subjectId,
      subjectName: subject ? subject.name : '',
      subjectColor: subject ? (subject.color || '#10b981') : '#10b981',
      currentCycleNumber: subject ? (subject.currentCycleNumber || 1) : 1,
      cycleStartedAt: subject ? subject.cycleStartedAt : null,
      total,
      completed,
      inProgress,
      pending,
      notStarted,
      percentage,
      statusLabel,
      statusCode,
      totalDuration: Number(totalDuration.toFixed(2)),
      listenedDuration: Number(listenedDuration.toFixed(2)),
      completedCyclesCount,
      canStartNewCycle,
      completionAlertMessage: canStartNewCycle && subject
        ? `Parabéns! Você concluiu todos os áudios de ${subject.name}. Um novo ciclo de revisão está disponível!`
        : null,
      audios: subjectAudios
    };
  }

  function findLatestCompletedAt(audios) {
    let latest = null;
    for (const a of audios) {
      if (a.completedAt && (!latest || a.completedAt > latest)) {
        latest = a.completedAt;
      }
    }
    return latest;
  }

  function startNewSubjectCycle(state, subjectId, confirmedByUser = false, nowISO = new Date().toISOString()) {
    if (!confirmedByUser) {
      return {
        ok: false,
        error: 'A confirmação explícita do usuário é obrigatória para iniciar um novo ciclo.'
      };
    }
    const progress = getSubjectProgress(state, subjectId);
    if (progress.total === 0) {
      return { ok: false, error: 'A matéria não possui áudios cadastrados.' };
    }
    if (!progress.canStartNewCycle) {
      return {
        ok: false,
        error: `Não é possível iniciar novo ciclo em ${progress.subjectName}: ainda há ${progress.pending} áudio(s) não concluído(s).`
      };
    }

    const subject = state.subjects.find(s => s.id === subjectId);
    if (!subject) {
      return { ok: false, error: 'Matéria não encontrada.' };
    }

    const completedCycleRecord = {
      id: 'cycle_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      subjectId: subject.id,
      subjectName: subject.name,
      cycleNumber: subject.currentCycleNumber || 1,
      startedAt: subject.cycleStartedAt || subject.createdAt || nowISO,
      completedAt: findLatestCompletedAt(progress.audios) || nowISO,
      resetConfirmedAt: nowISO,
      audiosCount: progress.total,
      totalDurationSeconds: Math.round(progress.totalDuration)
    };

    state.cycleHistory.push(completedCycleRecord);

    state.audios.forEach(audio => {
      if (audio.subjectId === subjectId) {
        audio.status = 'pending';
        audio.currentTime = 0;
        audio.listenedIntervals = [];
        audio.completedAt = null;
      }
    });

    subject.currentCycleNumber = (subject.currentCycleNumber || 1) + 1;
    subject.cycleStartedAt = nowISO;

    return {
      ok: true,
      completedCycleRecord,
      newCycleNumber: subject.currentCycleNumber
    };
  }

  function recoverAfterUnexpectedStop(state) {
    if (!state || !state.playbackState || !state.playbackState.activeAudioId) {
      return { recovered: false, audio: null, resumePositionSec: 0 };
    }
    const activeAudio = state.audios.find(a => a.id === state.playbackState.activeAudioId);
    if (!activeAudio) {
      state.playbackState.isPlaying = false;
      return { recovered: false, audio: null, resumePositionSec: 0 };
    }

    if (activeAudio.status !== 'completed') {
      const check = evaluateAudioCompletion({
        duration: activeAudio.duration,
        currentTime: activeAudio.currentTime || state.playbackState.currentTime || 0,
        listenedIntervals: activeAudio.listenedIntervals || [],
        reachedNaturalEnd: false
      });
      activeAudio.status = check.status;
    }

    const savedPos = Number(activeAudio.currentTime || state.playbackState.currentTime || 0);
    const safeResumePos = Math.max(0, Math.min(savedPos, Math.max(0, (activeAudio.duration || 0) - 0.5)));

    state.playbackState.isPlaying = false;
    state.playbackState.currentTime = safeResumePos;
    activeAudio.currentTime = safeResumePos;

    return {
      recovered: true,
      audioId: activeAudio.id,
      subjectId: activeAudio.subjectId,
      customName: activeAudio.customName,
      status: activeAudio.status,
      resumePositionSec: safeResumePos,
      uniqueListenedSeconds: calculateUniqueListenedSeconds(activeAudio.listenedIntervals || [], activeAudio.duration)
    };
  }

  function getLocalDateISO(dateObj = new Date()) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatListPT(items) {
    if (!items || items.length === 0) return '';
    if (items.length === 1) return items[0];
    if (items.length === 2) return `${items[0]} e ${items[1]}`;
    return items.slice(0, -1).join(', ') + ' e ' + items[items.length - 1];
  }

  function getTodayStudyOverview(state, referenceDate = new Date(), forcedDayOfWeek = null) {
    const dayOfWeek = forcedDayOfWeek !== null ? Number(forcedDayOfWeek) : referenceDate.getDay();
    const dayMeta = DAYS_OF_WEEK.find(d => d.id === dayOfWeek) || DAYS_OF_WEEK[0];
    const hour = referenceDate.getHours();
    const greeting = hour < 12 ? 'Bom dia' : hour < 18 ? 'Boa tarde' : 'Boa noite';

    const todayScheduledIds = (state.routine && Array.isArray(state.routine[dayOfWeek]))
      ? state.routine[dayOfWeek]
      : [];

    const todaySubjects = todayScheduledIds
      .map(id => state.subjects.find(s => s.id === id))
      .filter(Boolean)
      .map(s => getSubjectProgress(state, s.id));

    const todayCompleted = todaySubjects.filter(s => s.statusCode === 'completed');
    const todayPending = todaySubjects.filter(s => s.statusCode !== 'completed');

    const previousPendingMap = new Map();
    for (let offset = 1; offset <= 6; offset++) {
      const prevDay = (dayOfWeek - offset + 7) % 7;
      const prevDayMeta = DAYS_OF_WEEK.find(d => d.id === prevDay);
      const prevIds = (state.routine && Array.isArray(state.routine[prevDay])) ? state.routine[prevDay] : [];
      for (const sid of prevIds) {
        if (todayScheduledIds.includes(sid)) continue;
        const prog = getSubjectProgress(state, sid);
        if (prog.total > 0 && prog.statusCode !== 'completed') {
          if (!previousPendingMap.has(sid)) {
            previousPendingMap.set(sid, {
              ...prog,
              scheduledDays: [prevDayMeta.label]
            });
          } else {
            const entry = previousPendingMap.get(sid);
            if (!entry.scheduledDays.includes(prevDayMeta.label)) {
              entry.scheduledDays.push(prevDayMeta.label);
            }
          }
        }
      }
    }

    const previousPendingSubjects = Array.from(previousPendingMap.values());

    let summaryMessage = '';
    let statusBannerType = 'info';

    if (todaySubjects.length === 0) {
      summaryMessage = `Hoje é ${dayMeta.label.toLowerCase()} e você não tem matérias fixas programadas para hoje.`;
      statusBannerType = 'rest';
    } else if (todayPending.length === 0) {
      summaryMessage = 'Você concluiu todas as matérias programadas para hoje. Parabéns!';
      statusBannerType = 'success';
    } else if (todayCompleted.length === 0) {
      const names = formatListPT(todaySubjects.map(s => s.subjectName));
      const countLabel = todaySubjects.length === 1 ? 'uma matéria programada' : `${todaySubjects.length} matérias programadas`;
      summaryMessage = `Você tem ${countLabel} para hoje: ${names}.`;
      statusBannerType = 'pending';
    } else {
      const doneNames = formatListPT(todayCompleted.map(s => s.subjectName));
      const leftNames = formatListPT(todayPending.map(s => s.subjectName));
      const faltaVerb = todayPending.length === 1 ? 'Ainda falta' : 'Ainda faltam';
      summaryMessage = `Você já concluiu ${doneNames}. ${faltaVerb} ${leftNames}.`;
      statusBannerType = 'partial';
    }

    return {
      greeting,
      dayOfWeek,
      dayLabel: dayMeta.label,
      todaySubjects,
      todayCompleted,
      todayPending,
      previousPendingSubjects,
      summaryMessage,
      statusBannerType
    };
  }

  return {
    COMPLETION_POLICY,
    DAYS_OF_WEEK,
    mergeIntervals,
    calculateUniqueListenedSeconds,
    recordPlaybackTick,
    evaluateAudioCompletion,
    computeAudioSignature,
    createInitialState,
    getSubjectProgress,
    startNewSubjectCycle,
    recoverAfterUnexpectedStop,
    getTodayStudyOverview,
    getLocalDateISO,
    formatListPT
  };
});
