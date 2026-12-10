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
    MERGE_ADJACENCY_EPSILON_SECONDS: 0.22, // Colagem apenas para jitter normal de ticks consecutivos (<= 0.35s)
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
    const safeWallClockStep = Math.max(0.2, Number(maxWallClockStepSec) || 1.05);
    const maxAllowedAudioDelta = (safeWallClockStep * rate) + 0.15;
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

  /**
   * Calcula até qual segundo o áudio foi ouvido de forma contínua (sem lacunas)
   * até o ponto em que ocorreu a interrupção.
   */
  function computeContinuousListenedUntil(listenedIntervals, stoppedAtSec) {
    const merged = mergeIntervals(listenedIntervals);
    if (merged.length === 0) return 0;
    const stopPos = Math.max(0, Number(stoppedAtSec) || 0);
    const startTol = COMPLETION_POLICY.MAX_START_OFFSET_TOLERANCE_SECONDS;

    if (merged[0][0] <= startTol) {
      return Number(Math.max(0, merged[0][1]).toFixed(3));
    }
    for (let i = 0; i < merged.length; i++) {
      if (stopPos >= merged[i][0] - 0.5 && stopPos <= merged[i][1] + 0.5) {
        return Number(Math.max(0, merged[i][1]).toFixed(3));
      }
    }
    return Number(Math.max(0, merged[merged.length - 1][1]).toFixed(3));
  }

  /**
   * Registra independentemente o momento exato de troca/interrupção do áudio,
   * preservando currentTime e listenedIntervals e sem nunca marcar conclusão falsa.
   */
  function recordAudioInterruption(audio, opts = {}) {
    if (!audio || audio.status === 'completed') return null;
    const dur = Number(audio.duration) || 0;
    const rawPos = (opts && opts.stoppedAtSec !== undefined && opts.stoppedAtSec !== null)
      ? Number(opts.stoppedAtSec)
      : (Number(audio.currentTime) || 0);
    if (isNaN(rawPos) || rawPos < 1.5) return null;

    const safePos = dur > 0 ? Math.max(0, Math.min(dur, rawPos)) : Math.max(0, rawPos);
    const continuousUntilSec = computeContinuousListenedUntil(audio.listenedIntervals || [], safePos);
    const reason = (opts && opts.reason) ? String(opts.reason) : 'manual_skip';
    const interruptedAt = (opts && opts.interruptedAt) ? String(opts.interruptedAt) : new Date().toISOString();

    audio.currentTime = Number(safePos.toFixed(3));
    audio.lastInterruption = {
      stoppedAtSec: Number(safePos.toFixed(3)),
      continuousUntilSec: Number(continuousUntilSec.toFixed(3)),
      interruptedAt,
      reason
    };

    const evalRes = evaluateAudioCompletion({
      duration: audio.duration,
      currentTime: audio.currentTime,
      listenedIntervals: audio.listenedIntervals || [],
      reachedNaturalEnd: false
    });
    audio.status = evalRes.status;
    return audio.lastInterruption;
  }

  /**
   * Resolve o segundo exato de retomada de um áudio ainda não concluído.
   * Usa currentTime ou lastInterruption.stoppedAtSec e evita zerar para 00:00
   * quando o áudio foi interrompido muito perto do final.
   */
  function resolveAudioResumePosition(audio) {
    if (!audio || audio.status === 'completed') return 0;
    const dur = Number(audio.duration) || 0;
    const cur = Number(audio.currentTime) || 0;
    const hasManualInterruption = Boolean(audio.lastInterruption && Number(audio.lastInterruption.stoppedAtSec) > 0);
    const intrPos = hasManualInterruption ? Number(audio.lastInterruption.stoppedAtSec) : 0;
    let target = cur > 0 ? cur : intrPos;
    if (target <= 0 || isNaN(target)) return 0;
    // Alternativa A: retrocesso de segurança de 3s SOMENTE em interrupção/troca manual perto do fim (< 3s)
    // Nunca aplica em pausas normais, nunca abaixo de 0 e nunca altera lastInterruption nem currentTime.
    if (hasManualInterruption && dur > 0 && (dur - target) < 3.0) {
      target = Math.max(0, target - 3.0);
    } else if (!hasManualInterruption && dur > 0 && (dur - target) <= 0.5) {
      // Terminou no final exato com lacunas (sem concluir e sem interrupção manual):
      // evita loop infinito de término imediato direcionando para a primeira lacuna real ou 00:00
      const merged = mergeIntervals(audio.listenedIntervals || []);
      if (merged.length === 0 || merged[0][0] > COMPLETION_POLICY.MAX_START_OFFSET_TOLERANCE_SECONDS) {
        target = 0;
      } else if (merged.length > 1) {
        target = Math.max(0, merged[0][1] - 1.5);
      } else {
        target = Math.max(0, dur - 3.0);
      }
    }
    return Number(target.toFixed(3));
  }

  /**
   * Limpa o aviso de interrupção exclusivamente após confirmação de conclusão natural.
   */
  function clearAudioInterruption(audio) {
    if (audio && Object.prototype.hasOwnProperty.call(audio, 'lastInterruption')) {
      delete audio.lastInterruption;
    }
  }

  /**
   * Reconcilia lastInterruption com o progresso real atual do áudio.
   * - Se a escuta contínua já ultrapassou o ponto antigo de interrupção (+1.5s),
   *   limpa o registro obsoleto para não exibir avisos antigos como "Interrompido em 00:12".
   * - Caso contrário, mantém continuousUntilSec sempre atualizado com listenedIntervals.
   */
  function reconcileAudioInterruption(audio) {
    if (!audio || !audio.lastInterruption) return null;
    if (audio.status === 'completed') {
      clearAudioInterruption(audio);
      return null;
    }
    const intr = audio.lastInterruption;
    const stopSec = Number(intr.stoppedAtSec) || 0;
    if (stopSec <= 0) {
      clearAudioInterruption(audio);
      return null;
    }
    const prevCont = Number(intr.continuousUntilSec) || 0;
    const curSec = Number(audio.currentTime) || 0;
    const liveCont = computeContinuousListenedUntil(audio.listenedIntervals || [], Math.max(stopSec, curSec));
    const threshold = Math.max(stopSec, prevCont);
    if (liveCont > threshold + 1.5) {
      clearAudioInterruption(audio);
      return null;
    }
    if (liveCont !== prevCont) {
      intr.continuousUntilSec = Number(liveCont.toFixed(3));
    }
    return intr;
  }

  /**
   * Retorna todas as aulas ainda não concluídas que possuem registro de interrupção
   * manual (lastInterruption) ou lacunas internas detectadas em listenedIntervals.
   */
  function getInterruptedOrGappedAudios(state) {
    if (!state || !Array.isArray(state.audios)) return [];
    const subjectsById = new Map((Array.isArray(state.subjects) ? state.subjects : []).map(s => [s.id, s]));
    const results = [];
    for (const audio of state.audios) {
      if (!audio || audio.status === 'completed') continue;
      if (audio.lastInterruption) reconcileAudioInterruption(audio);
      const hasInterruption = Boolean(audio.lastInterruption && Number(audio.lastInterruption.stoppedAtSec) > 0);
      const evalRes = evaluateAudioCompletion({
        duration: audio.duration || 0,
        currentTime: audio.currentTime || 0,
        listenedIntervals: audio.listenedIntervals || [],
        reachedNaturalEnd: false
      });
      const hasGaps = Boolean(evalRes.hasInternalGaps && Array.isArray(audio.listenedIntervals) && audio.listenedIntervals.length > 0);
      if (!hasInterruption && !hasGaps) continue;

      const sub = subjectsById.get(audio.subjectId);
      results.push({
        audio,
        subjectName: sub ? sub.name : 'Matéria',
        hasInterruption,
        hasGaps,
        stoppedAtSec: hasInterruption ? Number(audio.lastInterruption.stoppedAtSec) : (Number(audio.currentTime) || 0),
        coverageRatio: evalRes.coverageRatio,
        resumePositionSec: resolveAudioResumePosition(audio)
      });
    }
    return results;
  }

  /**
   * Localiza exatamente onde está a primeira lacuna real (início, meio ou fim)
   * de um áudio ainda não concluído, permitindo ao usuário ir direto ao trecho faltante.
   */
  function getFirstGapInfo(audio) {
    if (!audio || audio.status === 'completed') return null;
    const dur = Number(audio.duration) || 0;
    const merged = mergeIntervals(audio.listenedIntervals || []);
    if (merged.length === 0) return null;
    const startTol = COMPLETION_POLICY.MAX_START_OFFSET_TOLERANCE_SECONDS;
    if (merged[0][0] > startTol) {
      return { startSec: 0, endSec: Number(merged[0][0].toFixed(3)), type: 'start' };
    }
    if (merged.length > 1) {
      return { startSec: Number(merged[0][1].toFixed(3)), endSec: Number(merged[1][0].toFixed(3)), type: 'internal' };
    }
    const endTol = COMPLETION_POLICY.MAX_TECHNICAL_TOLERANCE_SECONDS;
    if (dur > 0 && merged[0][1] < dur - endTol && (Number(audio.currentTime) || 0) >= dur - 1.0) {
      return { startSec: Number(merged[0][1].toFixed(3)), endSec: Number(dur.toFixed(3)), type: 'end' };
    }
    return null;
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
    formatListPT,
    computeContinuousListenedUntil,
    recordAudioInterruption,
    resolveAudioResumePosition,
    clearAudioInterruption,
    reconcileAudioInterruption,
    getInterruptedOrGappedAudios,
    getFirstGapInfo
  };
});
