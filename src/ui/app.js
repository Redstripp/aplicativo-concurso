/* =========================================================================
       INTEGRAÇÃO REAL COM OS MÓDULOS OFICIAIS (src/core, src/storage, src/audio)
       Zero duplicação de regras de negócio: consome StudyEngine, LocalDB,
       ZipArchive, BackupManager, AudioPlayerController e HardwareTestProtocol.
       ========================================================================= */
    let sessionController = null;

    function isNativeAudioActive() {
      return Boolean(
        typeof window !== 'undefined' &&
        window.Capacitor &&
        typeof window.Capacitor.isNativePlatform === 'function' &&
        window.Capacitor.isNativePlatform() &&
        window.Capacitor.Plugins &&
        window.Capacitor.Plugins.StudyAudioNative
      );
    }

    function getNativeAudioPlugin() {
      return isNativeAudioActive() ? window.Capacitor.Plugins.StudyAudioNative : null;
    }

    function getActiveCurrentTimeSec() {
      if (isNativeAudioActive()) {
        return Number(appState.playbackState.currentTime || 0);
      }
      return Number(audioEl.currentTime || 0);
    }

    async function getLiveActivePositionSec() {
      if (isNativeAudioActive()) {
        const plugin = getNativeAudioPlugin();
        if (plugin && typeof plugin.getPlaybackSnapshot === 'function') {
          try {
            const snap = await plugin.getPlaybackSnapshot();
            if (snap && snap.ok && typeof snap.currentPositionSec === 'number' && !isNaN(snap.currentPositionSec)) {
              appState.playbackState.currentTime = snap.currentPositionSec;
              return Number(snap.currentPositionSec);
            }
          } catch (e) {
            console.warn('Aviso ao consultar posição ao vivo do ExoPlayer:', e && e.message ? e.message : e);
          }
        }
        return Number(appState.playbackState.currentTime || 0);
      }
      return Number(audioEl.currentTime || 0);
    }

    async function pauseActivePlayer() {
      if (isNativeAudioActive()) {
        const plugin = getNativeAudioPlugin();
        try {
          await plugin.pause();
          appState.playbackState.isPlaying = false;
          lastPausedTimestampMs = Date.now();
          await persistAppState();
          renderPlayerUI();
        } catch (err) {
          console.warn("Erro ao pausar player nativo:", err && err.message ? err.message : err);
          showToast("Erro ao pausar player nativo: " + (err && err.message ? err.message : String(err)), "error");
        }
        return;
      }
      audioEl.pause();
    }

    async function seekActivePlayerTo(targetSec) {
      const safeSec = Math.max(0, Number(targetSec) || 0);
      lastAudioTickTime = safeSec;
      appState.playbackState.currentTime = safeSec;
      if (isNativeAudioActive()) {
        try {
          await getNativeAudioPlugin().seekTo({ positionSec: safeSec });
        } catch (err) {
          console.warn("Erro ao posicionar player nativo:", err && err.message ? err.message : err);
          showToast("Erro ao posicionar player nativo: " + (err && err.message ? err.message : String(err)), "error");
        }
      } else {
        audioEl.currentTime = safeSec;
      }
      renderPlayerUI();
    }

    function ensureSessionController() {
      if (!sessionController) {
        sessionController = AudioPlayerController.createPlaybackSessionController({
          state: appState,
          onStateMutated: () => {}
        });
      }
      return sessionController;
    }

    /* =========================================================================
       PROCESSAMENTO DE IMAGENS DE CAPA (REDIMENSIONAMENTO LOCAL 400x400)
       ========================================================================= */
    function processCoverImageFile(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = function (ev) {
          const img = new Image();
          img.onload = function () {
            const size = 360;
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            // Crop quadrado centralizado estilo capa do Spotify
            const minSide = Math.min(img.width, img.height);
            const sx = (img.width - minSide) / 2;
            const sy = (img.height - minSide) / 2;
            ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
            resolve(canvas.toDataURL('image/jpeg', 0.82));
          };
          img.onerror = () => reject(new Error('Imagem inválida.'));
          img.src = ev.target.result;
        };
        reader.onerror = () => reject(new Error('Falha ao ler arquivo de imagem.'));
        reader.readAsDataURL(file);
      });
    }

    function sanitizeColor(color, fallback = '#71717a') {
      const c = String(color || '').trim();
      return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c) ? c : fallback;
    }

    function sanitizeCoverDataUrl(url) {
      if (typeof url !== 'string') return null;
      const trimmed = url.trim();
      if (/^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
        return trimmed;
      }
      return null;
    }

    function getCoverHtml(coverImage, color, titleText) {
      const safeCover = sanitizeCoverDataUrl(coverImage);
      if (safeCover) {
        return `<img class="album-cover-img" src="${escapeHtml(safeCover)}" alt="Capa">`;
      }
      const safeColor = sanitizeColor(color, '#71717a');
      const initials = String(titleText || 'M').trim().slice(0, 2).toUpperCase();
      return `<div class="album-cover-fallback" style="background: linear-gradient(135deg, ${safeColor}, #111827);">${escapeHtml(initials)}</div>`;
    }

    /* =========================================================================
       CONTROLADOR PRINCIPAL DA INTERFACE
       ========================================================================= */
    let appState = StudyEngine.createInitialState();
    let activeTab = 'inicio';
    let selectedLibrarySubjectId = null;
    let simulatedDaySelection = 'realtime';
    let pendingImportFiles = [];
    let pendingNewSubjectCover = null;
    let coverPickerTarget = null; // { type: 'subject' | 'audio', id: string }
    let currentObjectUrl = null;
    let lastAudioTickTime = null;
    let isUserSeekingSlider = false;
    let libraryDifficultyFilter = 'all'; // 'all' | 'critico' | 'atencao' | 'dominado'
    let loopPointA = null;
    let loopPointB = null;
    let sleepTimerMode = 'off'; // 'off' | '15' | '30' | '45' | 'end_track'
    let sleepTimerExpiresAtMs = null;
    let sleepTimerIntervalId = null;
    let lastPausedTimestampMs = null;
    let currentResumeSessionId = 'resume_boot_' + Date.now();
    let sessionRecoveryCoordinator = null;
    let interleavedQueueIds = null;
 if (appState && appState.playbackState) appState.playbackState.interleavedQueueIds = null; // Array de audioIds quando o Modo Revisão Intercalada está ativo
    let pendingRecallAudioId = null;
    let selectedRecallScore = 2;
    let pomoState = { active: false, phase: 'focus', focusMin: 25, breakMin: 5, phaseEndsAtMs: null, intervalId: null };

    const audioEl = document.getElementById('hiddenHtmlAudio');

    function showToast(message, type = 'success') {
      const container = document.getElementById('toastContainer');
      const el = document.createElement('div');
      const bgMap = { success: '#71717a', warning: '#f59e0b', error: '#ef4444', info: '#334155' };
      el.className = 'toast-item';
      el.style.background = bgMap[type] || bgMap.info;
      if (type === 'success' || type === 'warning') el.style.color = '#000000';
      el.textContent = message;
      container.appendChild(el);
      setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 250); }, 3800);
    }

    function openCustomDialog({ title, message, showInput = false, defaultValue = '', confirmText = 'Confirmar', isDanger = false }) {
      return new Promise((resolve) => {
        const modal = document.getElementById('customDialogModal');
        document.getElementById('customDialogTitle').textContent = title;
        document.getElementById('customDialogMessage').textContent = message;
        const inputWrap = document.getElementById('customDialogInputWrapper');
        const inputEl = document.getElementById('customDialogInput');
        const btnCancel = document.getElementById('btnCustomDialogCancel');
        const btnConfirm = document.getElementById('btnCustomDialogConfirm');
        btnConfirm.textContent = confirmText;
        btnConfirm.className = isDanger ? 'btn-danger' : 'btn-primary';
        if (showInput) {
          inputWrap.classList.remove('hidden');
          inputEl.value = defaultValue;
          setTimeout(() => inputEl.focus(), 50);
        } else {
          inputWrap.classList.add('hidden');
        }
        modal.classList.remove('hidden');
        function cleanup(res) { modal.classList.add('hidden'); btnCancel.onclick = null; btnConfirm.onclick = null; resolve(res); }
        btnCancel.onclick = () => cleanup({ confirmed: false, value: null });
        btnConfirm.onclick = () => cleanup({ confirmed: true, value: showInput ? inputEl.value.trim() : true });
      });
    }

    // Delegados ao módulo dedicado src/ui/uiFormatters.js (Bloco 4 — modularização gradual)
    const formatSecondsMMSS = (sec) => UIFormatters.formatSecondsMMSS(sec);
    const formatDurationHuman = (sec) => UIFormatters.formatDurationHuman(sec);
    function escapeHtml(str) {
      if (typeof UIFormatters !== 'undefined') return UIFormatters.escapeHtml(str);
      return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    const getLocalDateISO = (dateObj = new Date()) => UIFormatters.getLocalDateISO(dateObj);

    async function computeContentSha256(arrayBuffer) {
      if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
        const hashBuf = await crypto.subtle.digest('SHA-256', arrayBuffer);
        return Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
      }
      // Fallback determinístico FNV-1a estendido apenas em contextos sem WebCrypto
      const bytes = new Uint8Array(arrayBuffer);
      let h1 = 0x811c9dc5, h2 = 0x01000193;
      for (let i = 0; i < bytes.length; i++) {
        h1 ^= bytes[i]; h1 = Math.imul(h1, 0x01000193);
        h2 ^= bytes[bytes.length - 1 - i]; h2 = Math.imul(h2, 0x01000193);
      }
      return 'fnv_' + (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + '_' + bytes.length;
    }

    function formatDateBR(isoStr) {
      if (!isoStr) return '—';
      try {
        const d = new Date(isoStr);
        return isNaN(d.getTime()) ? isoStr : d.toLocaleDateString('pt-BR');
      } catch (e) { return isoStr; }
    }

    function applyTheme(theme) {
      appState.settings.theme = theme === 'light' ? 'light' : 'dark';
      document.documentElement.classList.toggle('dark', appState.settings.theme === 'dark');
    }

    async function persistAppState() {
      const res = await LocalDB.saveState(appState);
      if (res && res.ok === false) {
        showToast('ALERTA CRÍTICO: Não foi possível salvar seu progresso no armazenamento local! Verifique espaço livre no aparelho.', 'error');
      }
      return res;
    }

    const TAB_FIRST_VISIT_GUIDES = {
      inicio: {
        title: 'Bem-vindo à aba Início — Seu Painel de Missão Diária',
        text: 'Aqui o aplicativo identifica automaticamente o dia da semana e mostra suas matérias programadas para hoje, a contagem regressiva até a sua prova com a meta diária de minutos, suas Revisões Espaçadas científicas (24h, 7d e 30d), o card "Continuar de onde parou" e as pendências de dias anteriores (que nunca são apagadas). Você também pode iniciar o modo Revisão Intercalada.'
      },
      biblioteca: {
        title: 'Bem-vindo à Minha Biblioteca — Suas Playlists de Estudo',
        text: 'Nesta aba você cria suas matérias com imagens de capa personalizadas, importa seus áudios da pasta Downloads (com cópia privada offline e bloqueio de duplicatas), renomeia e reordena faixas, usa a Busca Global instantânea, classifica áudios como Crítico/Atenção/Dominado e gerencia os ciclos independentes de cada disciplina.'
      },
      rotina: {
        title: 'Bem-vindo à Minha Rotina — Grade Semanal Recorrente',
        text: 'Organize aqui quais matérias estudará de segunda a domingo. Você pode colocar quantas matérias quiser em cada dia, repetir a mesma matéria em vários dias ou deixar dias livres para descanso. O calendário organiza sua semana sem jamais reiniciar ou apagar seu progresso real.'
      },
      desempenho: {
        title: 'Bem-vindo ao Meu Desempenho — Evolução Real',
        text: 'Acompanhe o total de áudios concluídos, pendentes, tempo efetivamente reproduzido (descontando pausas e saltos manuais), gráficos 100% offline por matéria e por semana/mês, além do histórico permanente de ciclos concluídos e dos dias em que você estudou.'
      },
      configuracoes: {
        title: 'Bem-vindo aos Ajustes — Backup, Resumos e Homologação',
        text: 'Configure tema claro/escuro, notificações, Retrocesso Inteligente (-3s) e Recordação Ativa (Active Recall). Aqui você também exporta seu Caderno de Resumo (.TXT), faz Backup/Restauração completa (.ZIP), consulta a ficha Sobre o aplicativo (assinatura E.C.S.) e acompanha os 8 testes práticos no celular.'
      }
    };

    function renderTabGuide(tabName) {
      const box = document.getElementById(`guide-${tabName}`);
      if (!box) return;
      if (!appState.seenTabGuides) appState.seenTabGuides = {};
      if (appState.seenTabGuides[tabName]) {
        box.classList.add('hidden');
        return;
      }
      const info = TAB_FIRST_VISIT_GUIDES[tabName];
      if (!info) return;
      box.classList.remove('hidden');
      box.innerHTML = `
        <div class="tab-guide-title">
          <span>★ ${escapeHtml(info.title)}</span>
          <button type="button" data-dismiss-guide="${tabName}" class="btn-primary" style="padding:4px 10px; font-size:10px;">Entendi, não mostrar novamente</button>
        </div>
        <p class="tab-guide-body">${escapeHtml(info.text)}</p>
      `;
      box.querySelector(`[data-dismiss-guide="${tabName}"]`).onclick = async () => {
        appState.seenTabGuides[tabName] = true;
        await persistAppState();
        box.classList.add('hidden');
      };
    }

    function switchTab(tabName) {
      activeTab = tabName;
      ['inicio', 'biblioteca', 'rotina', 'desempenho', 'configuracoes'].forEach(t => {
        const sec = document.getElementById(`tab-${t}`);
        if (sec) sec.classList.toggle('hidden', t !== tabName);
      });
      document.querySelectorAll('.nav-tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-nav-tab') === tabName);
      });
      renderTabGuide(tabName);
      renderAll();
    }

    function renderAll() {
      renderHomeTab();
      renderLibraryTab();
      renderRoutineTab();
      if (activeTab === 'desempenho') renderPerformanceTab();
      if (activeTab === 'configuracoes') renderSettingsAndHardwareTab();
      renderPlayerUI();
    }

    /* ==================== ABA 1: INÍCIO ==================== */
    function renderHomeTab() {
      const forcedDay = simulatedDaySelection === 'realtime' ? null : Number(simulatedDaySelection);
      const overview = StudyEngine.getTodayStudyOverview(appState, new Date(), forcedDay);

      document.getElementById('homeCurrentDateBadge').textContent =
        simulatedDaySelection === 'realtime' ? `HOJE • ${overview.dayLabel.toUpperCase()}` : `VISUALIZANDO • ${overview.dayLabel.toUpperCase()}`;
      document.getElementById('homeGreetingTitle').textContent = `${overview.greeting}! Hoje é ${overview.dayLabel.toLowerCase()}.`;
      document.getElementById('homeTrackingMessage').textContent = overview.summaryMessage;

      const totalAudios = appState.audios.length;
      const totalDone = appState.audios.filter(a => a.status === 'completed').length;
      document.getElementById('homeStatTodaySubjects').textContent = String(overview.todaySubjects.length);
      document.getElementById('homeStatTodayDone').textContent = `${overview.todayCompleted.length} / ${overview.todaySubjects.length}`;
      document.getElementById('homeStatTotalAudiosDone').textContent = `${totalDone} / ${totalAudios}`;
      document.getElementById('homeStatTotalCycles').textContent = String(appState.cycleHistory.length);

      const resumeCard = document.getElementById('homeResumeCard');
      const lastAudio = appState.audios.find(a => a.id === appState.playbackState.activeAudioId);
      if (lastAudio) {
        const sub = appState.subjects.find(s => s.id === lastAudio.subjectId);
        const cover = lastAudio.coverImage || (sub ? sub.coverImage : null);
        resumeCard.classList.remove('hidden');
        document.getElementById('homeResumeCoverThumb').innerHTML = getCoverHtml(cover, sub ? sub.color : '#71717a', lastAudio.customName);
        document.getElementById('homeResumeAudioTitle').textContent = lastAudio.customName;
        document.getElementById('homeResumeAudioMeta').textContent =
          `${sub ? sub.name : 'Matéria'} • Parou em ${formatSecondsMMSS(lastAudio.currentTime || appState.playbackState.currentTime || 0)} de ${formatSecondsMMSS(lastAudio.duration)}`;
      } else {
        resumeCard.classList.add('hidden');
      }

      const todayListEl = document.getElementById('homeTodaySubjectsList');
      todayListEl.innerHTML = '';

      if (appState.subjects.length === 0) {
        todayListEl.innerHTML = `
          <div class="card" style="grid-column: 1 / -1; text-align:center; padding:28px 16px;">
            <p style="font-size:15px; font-weight:800; margin-bottom:6px;">Bem-vindo ao seu espaço de estudos!</p>
            <p class="section-desc" style="margin-bottom:14px;">Crie suas matérias com capas personalizadas, importe seus áudios e monte sua rotina semanal.</p>
            <button type="button" id="btnHomeFirstCreateSubject" class="btn-primary">+ Criar Primeira Matéria</button>
          </div>
        `;
        document.getElementById('btnHomeFirstCreateSubject').onclick = () => {
          switchTab('biblioteca');
          document.getElementById('btnOpenNewSubjectModal').click();
        };
      } else if (overview.todaySubjects.length === 0) {
        todayListEl.innerHTML = `
          <div class="card" style="grid-column: 1 / -1; text-align:center; padding:24px 16px;">
            <p style="font-size:14px; font-weight:700;">Nenhuma matéria programada para ${overview.dayLabel.toLowerCase()}.</p>
            <p class="section-desc">Toque em "Editar Rotina" acima para programar suas matérias deste dia.</p>
          </div>
        `;
      } else {
        overview.todaySubjects.forEach(prog => todayListEl.appendChild(createSubjectProgressCard(prog, true)));
      }

      const prevSec = document.getElementById('homePreviousPendingSection');
      const prevList = document.getElementById('homePreviousPendingList');
      prevList.innerHTML = '';
      if (overview.previousPendingSubjects.length === 0) {
        prevSec.classList.add('hidden');
      } else {
        prevSec.classList.remove('hidden');
        overview.previousPendingSubjects.forEach(prog => prevList.appendChild(createSubjectProgressCard(prog, false)));
      }
      renderExamCountdownCard();
      renderSpacedRepetitionHomeSection();
    }

    /* ==================== REVISÃO ESPAÇADA (24h -> 7d -> 30d) ==================== */
    const SRS_INTERVALS_DAYS = [1, 7, 30];

    function isSpacedRepetitionEnabled() {
      return Boolean(appState && appState.settings && appState.settings.showSpacedRepetition !== false);
    }

    function scheduleNextSpacedReview(audioObj, baseTimestampMs = Date.now()) {
      if (!audioObj || !isSpacedRepetitionEnabled()) return;
      const currentStage = Number(audioObj.srsStage || 0);
      const nextStage = Math.min(SRS_INTERVALS_DAYS.length, currentStage + 1);
      const daysToAdd = SRS_INTERVALS_DAYS[Math.min(currentStage, SRS_INTERVALS_DAYS.length - 1)];
      audioObj.srsStage = nextStage;
      audioObj.nextReviewAt = new Date(baseTimestampMs + daysToAdd * 24 * 60 * 60 * 1000).toISOString();
    }

    function handleCompletedAudioSpacedReview(audioObj, baseTimestampMs = Date.now()) {
      if (!audioObj || !isSpacedRepetitionEnabled()) return false;
      if (!audioObj.nextReviewAt) {
        scheduleNextSpacedReview(audioObj, baseTimestampMs);
        return true;
      }
      const dueMs = new Date(audioObj.nextReviewAt).getTime();
      if (!isNaN(dueMs) && dueMs <= baseTimestampMs) {
        if ((audioObj.srsStage || 0) >= 3) {
          audioObj.nextReviewAt = null;
        } else {
          scheduleNextSpacedReview(audioObj, baseTimestampMs);
        }
        return true;
      }
      return false;
    }

    function getDueSpacedReviews() {
      const nowMs = Date.now();
      return appState.audios
        .filter(a => a.nextReviewAt && new Date(a.nextReviewAt).getTime() <= nowMs)
        .map(a => {
          const sub = appState.subjects.find(s => s.id === a.subjectId);
          const stageLabel = a.srsStage === 1 ? 'Revisão 24h' : a.srsStage === 2 ? 'Revisão 7 dias' : 'Revisão 30 dias';
          return { audio: a, subjectName: sub ? sub.name : 'Matéria', stageLabel };
        });
    }

    /* ==================== CONTAGEM REGRESSIVA DA PROVA + PROJEÇÃO ==================== */
    function applyModularFeatureVisibility() {
      const cfg = appState.settings || {};
      const examCard = document.getElementById('examCountdownCardContainer');
      if (examCard) examCard.classList.toggle('hidden', cfg.showExamCountdown === false);
      const loopBox = document.getElementById('loopABToolsContainer');
      if (loopBox) loopBox.classList.toggle('hidden', cfg.showAdvancedPlayerTools === false);
      const pomoBox = document.getElementById('pomodoroBarContainer');
      if (pomoBox) pomoBox.classList.toggle('hidden', cfg.showAdvancedPlayerTools === false);
    }

    function renderExamCountdownCard() {
      applyModularFeatureVisibility();
      const titleEl = document.getElementById('examCountdownTitle');
      const projEl = document.getElementById('examCountdownProjection');
      if (!titleEl || !projEl) return;

      const target = appState.examTarget || { name: '', dateISO: '' };
      if (!target.dateISO) {
        titleEl.textContent = 'Defina a data da sua prova';
        projEl.textContent = 'Configure o nome do concurso e a data da prova para ver quantos dias faltam e a meta diária de minutos para fechar 100% dos áudios pendentes.';
        return;
      }

      const examDate = new Date(target.dateISO + 'T08:00:00');
      const now = new Date();
      const diffDays = Math.ceil((examDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
      const pendingAudios = appState.audios.filter(a => a.status !== 'completed');
      const remainingSec = pendingAudios.reduce((acc, a) => {
        const listened = StudyEngine.calculateUniqueListenedSeconds(a.listenedIntervals || [], a.duration);
        return acc + Math.max(0, (Number(a.duration) || 0) - listened);
      }, 0);

      const examLabel = target.name ? target.name : 'Sua Prova';
      if (diffDays <= 0) {
        titleEl.textContent = `${examLabel} — Chegou o Dia D!`;
        projEl.textContent = `Restam ${pendingAudios.length} áudio(s) pendente(s) (${formatDurationHuman(remainingSec)}). Foco total na revisão final dos marcadores e pontos críticos!`;
      } else {
        titleEl.textContent = `${examLabel} — Faltam ${diffDays} dia(s)`;
        if (remainingSec <= 0) {
          projEl.textContent = `Todos os áudios do ciclo atual estão concluídos! Aproveite os ${diffDays} dia(s) para iniciar um novo ciclo ou revisar os pontos críticos.`;
        } else {
          const minsPerDay = Math.max(1, Math.ceil((remainingSec / 60) / diffDays));
          projEl.textContent = `Faltam ${pendingAudios.length} áudio(s) (${formatDurationHuman(remainingSec)}) no ciclo atual. Ouvindo cerca de ${minsPerDay} min/dia você fecha 100% antes da prova.`;
        }
      }
    }

    /* ==================== BUSCA GLOBAL INSTANTÂNEA ==================== */
    function runGlobalSearch(queryText) {
      const box = document.getElementById('globalSearchResultsBox');
      const clearBtn = document.getElementById('btnClearGlobalSearch');
      const q = String(queryText || '').trim().toLowerCase();

      if (!q) {
        box.classList.add('hidden');
        clearBtn.classList.add('hidden');
        return;
      }
      clearBtn.classList.remove('hidden');
      box.classList.remove('hidden');

      const hits = [];
      appState.audios.forEach(aud => {
        const sub = appState.subjects.find(s => s.id === aud.subjectId);
        const subName = sub ? sub.name : 'Matéria';

        if (aud.customName.toLowerCase().includes(q) || (aud.originalFileName || '').toLowerCase().includes(q)) {
          hits.push({ type: 'Áudio', audioId: aud.id, timeSec: null, title: aud.customName, detail: `${subName} • ${formatSecondsMMSS(aud.duration)}` });
        }
        if (aud.lastRecallNote && aud.lastRecallNote.toLowerCase().includes(q)) {
          hits.push({ type: 'Active Recall', audioId: aud.id, timeSec: null, title: aud.lastRecallNote, detail: `${subName} • ${aud.customName}` });
        }
        (aud.bookmarks || []).forEach(bm => {
          if ((bm.note || '').toLowerCase().includes(q)) {
            hits.push({ type: `Marcador ${formatSecondsMMSS(bm.timeSec)}`, audioId: aud.id, timeSec: bm.timeSec, title: bm.note, detail: `${subName} • ${aud.customName}` });
          }
        });
      });

      if (hits.length === 0) {
        box.innerHTML = `<span style="font-size:12px; color:var(--text-muted); padding:6px;">Nenhum áudio, marcador ou nota encontrado para "${escapeHtml(queryText)}".</span>`;
        return;
      }

      box.innerHTML = hits.slice(0, 25).map((h, i) => `
        <button type="button" data-search-hit-idx="${i}" class="search-hit-row">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="badge badge-pending">${escapeHtml(h.type)}</span>
              <strong style="font-size:12px; color:var(--text-primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(h.title)}</strong>
            </div>
            <span style="font-size:11px; color:var(--text-secondary);">${escapeHtml(h.detail)}</span>
          </div>
          <span style="font-size:11px; font-weight:800; color:var(--accent); shrink:0;">▶ Ir</span>
        </button>
      `).join('');

      box.querySelectorAll('[data-search-hit-idx]').forEach(btn => {
        btn.onclick = async () => {
          const hit = hits[Number(btn.getAttribute('data-search-hit-idx'))];
          if (!hit) return;
          await startPlayingAudio(hit.audioId, true);
          if (hit.timeSec !== null) {
            await seekActivePlayerTo(hit.timeSec);
          }
          document.getElementById('fullPlayerModal').classList.remove('hidden');
          renderPlayerUI();
        };
      });
    }

    /* ==================== CADERNO DE RESUMO AUTOMÁTICO (.TXT) ==================== */
    async function exportAutomaticStudySummaryTxt() {
      const lines = [];
      lines.push('======================================================================');
      lines.push(' CADERNO DE RESUMO AUTOMÁTICO — FOCO ÁUDIO CONCURSOS (v1.0)');
      lines.push(' Criado por: E.C.S.');
      lines.push(' Gerado em: ' + new Date().toLocaleString('pt-BR'));
      lines.push('======================================================================\n');

      let totalNotes = 0;
      appState.subjects.forEach(sub => {
        const subAudios = appState.audios.filter(a => a.subjectId === sub.id).sort((a, b) => a.order - b.order);
        const withContent = subAudios.filter(a => a.lastRecallNote || (a.bookmarks && a.bookmarks.length > 0));
        if (withContent.length === 0) return;

        lines.push(`>>> MATÉRIA: ${sub.name.toUpperCase()}`);
        lines.push('----------------------------------------------------------------------');
        withContent.forEach(aud => {
          const diffTag = aud.difficulty ? ` [${aud.difficulty.toUpperCase()}]` : '';
          lines.push(`• ${aud.customName}${diffTag}`);
          if (aud.lastRecallNote) {
            lines.push(`  [Recordação Ativa]: ${aud.lastRecallNote}`);
            totalNotes++;
          }
          (aud.bookmarks || []).forEach(bm => {
            lines.push(`  [Marcador ${formatSecondsMMSS(bm.timeSec)}]: ${bm.note}`);
            totalNotes++;
          });
          lines.push('');
        });
      });

      if (totalNotes === 0) {
        showToast('Adicione pelo menos um Marcador de Tempo ou nota de Recordação Ativa antes de exportar o caderno.', 'warning');
        return;
      }

      const ts = new Date().toISOString().slice(0, 10);
      const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
      try {
        const saved = await triggerBrowserDownload(blob, `caderno_resumo_foco_audio_${ts}.txt`, 'text/plain');
        showToast(saved && saved.savedPath
          ? `Caderno de Resumo salvo em ${saved.savedPath} (${totalNotes} anotação(ões))!`
          : `Caderno de Resumo exportado com ${totalNotes} anotação(ões)!`);
      } catch (err) {
        showToast('Erro ao exportar caderno: ' + (err && err.message ? err.message : String(err)), 'error');
      }
    }

    function renderSpacedRepetitionHomeSection() {
      const sec = document.getElementById('homeSrsSection');
      const list = document.getElementById('homeSrsList');
      const badge = document.getElementById('homeSrsCountBadge');
      const due = getDueSpacedReviews();

      if ((appState.settings && appState.settings.showSpacedRepetition === false) || due.length === 0) {
        sec.classList.add('hidden');
        return;
      }
      sec.classList.remove('hidden');
      badge.textContent = `${due.length} para revisar hoje`;
      list.innerHTML = due.map(item => `
        <div class="srs-row">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <span class="badge badge-pending">${escapeHtml(item.stageLabel)}</span>
              <strong style="font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(item.audio.customName)}</strong>
            </div>
            <span style="font-size:11px; color:var(--text-secondary);">${escapeHtml(item.subjectName)}${item.audio.lastRecallNote ? ' • Nota: ' + escapeHtml(item.audio.lastRecallNote) : ''}</span>
          </div>
          <div style="display:flex; gap:6px; shrink:0;">
            <button type="button" data-srs-play="${escapeHtml(item.audio.id)}" class="btn-primary" style="padding:5px 10px; font-size:11px;">▶ Ouvir</button>
            <button type="button" data-srs-done="${escapeHtml(item.audio.id)}" class="btn-secondary" style="padding:5px 10px; font-size:11px;">✓ Revisado</button>
          </div>
        </div>
      `).join('');

      list.querySelectorAll('[data-srs-play]').forEach(btn => {
        btn.onclick = () => {
          startPlayingAudio(btn.getAttribute('data-srs-play'), true);
          document.getElementById('fullPlayerModal').classList.remove('hidden');
        };
      });
      list.querySelectorAll('[data-srs-done]').forEach(btn => {
        btn.onclick = async () => {
          const aud = appState.audios.find(a => a.id === btn.getAttribute('data-srs-done'));
          if (!aud) return;
          if ((aud.srsStage || 0) >= 3) {
            aud.nextReviewAt = null;
            showToast(`Ciclo de revisão espaçada (24h/7d/30d) de "${aud.customName}" concluído!`);
          } else {
            scheduleNextSpacedReview(aud);
            showToast(`Próxima revisão agendada (${aud.srsStage === 2 ? 'em 7 dias' : 'em 30 dias'}).`);
          }
          await persistAppState();
          renderHomeTab();
        };
      });
    }

    function createSubjectProgressCard(prog, isTodayCard) {
      const card = document.createElement('div');
      card.className = 'subject-today-card';
      const badgeClass = prog.statusCode === 'completed' ? 'badge-success' : prog.statusCode === 'in_progress' ? 'badge-progress' : prog.statusCode === 'pending' ? 'badge-pending' : 'badge-neutral';
      const schedInfo = !isTodayCard && prog.scheduledDays ? `<span style="font-size:11px; color:var(--amber); display:block;">Dia: ${escapeHtml(prog.scheduledDays.join(', '))}</span>` : '';

      card.innerHTML = `
        <div class="subject-today-top">
          <div class="thumb-sm">${getCoverHtml(prog.coverImage, prog.subjectColor, prog.subjectName)}</div>
          <div style="flex:1; min-width:0;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
              <h4 style="font-size:14px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(prog.subjectName)}</h4>
              <span class="badge ${badgeClass}">${escapeHtml(prog.statusLabel)}</span>
            </div>
            <p style="font-size:11px; color:var(--text-secondary);">Ciclo #${prog.currentCycleNumber} • ${prog.completed} de ${prog.total} áudios</p>
            ${schedInfo}
          </div>
        </div>
        <div>
          <div style="display:flex; justify-content:space-between; font-size:11px; font-weight:700; margin-bottom:4px;">
            <span style="color:var(--text-secondary);">${prog.pending} pendente(s)</span>
            <span style="color:var(--accent);">${prog.percentage}%</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${prog.percentage}%"></div></div>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; padding-top:6px; border-top:1px solid var(--border-subtle);">
          <button type="button" data-open-subject="${escapeHtml(prog.subjectId)}" style="font-size:11px; font-weight:700; color:var(--text-secondary);">Abrir Playlist</button>
          ${
            prog.canStartNewCycle
              ? `<button type="button" data-start-cycle="${escapeHtml(prog.subjectId)}" class="btn-primary" style="padding:6px 12px; font-size:11px; background:var(--amber);">Iniciar Novo Ciclo</button>`
              : prog.total > 0
                ? `<button type="button" data-play-subject="${escapeHtml(prog.subjectId)}" class="btn-primary" style="padding:6px 12px; font-size:11px;">▶ Ouvir</button>`
                : `<button type="button" data-import-to-subject="${escapeHtml(prog.subjectId)}" class="btn-secondary" style="padding:6px 12px; font-size:11px;">+ Importar</button>`
          }
        </div>
      `;

      card.querySelector('[data-open-subject]').onclick = () => { selectedLibrarySubjectId = prog.subjectId; switchTab('biblioteca'); };
      const bp = card.querySelector('[data-play-subject]');
      if (bp) bp.onclick = () => playNextPendingInSubject(prog.subjectId);
      const bc = card.querySelector('[data-start-cycle]');
      if (bc) bc.onclick = () => promptStartNewCycle(prog.subjectId);
      const bi = card.querySelector('[data-import-to-subject]');
      if (bi) bi.onclick = () => openImportModal(prog.subjectId);
      return card;
    }

    /* ==================== ABA 2: MINHA BIBLIOTECA (SPOTIFY PLAYLIST GRID) ==================== */
    function renderLibraryTab() {
      if (!selectedLibrarySubjectId && appState.subjects.length > 0) selectedLibrarySubjectId = appState.subjects[0].id;
      else if (selectedLibrarySubjectId && !appState.subjects.some(s => s.id === selectedLibrarySubjectId)) selectedLibrarySubjectId = appState.subjects[0] ? appState.subjects[0].id : null;

      document.getElementById('librarySubjectsCountBadge').textContent = `${appState.subjects.length} matéria(s)`;
      const listEl = document.getElementById('librarySubjectsList');
      listEl.innerHTML = '';

      // Bloco 2: Painel rápido de aulas interrompidas ou com lacunas (1 toque para retomar)
      (function renderInterruptedQuickFilter() {
        if (!listEl || !listEl.parentNode || typeof StudyEngine.getInterruptedOrGappedAudios !== 'function') return;
        const items = StudyEngine.getInterruptedOrGappedAudios(appState);
        let panel = document.getElementById('libraryInterruptedPanel');
        if (items.length === 0) {
          if (panel) panel.style.display = 'none';
          return;
        }
        if (!panel) {
          panel = document.createElement('div');
          panel.id = 'libraryInterruptedPanel';
          panel.style.cssText = 'margin:0 0 12px 0;padding:10px 12px;border-radius:12px;background:rgba(245,158,11,0.10);border:1px solid rgba(245,158,11,0.35);';
          panel.dataset.expanded = 'false';
          listEl.parentNode.insertBefore(panel, listEl);
        }
        panel.style.display = 'block';
        const expanded = panel.dataset.expanded === 'true';
        const headerHtml = '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
          '<span style="font-size:13px;font-weight:700;color:#fcd34d;">Aulas interrompidas / com lacunas (' + items.length + ')</span>' +
          '<button type="button" id="btnToggleInterruptedPanel" style="padding:4px 10px;border-radius:8px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.18);color:#fef3c7;font-size:12px;font-weight:600;cursor:pointer;">' + (expanded ? 'Ocultar' : 'Ver lista') + '</button>' +
          '</div>';
        let rowsHtml = '';
        if (expanded) {
          rowsHtml = '<div style="margin-top:10px;display:flex;flex-direction:column;gap:8px;">' + items.map(it => {
            const detail = it.hasInterruption
              ? ('Interrompido em ' + formatSecondsMMSS(it.stoppedAtSec) + (it.hasGaps ? ' · c/ lacuna' : ''))
              : ('Cobertura ' + it.coverageRatio + '% (c/ lacuna)');
            return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:8px;background:rgba(24,24,28,0.85);border:1px solid rgba(255,255,255,0.08);">' +
              '<div style="min-width:0;flex:1;">' +
                '<div style="font-size:13px;font-weight:600;color:#f4f4f5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(it.audio.customName) + '</div>' +
                '<div style="font-size:11px;color:#a1a1aa;">' + escapeHtml(it.subjectName) + ' • ' + escapeHtml(detail) + '</div>' +
              '</div>' +
              '<button type="button" data-resume-interrupted-id="' + escapeHtml(it.audio.id) + '" style="flex-shrink:0;padding:6px 10px;border-radius:8px;border:none;background:#f59e0b;color:#111114;font-size:12px;font-weight:700;cursor:pointer;">Retomar</button>' +
            '</div>';
          }).join('') + '</div>';
        }
        panel.innerHTML = headerHtml + rowsHtml;
        const toggleBtn = document.getElementById('btnToggleInterruptedPanel');
        if (toggleBtn) {
          toggleBtn.onclick = () => {
            panel.dataset.expanded = expanded ? 'false' : 'true';
            renderLibraryTab();
          };
        }
        panel.querySelectorAll('[data-resume-interrupted-id]').forEach(btn => {
          btn.onclick = () => {
            const aid = btn.getAttribute('data-resume-interrupted-id');
            if (aid) startPlayingAudio(aid, true);
          };
        });
      })();

      if (appState.subjects.length === 0) {
        listEl.innerHTML = `
          <div class="card" style="grid-column: 1 / -1; text-align:center; padding:24px;">
            <p style="font-size:13px; font-weight:700;">Nenhuma matéria criada ainda.</p>
            <p class="section-desc">Toque em "+ Nova Matéria" para criar sua primeira playlist de estudos.</p>
          </div>
        `;
      } else {
        appState.subjects.forEach(sub => {
          const prog = StudyEngine.getSubjectProgress(appState, sub.id);
          const isSelected = sub.id === selectedLibrarySubjectId;
          const card = document.createElement('div');
          card.className = `album-card ${isSelected ? 'selected' : ''}`;
          card.innerHTML = `
            <div class="album-cover-wrap">
              ${getCoverHtml(sub.coverImage, prog.subjectColor, sub.name)}
              <button type="button" data-quick-play-sub="${escapeHtml(sub.id)}" class="album-play-fab" title="Ouvir matéria">
                <svg class="icon-sm" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div>
              <div class="album-title">${escapeHtml(sub.name)}</div>
              <div class="album-meta">Ciclo #${prog.currentCycleNumber} • ${prog.completed}/${prog.total} (${prog.percentage}%)</div>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${prog.percentage}%"></div></div>
          `;
          card.onclick = (ev) => {
            if (ev.target.closest('[data-quick-play-sub]')) {
              ev.stopPropagation();
              playNextPendingInSubject(sub.id);
              return;
            }
            selectedLibrarySubjectId = sub.id;
            renderLibraryTab();
          };
          listEl.appendChild(card);
        });
      }

      renderLibrarySubjectDetail();
    }

    function renderLibrarySubjectDetail() {
      const container = document.getElementById('librarySubjectDetailContainer');
      if (!selectedLibrarySubjectId) {
        container.innerHTML = `
          <div style="text-align:center; padding:28px 12px;">
            <p style="font-size:14px; font-weight:700;">Selecione ou crie uma matéria acima</p>
            <p class="section-desc">Você poderá adicionar uma foto de capa e importar os áudios da sua pasta Downloads.</p>
          </div>
        `;
        return;
      }

      const sub = appState.subjects.find(s => s.id === selectedLibrarySubjectId);
      const prog = StudyEngine.getSubjectProgress(appState, selectedLibrarySubjectId);

      const cycleBanner = prog.canStartNewCycle ? `
        <div style="background:var(--accent-soft); border:1px solid var(--accent); border-radius:14px; padding:14px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-top:14px;">
          <div>
            <strong style="font-size:12px; color:var(--accent); display:block;">Ciclo #${prog.currentCycleNumber} Concluído!</strong>
            <span style="font-size:13px; font-weight:700;">Parabéns! Você concluiu todos os áudios de ${escapeHtml(prog.subjectName)}. Um novo ciclo de revisão está disponível!</span>
          </div>
          <button type="button" id="btnDetailStartNewCycle" class="btn-primary">Iniciar Novo Ciclo</button>
        </div>
      ` : '';

      container.innerHTML = `
        <div class="playlist-header">
          <div class="playlist-cover-lg">
            ${getCoverHtml(sub.coverImage, prog.subjectColor, prog.subjectName)}
            <button type="button" id="btnChangeSubjectCover" class="btn-edit-cover-overlay">Alterar Capa</button>
          </div>
          <div style="flex:1; min-width:200px; display:flex; flex-direction:column; gap:6px;">
            <span style="font-size:11px; font-weight:800; text-transform:uppercase; color:var(--accent);">Playlist de Matéria • Ciclo #${prog.currentCycleNumber}</span>
            <h3 style="font-size:22px; font-weight:800; letter-spacing:-0.02em;">${escapeHtml(prog.subjectName)}</h3>
            <p style="font-size:12px; color:var(--text-secondary);">
              ${prog.total} áudio(s) • ${prog.completed} concluído(s) • ${prog.pending} pendente(s) (${prog.percentage}%)
            </p>
            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:4px;">
              ${prog.total > 0 ? `<button type="button" id="btnPlaylistPlayNow" class="btn-primary" style="padding:7px 14px; font-size:12px;">▶ Reproduzir</button>` : ''}
              <button type="button" id="btnDetailImportToSubject" class="btn-secondary">+ Importar Áudios</button>
              <button type="button" id="btnDetailRenameSubject" class="btn-secondary">Renomear</button>
              <button type="button" id="btnDetailDeleteSubject" class="btn-danger">Excluir</button>
            </div>
          </div>
        </div>
        ${cycleBanner}
        <div class="filter-pills-row">
          <button type="button" data-diff-filter="all" class="filter-pill ${libraryDifficultyFilter === 'all' ? 'active' : ''}">Todos (${prog.audios.length})</button>
          <button type="button" data-diff-filter="critico" class="filter-pill ${libraryDifficultyFilter === 'critico' ? 'active' : ''}">Críticos (${prog.audios.filter(a => a.difficulty === 'critico').length})</button>
          <button type="button" data-diff-filter="atencao" class="filter-pill ${libraryDifficultyFilter === 'atencao' ? 'active' : ''}">Atenção (${prog.audios.filter(a => a.difficulty === 'atencao').length})</button>
          <button type="button" data-diff-filter="dominado" class="filter-pill ${libraryDifficultyFilter === 'dominado' ? 'active' : ''}">Dominados (${prog.audios.filter(a => a.difficulty === 'dominado').length})</button>
        </div>
        <div id="detailAudiosList" class="track-list" style="margin-top:12px;"></div>
      `;

      document.getElementById('btnChangeSubjectCover').onclick = () => triggerCoverPicker('subject', prog.subjectId);
      const btnPlayNow = document.getElementById('btnPlaylistPlayNow');
      if (btnPlayNow) btnPlayNow.onclick = () => playNextPendingInSubject(prog.subjectId);
      document.getElementById('btnDetailImportToSubject').onclick = () => openImportModal(prog.subjectId);
      document.getElementById('btnDetailRenameSubject').onclick = () => promptRenameSubject(prog.subjectId);
      document.getElementById('btnDetailDeleteSubject').onclick = () => promptDeleteSubject(prog.subjectId);
      const btnStartCycle = document.getElementById('btnDetailStartNewCycle');
      if (btnStartCycle) btnStartCycle.onclick = () => promptStartNewCycle(prog.subjectId);
      container.querySelectorAll('[data-diff-filter]').forEach(btn => {
        btn.onclick = () => {
          libraryDifficultyFilter = btn.getAttribute('data-diff-filter');
          renderLibrarySubjectDetail();
        };
      });

      const audiosListEl = document.getElementById('detailAudiosList');
      if (prog.audios.length === 0) {
        audiosListEl.innerHTML = `
          <div style="text-align:center; padding:24px; border:1px dashed var(--border-subtle); border-radius:14px;">
            <p style="font-size:13px; font-weight:700;">Playlist vazia</p>
            <p class="section-desc" style="margin-bottom:10px;">Importe seus arquivos MP3, M4A, AAC ou WAV do celular.</p>
            <button type="button" id="btnEmptyImportNow" class="btn-primary">+ Importar Áudios</button>
          </div>
        `;
        document.getElementById('btnEmptyImportNow').onclick = () => openImportModal(prog.subjectId);
        return;
      }

      const filteredAudios = libraryDifficultyFilter === 'all'
        ? prog.audios
        : prog.audios.filter(a => (a.difficulty || 'normal') === libraryDifficultyFilter);

      if (filteredAudios.length === 0) {
        audiosListEl.innerHTML = `<div style="text-align:center; padding:18px; font-size:12px; color:var(--text-muted);">Nenhum áudio marcado com esta prioridade nesta matéria.</div>`;
        return;
      }

      filteredAudios.forEach((audio, idx) => {
        const isCurrent = appState.playbackState.activeAudioId === audio.id;
        const evalCheck = StudyEngine.evaluateAudioCompletion({
          duration: audio.duration, currentTime: audio.currentTime || 0,
          listenedIntervals: audio.listenedIntervals || [], reachedNaturalEnd: audio.status === 'completed'
        });
        const realPct = Math.round(evalCheck.coverageRatio);
        const trackCover = audio.coverImage || sub.coverImage || null;

        let badgeHtml = `<span class="badge badge-neutral">Pendente</span>`;
        if (audio.status === 'completed') badgeHtml = `<span class="badge badge-success">✓ Concluído</span>`;
        else if (audio.status === 'in_progress') badgeHtml = `<span class="badge badge-progress">${realPct}% ouvido</span>`;

        const row = document.createElement('div');
        row.className = `track-row ${isCurrent ? 'playing' : ''}`;
        row.innerHTML = `
          <div class="track-row-top">
            <div class="track-thumb" data-play-audio-id="${escapeHtml(audio.id)}">
              ${sanitizeCoverDataUrl(trackCover) ? `<img src="${escapeHtml(sanitizeCoverDataUrl(trackCover))}" alt="Capa">` : `<span>${idx + 1}</span>`}
            </div>
            <div class="track-info" data-play-info="${escapeHtml(audio.id)}">
              <div class="track-title" style="${isCurrent ? 'color:var(--accent);' : ''}">${escapeHtml(audio.customName)}</div>
              <div class="track-sub" style="margin-top:2px;">${formatSecondsMMSS(audio.duration)} • ${(audio.bookmarks && audio.bookmarks.length) ? audio.bookmarks.length + ' marcador(es) • ' : ''}${audio.lastRecallNote ? 'Recall: ' + escapeHtml(audio.lastRecallNote) + ' • ' : ''}${escapeHtml(audio.originalFileName)}</div>
            </div>
          </div>
          <div class="track-row-actions-bar">
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              ${badgeHtml}
              <button type="button" data-cycle-diff="${escapeHtml(audio.id)}" title="Alternar Prioridade (Crítico / Atenção / Dominado)" class="btn-mini-action ${audio.difficulty === 'critico' ? 'diff-critico' : audio.difficulty === 'atencao' ? 'diff-atencao' : audio.difficulty === 'dominado' ? 'diff-dominado' : ''}" style="width:auto; padding:0 8px; font-size:10px; font-weight:800;">
                ${audio.difficulty === 'critico' ? 'CRÍTICO' : audio.difficulty === 'atencao' ? 'ATENÇÃO' : audio.difficulty === 'dominado' ? 'DOMINADO' : 'NÍVEL'}
              </button>
            </div>
            <div class="track-actions">
              <button type="button" data-cover-audio="${escapeHtml(audio.id)}" title="Imagem de Capa do Áudio" class="btn-mini-action">🖼</button>
              <button type="button" data-move-up="${escapeHtml(audio.id)}" title="${libraryDifficultyFilter !== 'all' ? 'Desative o filtro de prioridade para reordenar' : 'Subir'}" class="btn-mini-action" ${(libraryDifficultyFilter !== 'all' || idx === 0) ? 'disabled' : ''}>↑</button>
              <button type="button" data-move-down="${escapeHtml(audio.id)}" title="${libraryDifficultyFilter !== 'all' ? 'Desative o filtro de prioridade para reordenar' : 'Descer'}" class="btn-mini-action" ${(libraryDifficultyFilter !== 'all' || idx === filteredAudios.length - 1) ? 'disabled' : ''}>↓</button>
              <button type="button" data-rename-audio="${escapeHtml(audio.id)}" title="Renomear" class="btn-mini-action">✎</button>
              <button type="button" data-delete-audio="${escapeHtml(audio.id)}" title="Excluir" class="btn-mini-action" style="color:var(--danger);">✕</button>
            </div>
          </div>
        `;

        row.querySelector('[data-play-audio-id]').onclick = () => startPlayingAudio(audio.id, true);
        row.querySelector('[data-play-info]').onclick = () => startPlayingAudio(audio.id, true);
        row.querySelector('[data-cycle-diff]').onclick = () => cycleAudioDifficulty(audio.id);
        row.querySelector('[data-cover-audio]').onclick = () => triggerCoverPicker('audio', audio.id);
        row.querySelector('[data-move-up]').onclick = () => reorderAudio(prog.subjectId, audio.id, -1);
        row.querySelector('[data-move-down]').onclick = () => reorderAudio(prog.subjectId, audio.id, 1);
        row.querySelector('[data-rename-audio]').onclick = () => promptRenameAudio(audio.id);
        row.querySelector('[data-delete-audio]').onclick = () => promptDeleteAudio(audio.id);
        audiosListEl.appendChild(row);
      });
    }

    function triggerCoverPicker(type, id) {
      coverPickerTarget = { type, id };
      const input = document.getElementById('inputDynamicCoverPicker');
      input.value = '';
      input.click();
    }

    /* ==================== ABA 3: MINHA ROTINA ==================== */
    function renderRoutineTab() {
      const grid = document.getElementById('routineDaysGrid');
      grid.innerHTML = '';
      const orderedDays = [1, 2, 3, 4, 5, 6, 0].map(id => StudyEngine.DAYS_OF_WEEK.find(d => d.id === id));

      orderedDays.forEach(day => {
        const scheduledIds = Array.isArray(appState.routine[day.id]) ? appState.routine[day.id] : [];
        const card = document.createElement('div');
        card.className = 'card';
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '10px';

        let itemsHtml = scheduledIds.length === 0
          ? `<p style="font-size:12px; color:var(--text-muted); font-style:italic;">Sem matérias programadas (descanso).</p>`
          : scheduledIds.map((sid, idx) => {
              const sub = appState.subjects.find(s => s.id === sid);
              if (!sub) return '';
              const prog = StudyEngine.getSubjectProgress(appState, sid);
              return `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; border-radius:10px; background:var(--bg-card); border:1px solid var(--border-subtle);">
                  <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                    <span style="width:10px; height:10px; border-radius:50%; background:${sanitizeColor(sub.color, '#71717a')}; flex-shrink:0;"></span>
                    <span style="font-size:12px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(sub.name)}</span>
                    <span style="font-size:11px; color:var(--text-muted);">(${prog.completed}/${prog.total})</span>
                  </div>
                  <div style="display:flex; gap:4px;">
                    <button type="button" data-routine-up="${day.id}::${idx}" class="btn-mini-action" ${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" data-routine-down="${day.id}::${idx}" class="btn-mini-action" ${idx === scheduledIds.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" data-routine-remove="${day.id}::${idx}" class="btn-mini-action" style="color:var(--danger);">✕</button>
                  </div>
                </div>
              `;
            }).join('');

        const opts = appState.subjects.length > 0
          ? appState.subjects.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('')
          : `<option value="">Crie uma matéria na Biblioteca</option>`;

        card.innerHTML = `
          <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle); padding-bottom:8px;">
            <strong style="font-size:13px; color:var(--accent); text-transform:uppercase;">${day.label}</strong>
            <span style="font-size:11px; color:var(--text-muted);">${scheduledIds.length} matéria(s)</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px; flex:1;">${itemsHtml}</div>
          <div style="display:flex; gap:8px; padding-top:8px; border-top:1px solid var(--border-subtle);">
            <select data-routine-select="${day.id}" style="flex:1; font-size:12px; padding:7px 10px;">${opts}</select>
            <button type="button" data-routine-add="${day.id}" class="btn-primary" style="padding:7px 12px; font-size:12px;">+ Add</button>
          </div>
        `;

        card.querySelector(`[data-routine-add="${day.id}"]`).onclick = async () => {
          const val = card.querySelector(`[data-routine-select="${day.id}"]`).value;
          if (!val) { showToast('Crie uma matéria primeiro.', 'warning'); return; }
          if (!Array.isArray(appState.routine[day.id])) appState.routine[day.id] = [];
          if (appState.routine[day.id].includes(val)) { showToast('Matéria já programada neste dia.', 'warning'); return; }
          appState.routine[day.id].push(val);
          await persistAppState();
          renderAll();
        };

        card.querySelectorAll('[data-routine-up]').forEach(btn => {
          btn.onclick = async () => {
            const [dId, idxStr] = btn.getAttribute('data-routine-up').split('::');
            const idx = Number(idxStr);
            const arr = appState.routine[dId];
            if (idx > 0) { [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]]; await persistAppState(); renderAll(); }
          };
        });
        card.querySelectorAll('[data-routine-down]').forEach(btn => {
          btn.onclick = async () => {
            const [dId, idxStr] = btn.getAttribute('data-routine-down').split('::');
            const idx = Number(idxStr);
            const arr = appState.routine[dId];
            if (idx < arr.length - 1) { [arr[idx + 1], arr[idx]] = [arr[idx], arr[idx + 1]]; await persistAppState(); renderAll(); }
          };
        });
        card.querySelectorAll('[data-routine-remove]').forEach(btn => {
          btn.onclick = async () => {
            const [dId, idxStr] = btn.getAttribute('data-routine-remove').split('::');
            appState.routine[dId].splice(Number(idxStr), 1);
            await persistAppState();
            renderAll();
          };
        });
        grid.appendChild(card);
      });
    }

    /* ==================== ABA 4: MEU DESEMPENHO (GRÁFICOS CANVAS 100% OFFLINE) ==================== */
    function renderPerformanceTab() {
      const completedAudios = appState.audios.filter(a => a.status === 'completed').length;
      const pendingAudios = appState.audios.length - completedAudios;
      const logsSeconds = (appState.studyLogs || []).reduce((acc, l) => acc + (Number(l.secondsListened) || 0), 0);
      const curAudiosSec = appState.audios.reduce((acc, a) => acc + StudyEngine.calculateUniqueListenedSeconds(a.listenedIntervals || [], a.duration), 0);
      const effectiveTotal = Math.max(logsSeconds, curAudiosSec);

      document.getElementById('perfStatCompletedAudios').textContent = String(completedAudios);
      document.getElementById('perfStatPendingAudios').textContent = String(pendingAudios);
      document.getElementById('perfStatTotalTime').textContent = formatDurationHuman(effectiveTotal);
      document.getElementById('perfStatCompletedCycles').textContent = String(appState.cycleHistory.length);

      const cycleListEl = document.getElementById('perfCycleHistoryList');
      cycleListEl.innerHTML = appState.cycleHistory.length === 0
        ? `<p style="font-size:12px; color:var(--text-muted); font-style:italic;">Nenhum ciclo concluído ainda.</p>`
        : appState.cycleHistory.slice().reverse().map(c => `
          <div style="display:flex; justify-content:space-between; align-items:center; padding:10px; border-radius:10px; background:var(--bg-card); border:1px solid var(--border-subtle);">
            <div>
              <strong style="font-size:12px; display:block;">${escapeHtml(c.subjectName)} — Ciclo #${c.cycleNumber}</strong>
              <span style="font-size:11px; color:var(--text-secondary);">Início: ${formatDateBR(c.startedAt)} • Fim: ${formatDateBR(c.completedAt)}</span>
            </div>
            <span class="badge badge-success">${c.audiosCount} áudios</span>
          </div>
        `).join('');

      const daysMap = new Map();
      (appState.studyLogs || []).forEach(log => {
        const d = log.dateISO || getLocalDateISO(new Date(log.timestamp || Date.now()));
        if (!daysMap.has(d)) daysMap.set(d, { seconds: 0, subjects: new Set() });
        const entry = daysMap.get(d);
        entry.seconds += Number(log.secondsListened) || 0;
        const sub = appState.subjects.find(s => s.id === log.subjectId);
        if (sub) entry.subjects.add(sub.name);
      });

      const daysListEl = document.getElementById('perfStudyDaysHistoryList');
      const sortedDays = Array.from(daysMap.entries()).sort((a, b) => b[0].localeCompare(a[0]));
      daysListEl.innerHTML = sortedDays.length === 0
        ? `<p style="font-size:12px; color:var(--text-muted); font-style:italic;">Nenhum dia de estudo registrado ainda.</p>`
        : sortedDays.map(([dateISO, info]) => `
          <div style="display:flex; justify-content:space-between; align-items:center; padding:10px; border-radius:10px; background:var(--bg-card); border:1px solid var(--border-subtle);">
            <div>
              <strong style="font-size:12px; display:block;">${formatDateBR(dateISO)}</strong>
              <span style="font-size:11px; color:var(--text-secondary);">${escapeHtml(Array.from(info.subjects).join(', ') || 'Estudo')}</span>
            </div>
            <span class="badge badge-progress">${formatDurationHuman(info.seconds)}</span>
          </div>
        `).join('');

      drawOfflineBarChart(
        document.getElementById('chartSubjectsTime'),
        appState.subjects.map(s => s.name),
        appState.subjects.map(s => {
          const prog = StudyEngine.getSubjectProgress(appState, s.id);
          const logSec = (appState.studyLogs || []).filter(l => l.subjectId === s.id).reduce((acc, l) => acc + (Number(l.secondsListened) || 0), 0);
          return Number((Math.max(prog.listenedDuration, logSec) / 60).toFixed(2));
        }),
        appState.subjects.map(s => s.color || '#71717a')
      );

      const periodMode = document.getElementById('selectChartPeriod').value;
      const evoLabels = [];
      const evoData = [];
      if (periodMode === 'weekly') {
        for (let i = 6; i >= 0; i--) {
          const d = new Date();
          d.setDate(d.getDate() - i);
          const iso = getLocalDateISO(d);
          evoLabels.push(iso.slice(8, 10) + '/' + iso.slice(5, 7));
          const entry = daysMap.get(iso);
          evoData.push(entry ? Number((entry.seconds / 60).toFixed(2)) : 0);
        }
      } else {
        const monthNames = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
        const yearPrefix = String(new Date().getFullYear());
        monthNames.forEach((mName, mIdx) => {
          const prefix = `${yearPrefix}-${String(mIdx + 1).padStart(2, '0')}`;
          let sumSec = 0;
          for (const [k, v] of daysMap.entries()) { if (k.startsWith(prefix)) sumSec += v.seconds; }
          evoLabels.push(mName);
          evoData.push(Number((sumSec / 60).toFixed(2)));
        });
      }
      drawOfflineBarChart(document.getElementById('chartEvolution'), evoLabels, evoData, evoLabels.map(() => '#71717a'));
    }

    function drawOfflineBarChart(canvas, labels, values, colors) {
      if (!canvas) return;
      const rect = canvas.parentElement.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(260, rect.width || 300);
      const h = 210;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      const ctx = canvas.getContext('2d');
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const isDark = document.documentElement.classList.contains('dark');
      const textColor = isDark ? '#9ca3af' : '#475569';
      const gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';

      if (!labels || labels.length === 0) {
        ctx.fillStyle = textColor;
        ctx.font = '12px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Sem dados registrados ainda', w / 2, h / 2);
        return;
      }

      const padLeft = 36, padRight = 12, padTop = 16, padBottom = 32;
      const plotW = w - padLeft - padRight;
      const plotH = h - padTop - padBottom;
      const maxVal = Math.max(1, ...values);

      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i++) {
        const y = padTop + (plotH * i) / 4;
        ctx.beginPath(); ctx.moveTo(padLeft, y); ctx.lineTo(w - padRight, y); ctx.stroke();
        ctx.fillStyle = textColor;
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(String(Math.round(maxVal * (1 - i / 4))), padLeft - 6, y + 3);
      }

      const slotW = plotW / labels.length;
      const barW = Math.min(34, slotW * 0.6);
      labels.forEach((lbl, idx) => {
        const val = values[idx] || 0;
        const barH = (val / maxVal) * plotH;
        const x = padLeft + slotW * idx + (slotW - barW) / 2;
        const y = padTop + plotH - barH;
        ctx.fillStyle = colors[idx] || '#71717a';
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x, y, barW, Math.max(2, barH), 5) : ctx.rect(x, y, barW, Math.max(2, barH));
        ctx.fill();

        ctx.fillStyle = textColor;
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        const shortLbl = String(lbl).slice(0, 7);
        ctx.fillText(shortLbl, x + barW / 2, h - 10);
      });
    }

    /* ==================== ABA 5: CONFIGURAÇÕES & HOMOLOGAÇÃO FÍSICA ==================== */
    async function renderSettingsAndHardwareTab() {
      document.getElementById('limitationNoticeText').textContent = StudyEngine.COMPLETION_POLICY.VERIFICATION_LIMITATION_NOTICE;
      const cap = await LocalDB.checkStorageCapacity(0, 0);
      document.getElementById('storageStatusSummaryText').textContent = cap.quotaBytes
        ? `Em uso: ${(cap.usedBytes / (1024 * 1024)).toFixed(2)} MB • Disponível: ~${(cap.availableBytes / (1024 * 1024)).toFixed(0)} MB • Persistência: ${cap.persisted ? 'Ativa' : 'Solicitar'}`
        : 'Armazenamento privado local ativo.';

      if (!appState.hardwareHomologation) appState.hardwareHomologation = {};
      const container = document.getElementById('hardwareTestsChecklistContainer');
      container.innerHTML = '';
      let passedCount = 0;

      HardwareTestProtocol.MANDATORY_HARDWARE_TESTS.forEach(test => {
        const cur = appState.hardwareHomologation[test.id] || 'PENDENTE';
        if (cur === 'APROVADO_NO_APARELHO') passedCount++;
        const badgeClass = cur === 'APROVADO_NO_APARELHO' ? 'badge-success' : cur === 'FALHOU_NO_APARELHO' ? 'badge-danger' : 'badge-pending';
        const label = cur === 'APROVADO_NO_APARELHO' ? 'HOMOLOGADO' : cur === 'FALHOU_NO_APARELHO' ? 'FALHOU' : 'PENDENTE';

        const item = document.createElement('div');
        item.style.cssText = 'padding:12px; border-radius:12px; background:var(--bg-card); border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:8px;';
        item.innerHTML = `
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <strong style="font-size:12px;">${escapeHtml(test.title)}</strong>
            <span class="badge ${badgeClass}">${label}</span>
          </div>
          <p style="font-size:11px; color:var(--text-secondary);">${escapeHtml(test.description || test.objective || test.expectedOutcome || '')}</p>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" data-hw-set="${test.id}::PENDENTE" class="btn-secondary" style="padding:5px 10px; font-size:11px;">Pendente</button>
            <button type="button" data-hw-set="${test.id}::APROVADO_NO_APARELHO" class="btn-primary" style="padding:5px 10px; font-size:11px;">Validado no Celular</button>
            <button type="button" data-hw-set="${test.id}::FALHOU_NO_APARELHO" class="btn-danger" style="padding:5px 10px; font-size:11px;">Falhou</button>
          </div>
        `;
        item.querySelectorAll('[data-hw-set]').forEach(btn => {
          btn.onclick = async () => {
            const [hwId, st] = btn.getAttribute('data-hw-set').split('::');
            appState.hardwareHomologation[hwId] = st;
            await persistAppState();
            renderSettingsAndHardwareTab();
          };
        });
        container.appendChild(item);
      });

      const sumBadge = document.getElementById('badgeHardwareHomologationSummary');
      sumBadge.textContent = `${passedCount}/8 Validados no Aparelho`;
      sumBadge.className = `badge ${passedCount === 8 ? 'badge-success' : 'badge-pending'}`;
    }

    /* ==================== OPERAÇÕES CRUD ==================== */
    async function promptRenameSubject(subjectId) {
      const sub = appState.subjects.find(s => s.id === subjectId);
      if (!sub) return;
      const res = await openCustomDialog({ title: 'Renomear Matéria', message: 'Novo nome da matéria:', showInput: true, defaultValue: sub.name, confirmText: 'Salvar' });
      if (res.confirmed && res.value) { sub.name = res.value; await persistAppState(); renderAll(); showToast('Matéria renomeada.'); }
    }

    async function promptDeleteSubject(subjectId) {
      const sub = appState.subjects.find(s => s.id === subjectId);
      if (!sub) return;
      const subAudios = appState.audios.filter(a => a.subjectId === subjectId);
      const res = await openCustomDialog({
        title: `Excluir "${sub.name}"?`,
        message: `Esta matéria possui ${subAudios.length} áudio(s). A matéria, sua capa e as cópias locais de seus áudios serão removidos.`,
        confirmText: 'Excluir Matéria', isDanger: true
      });
      if (!res.confirmed) return;
      const deleteErrors = [];
      for (const a of subAudios) {
        const delRes = await LocalDB.deleteAudioBlob(a.id, { relativePath: a.nativeRelativePath });
        if (delRes && delRes.ok === false) deleteErrors.push(a.customName + ": " + (delRes.error || "falha ao excluir binário"));
      }
      if (deleteErrors.length > 0) {
        console.warn("Falhas ao remover binários da matéria:", deleteErrors);
        showToast("Aviso: alguns arquivos físicos não puderam ser removidos (" + deleteErrors.length + ").", "warning");
      }
      if (subAudios.length > 0 && isNativeAudioActive()) {
        const np = getNativeAudioPlugin();
        if (np && typeof np.clearNativeIntervals === 'function') {
          np.clearNativeIntervals({ audioIds: subAudios.map(a => a.id) }).catch(() => {});
        }
      }
      appState.audios = appState.audios.filter(a => a.subjectId !== subjectId);
      appState.subjects = appState.subjects.filter(s => s.id !== subjectId);
      Object.keys(appState.routine).forEach(k => { appState.routine[k] = (appState.routine[k] || []).filter(id => id !== subjectId); });
      if (appState.playbackState.activeSubjectId === subjectId) stopPlaybackAndClear();
      selectedLibrarySubjectId = appState.subjects[0] ? appState.subjects[0].id : null;
      await persistAppState();
      renderAll();
    }

    async function promptRenameAudio(audioId) {
      const audio = appState.audios.find(a => a.id === audioId);
      if (!audio) return;
      const res = await openCustomDialog({ title: 'Renomear Áudio', message: `Arquivo original: "${audio.originalFileName}"`, showInput: true, defaultValue: audio.customName, confirmText: 'Salvar' });
      if (res.confirmed && res.value) { audio.customName = res.value; await persistAppState(); renderAll(); }
    }

    async function promptDeleteAudio(audioId) {
      const audio = appState.audios.find(a => a.id === audioId);
      if (!audio) return;
      const res = await openCustomDialog({ title: 'Excluir Áudio', message: `Remover "${audio.customName}" do aplicativo?`, confirmText: 'Excluir', isDanger: true });
      if (!res.confirmed) return;
      if (appState.playbackState.activeAudioId === audioId) stopPlaybackAndClear();
      const delRes = await LocalDB.deleteAudioBlob(audioId, { relativePath: audio.nativeRelativePath });
      if (delRes && delRes.ok === false) {
        console.warn("Falha ao excluir arquivo físico:", delRes.error);
        showToast("Aviso: o arquivo físico apresentou erro na exclusão (" + (delRes.error || "erro desconhecido") + ").", "warning");
      }
      if (isNativeAudioActive()) {
        const np = getNativeAudioPlugin();
        if (np && typeof np.clearNativeIntervals === 'function') {
          np.clearNativeIntervals({ audioIds: [audioId] }).catch(() => {});
        }
      }
      appState.audios = appState.audios.filter(a => a.id !== audioId);
      normalizeSubjectAudioOrder(audio.subjectId);
      await persistAppState();
      renderAll();
    }

    async function reorderAudio(subjectId, audioId, dir) {
      const list = appState.audios.filter(a => a.subjectId === subjectId).sort((a, b) => a.order - b.order);
      const idx = list.findIndex(a => a.id === audioId);
      const tIdx = idx + dir;
      if (idx === -1 || tIdx < 0 || tIdx >= list.length) return;
      [list[idx].order, list[tIdx].order] = [list[tIdx].order, list[idx].order];
      normalizeSubjectAudioOrder(subjectId);
      await persistAppState();
      renderAll();
    }

    function normalizeSubjectAudioOrder(subjectId) {
      appState.audios.filter(a => a.subjectId === subjectId).sort((a, b) => a.order - b.order).forEach((a, i) => { a.order = i; });
    }

    async function promptStartNewCycle(subjectId) {
      const prog = StudyEngine.getSubjectProgress(appState, subjectId);
      if (!prog.canStartNewCycle) return;
      const res = await openCustomDialog({
        title: `Iniciar Ciclo #${prog.currentCycleNumber + 1}?`,
        message: `O Ciclo #${prog.currentCycleNumber} de ${prog.subjectName} será salvo no histórico e os áudios serão reiniciados para revisão.`,
        confirmText: 'Iniciar Novo Ciclo'
      });
      if (!res.confirmed) return;
      const cycleAudioIds = appState.audios.filter(a => a.subjectId === subjectId).map(a => a.id);
      const outcome = StudyEngine.startNewSubjectCycle(appState, subjectId, true);
      if (outcome.ok) {
        if (cycleAudioIds.length > 0 && isNativeAudioActive()) {
          const np = getNativeAudioPlugin();
          if (np && typeof np.clearNativeIntervals === 'function') {
            await np.clearNativeIntervals({ audioIds: cycleAudioIds }).catch(() => {});
          }
        }
        await persistAppState(); renderAll(); showToast(`Ciclo #${outcome.newCycleNumber} iniciado!`);
      }
    }

    /* ==================== IMPORTAÇÃO E REPRODUTOR ==================== */
    function openImportModal(defaultSubId = null) {
      if (appState.subjects.length === 0) {
        showToast('Crie uma matéria primeiro.', 'warning');
        document.getElementById('btnOpenNewSubjectModal').click();
        return;
      }
      const sel = document.getElementById('selectImportTargetSubject');
      sel.innerHTML = appState.subjects.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('');
      if (defaultSubId) sel.value = defaultSubId;
      else if (selectedLibrarySubjectId) sel.value = selectedLibrarySubjectId;
      pendingImportFiles = [];
      document.getElementById('inputAudioFilesPicker').value = '';
      document.getElementById('importSelectedCountText').textContent = 'Nenhum arquivo selecionado';
      document.getElementById('importPendingFilesPreview').classList.add('hidden');
      document.getElementById('importPendingFilesPreview').innerHTML = '';
      document.getElementById('importAudioModal').classList.remove('hidden');
    }

    function probeAudioDuration(fileOrBlob) {
      return new Promise((resolve) => {
        try {
          const tempAudio = document.createElement('audio');
          const url = URL.createObjectURL(fileOrBlob);
          const timeout = setTimeout(() => { URL.revokeObjectURL(url); resolve(0); }, 5000);
          tempAudio.preload = 'metadata';
          tempAudio.onloadedmetadata = () => {
            clearTimeout(timeout);
            const d = (tempAudio.duration && isFinite(tempAudio.duration)) ? tempAudio.duration : 0;
            URL.revokeObjectURL(url);
            resolve(Number(d.toFixed(2)));
          };
          tempAudio.onerror = () => { clearTimeout(timeout); URL.revokeObjectURL(url); resolve(0); };
          tempAudio.src = url;
        } catch (e) { resolve(0); }
      });
    }

    function buildPlaybackQueueForAudio(audioObj) {
      let queueAudios = [];
      if (Array.isArray(interleavedQueueIds) && interleavedQueueIds.length > 0 && interleavedQueueIds.includes(audioObj.id)) {
        queueAudios = interleavedQueueIds.map(id => appState.audios.find(a => a.id === id)).filter(Boolean);
      } else {
        queueAudios = appState.audios.filter(a => a.subjectId === audioObj.subjectId).sort((a, b) => a.order - b.order);
      }
      return queueAudios.map(a => {
        const s = appState.subjects.find(x => x.id === a.subjectId);
        return {
          id: a.id,
          customName: a.customName,
          subjectName: s ? s.name : 'Matéria',
          relativePath: a.nativeRelativePath || LocalDB.buildRelativeAudioPath(a.id, a.originalFileName, a.mimeType)
        };
      });
    }

    function ensureSessionRecoveryCoordinator() {
      if (!sessionRecoveryCoordinator && isNativeAudioActive()) {
        sessionRecoveryCoordinator = AudioPlayerController.createSessionRecoveryCoordinator({
          state: appState,
          buildQueueFn: buildPlaybackQueueForAudio,
          nativePlugin: getNativeAudioPlugin(),
          persistStateFn: async () => persistAppState()
        });
      }
      return sessionRecoveryCoordinator;
    }

    async function startPlayingAudio(audioId, autoStart = true) {
      const audioObj = appState.audios.find(a => a.id === audioId);
      if (!audioObj) return;

      // Registra interrupção do áudio anterior caso o usuário tenha trocado de faixa antes de concluir
      const prevActiveId = appState.playbackState.activeAudioId;
      if (prevActiveId && prevActiveId !== audioObj.id) {
        const prevAudio = appState.audios.find(a => a.id === prevActiveId);
        if (prevAudio && prevAudio.status !== 'completed') {
          const prevPos = isNativeAudioActive()
            ? (Number(appState.playbackState.currentTime) || Number(prevAudio.currentTime) || 0)
            : (Number(audioEl.currentTime) || Number(prevAudio.currentTime) || 0);
          if (prevPos >= 1.5 && typeof StudyEngine.recordAudioInterruption === 'function') {
            StudyEngine.recordAudioInterruption(prevAudio, {
              stoppedAtSec: prevPos,
              reason: 'manual_skip_app'
            });
          }
        }
      }

      const resumeTime = (typeof StudyEngine.resolveAudioResumePosition === 'function')
        ? StudyEngine.resolveAudioResumePosition(audioObj)
        : ((audioObj.status !== 'completed' && audioObj.currentTime > 0 && audioObj.currentTime < audioObj.duration - 0.5) ? audioObj.currentTime : 0);
      loopPointA = null;
      loopPointB = null;
      appState.playbackState.activeAudioId = audioObj.id;
      appState.playbackState.activeSubjectId = audioObj.subjectId;
      appState.playbackState.currentTime = resumeTime;
      lastAudioTickTime = resumeTime;

      // NO ANDROID NATIVO: SOMENTE O EXOPLAYER (StudyAudioNative) REPRODUZ — NUNCA ACIONA HTML5 JUNTO!
      if (isNativeAudioActive()) {
        try {
          audioEl.pause();
          audioEl.removeAttribute('src');

          let queueAudios = [];
          if (Array.isArray(interleavedQueueIds) && interleavedQueueIds.length > 0 && interleavedQueueIds.includes(audioObj.id)) {
            queueAudios = interleavedQueueIds.map(id => appState.audios.find(a => a.id === id)).filter(Boolean);
          } else {
            queueAudios = appState.audios.filter(a => a.subjectId === audioObj.subjectId).sort((a, b) => a.order - b.order);
          }

          await getNativeAudioPlugin().loadQueueAndPlay({
            queue: queueAudios.map(a => {
              const s = appState.subjects.find(x => x.id === a.subjectId);
              return {
                id: a.id,
                customName: a.customName,
                subjectName: s ? s.name : 'Matéria',
                relativePath: a.nativeRelativePath || LocalDB.buildRelativeAudioPath(a.id, a.originalFileName, a.mimeType)
              };
            }),
            startIndex: Math.max(0, queueAudios.findIndex(a => a.id === audioObj.id)),
            startPositionSec: resumeTime,
            playbackRate: Number(appState.playbackState.playbackRate) || 1.0,
            autoPlay: autoStart,
            repeatMode: appState.playbackState.repeatMode || "none",
            autoPlayNext: appState.playbackState.autoPlayNext !== false
          });

          appState.playbackState.isPlaying = Boolean(autoStart);
          await persistAppState();
          renderAll();
        } catch (err) {
          appState.playbackState.isPlaying = false;
          showToast('Erro no player nativo Media3: ' + (err && err.message ? err.message : String(err)), 'error');
          renderAll();
        }
        return;
      }

      // FALLBACK EXCLUSIVO PARA NAVEGADOR WEB (HTML5 Audio)
      const blob = await LocalDB.getAudioBlob(audioId, { relativePath: audioObj.nativeRelativePath, mimeType: audioObj.mimeType });
      if (!blob) { showToast('Arquivo de áudio não encontrado no armazenamento local.', 'error'); return; }
      if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = URL.createObjectURL(blob);
      audioEl.src = currentObjectUrl;
      audioEl.playbackRate = Number(appState.playbackState.playbackRate) || 1.0;
      audioEl.currentTime = resumeTime;

      await persistAppState();
      renderAll();
      if (autoStart) { try { await audioEl.play(); } catch (e) { showToast('Toque em Play para iniciar.', 'info'); } }
      syncMediaSession();
    }

    function playNextPendingInSubject(subjectId) {
      const subAudios = appState.audios.filter(a => a.subjectId === subjectId).sort((a, b) => a.order - b.order);
      if (subAudios.length === 0) { showToast('Importe áudios para esta matéria primeiro.', 'warning'); return; }
      const next = subAudios.find(a => a.status !== 'completed') || subAudios[0];
      startPlayingAudio(next.id, true);
      document.getElementById('fullPlayerModal').classList.remove('hidden');
    }

    function stopPlaybackAndClear() {
      if (isNativeAudioActive()) {
        getNativeAudioPlugin().stop().catch(e => console.warn("Aviso ao parar player nativo:", e && e.message ? e.message : e));
      }
      audioEl.pause();
      audioEl.removeAttribute('src');
      appState.playbackState.activeAudioId = null;
      appState.playbackState.activeSubjectId = null;
      appState.playbackState.currentTime = 0;
      appState.playbackState.isPlaying = false;
      lastAudioTickTime = null;
      renderPlayerUI();
    }

    audioEl.addEventListener('timeupdate', () => {
      const audioObj = appState.audios.find(a => a.id === appState.playbackState.activeAudioId);
      if (!audioObj) return;
      const nowTime = audioEl.currentTime || 0;
      const rate = audioEl.playbackRate || 1.0;

      if (!audioEl.paused && lastAudioTickTime !== null && nowTime > lastAudioTickTime) {
        const prevUnique = StudyEngine.calculateUniqueListenedSeconds(audioObj.listenedIntervals || [], audioObj.duration);
        audioObj.listenedIntervals = StudyEngine.recordPlaybackTick(audioObj.listenedIntervals || [], lastAudioTickTime, nowTime, rate);
        const newUnique = StudyEngine.calculateUniqueListenedSeconds(audioObj.listenedIntervals, audioObj.duration);
        if (newUnique > prevUnique) recordDailyStudySeconds(audioObj.subjectId, audioObj.id, newUnique - prevUnique);
      }

      lastAudioTickTime = nowTime;
      audioObj.currentTime = nowTime;
      appState.playbackState.currentTime = nowTime;
      appState.playbackState.updatedAt = new Date().toISOString();

      if (audioObj.status !== 'completed') {
        audioObj.status = StudyEngine.evaluateAudioCompletion({
          duration: audioObj.duration, currentTime: nowTime, listenedIntervals: audioObj.listenedIntervals || [], reachedNaturalEnd: false
        }).status;
        if (audioObj.lastInterruption && typeof StudyEngine.reconcileAudioInterruption === 'function') {
          StudyEngine.reconcileAudioInterruption(audioObj);
        }
      }
      // Execução do Loop A-B (Repete apenas entre Ponto A e Ponto B)
      if (loopPointA !== null && loopPointB !== null && loopPointB > loopPointA && nowTime >= loopPointB) {
        lastAudioTickTime = loopPointA;
        audioEl.currentTime = loopPointA;
      }

      renderPlayerUI();
      syncMediaSession();
    });

    audioEl.addEventListener('seeking', () => { lastAudioTickTime = audioEl.currentTime || 0; });
    audioEl.addEventListener('play', () => { lastAudioTickTime = audioEl.currentTime || 0; appState.playbackState.isPlaying = true; renderPlayerUI(); syncMediaSession(); });
    audioEl.addEventListener('pause', () => { lastAudioTickTime = audioEl.currentTime || 0; lastPausedTimestampMs = Date.now(); appState.playbackState.isPlaying = false; persistAppState(); renderPlayerUI(); syncMediaSession(); });

    audioEl.addEventListener('ended', async () => {
      const audioObj = appState.audios.find(a => a.id === appState.playbackState.activeAudioId);
      if (!audioObj) return;
      if (lastAudioTickTime !== null && audioObj.duration >= lastAudioTickTime) {
        audioObj.listenedIntervals = StudyEngine.recordPlaybackTick(audioObj.listenedIntervals || [], lastAudioTickTime, audioObj.duration, audioEl.playbackRate || 1.0);
      }
      const check = StudyEngine.evaluateAudioCompletion({
        duration: audioObj.duration, currentTime: audioObj.duration, listenedIntervals: audioObj.listenedIntervals || [], reachedNaturalEnd: true
      });

      if (check.isCompleted) {
        audioObj.status = 'completed';
        audioObj.completedAt = new Date().toISOString();
        audioObj.currentTime = 0;
        // Agenda Revisão Espaçada somente se o usuário manteve o recurso ativado em Ajustes
        const srsUpdated = handleCompletedAudioSpacedReview(audioObj);
        showToast(srsUpdated ? `"${audioObj.customName}" concluído! Revisão espaçada agendada.` : `"${audioObj.customName}" concluído!`);
        if (appState.settings && appState.settings.activeRecallEnabled !== false) {
          openActiveRecallModal(audioObj);
        }
      } else {
        audioObj.status = check.status;
        showToast(`"${audioObj.customName}" terminou com lacunas (${check.coverageRatio}%). Não concluído.`, 'warning');
      }

      await persistAppState();
      renderAll();

      const prog = StudyEngine.getSubjectProgress(appState, audioObj.subjectId);
      if (prog.canStartNewCycle && appState.settings.notificationsEnabled) {
        triggerLocalNotification(`Parabéns! Você concluiu todos os áudios de ${prog.subjectName}. Um novo ciclo de revisão está disponível!`);
      }

      if (appState.playbackState.repeatMode === 'one') {
        audioEl.currentTime = 0; lastAudioTickTime = 0; audioEl.play(); return;
      }
      if (sleepTimerMode === 'end_track') {
        clearSleepTimer();
        showToast('Temporizador de sono: reprodução pausada ao fim do áudio.', 'info');
        return;
      }
      if (appState.playbackState.autoPlayNext) {
        if (Array.isArray(interleavedQueueIds) && interleavedQueueIds.length > 0) {
          const iIdx = interleavedQueueIds.indexOf(audioObj.id);
          if (iIdx !== -1 && iIdx + 1 < interleavedQueueIds.length) {
            startPlayingAudio(interleavedQueueIds[iIdx + 1], true);
            return;
          } else {
            interleavedQueueIds = null;
            if (appState && appState.playbackState) appState.playbackState.interleavedQueueIds = null;
            showToast('Fila de Revisão Intercalada concluída!', 'info');
            renderPlayerUI();
            return;
          }
        }
        const list = prog.audios;
        const idx = list.findIndex(a => a.id === audioObj.id);
        if (idx !== -1 && idx + 1 < list.length) startPlayingAudio(list[idx + 1].id, true);
        else if (appState.playbackState.repeatMode === 'all' && list.length > 0) startPlayingAudio(list[0].id, true);
      }
    });

    function recordDailyStudySeconds(subjectId, audioId, secondsDelta) {
      const todayISO = getLocalDateISO(new Date());
      if (!Array.isArray(appState.studyLogs)) appState.studyLogs = [];
      let log = appState.studyLogs.find(l => l.dateISO === todayISO && l.subjectId === subjectId);
      if (!log) {
        log = { id: 'log_' + Date.now(), dateISO: todayISO, subjectId, audioId, secondsListened: 0, timestamp: new Date().toISOString() };
        appState.studyLogs.push(log);
      }
      log.secondsListened = Number((log.secondsListened + secondsDelta).toFixed(2));
    }

    // Atualizador visual independente de 250ms (SOMENTE visual — nunca grava listenedIntervals nem studyLogs)
    let visualProgressTimer = null;
    let visualAnchorAudioId = null;
    let visualAnchorPosSec = 0;
    let visualAnchorWallMs = 0;

    function stopVisualProgressLoop() {
      if (visualProgressTimer) {
        clearInterval(visualProgressTimer);
        visualProgressTimer = null;
      }
    }

    function syncVisualProgressAnchor(audioId, posSec, isPlayingNow) {
      visualAnchorAudioId = audioId || null;
      visualAnchorPosSec = Math.max(0, Number(posSec) || 0);
      visualAnchorWallMs = Date.now();
      if (isNativeAudioActive() && isPlayingNow && audioId && document.visibilityState === 'visible') {
        if (!visualProgressTimer) {
          visualProgressTimer = setInterval(() => {
            if (!isNativeAudioActive() || !appState.playbackState.isPlaying || document.visibilityState !== 'visible') {
              stopVisualProgressLoop();
              return;
            }
            const activeId = appState.playbackState.activeAudioId;
            if (!activeId || activeId !== visualAnchorAudioId) return;
            const aObj = appState.audios.find(a => a.id === activeId);
            if (!aObj) return;
            const dur = aObj.duration || 1;
            const rate = Number(appState.playbackState.playbackRate) || 1;
            const elapsedSec = Math.max(0, (Date.now() - visualAnchorWallMs) / 1000);
            const visualCur = Math.min(dur, visualAnchorPosSec + (elapsedSec * rate));
            const visualPct = Math.min(100, Math.max(0, (visualCur / dur) * 100));
            const sub = appState.subjects.find(s => s.id === aObj.subjectId);
            const barEl = document.getElementById('miniPlayerProgressBar');
            if (barEl) barEl.style.width = visualPct + '%';
            const metaEl = document.getElementById('miniPlayerMeta');
            if (metaEl) metaEl.textContent = (sub ? sub.name : 'Matéria') + ' • ' + formatSecondsMMSS(visualCur) + ' / ' + formatSecondsMMSS(dur);
            const timeEl = document.getElementById('fullPlayerCurrentTime');
            if (timeEl) timeEl.textContent = formatSecondsMMSS(visualCur);
            const drvTimeEl = document.getElementById('drivingModeTime');
            if (drvTimeEl) drvTimeEl.textContent = formatSecondsMMSS(visualCur) + ' / ' + formatSecondsMMSS(dur);
            const sliderEl = document.getElementById('fullPlayerSeekSlider');
            if (sliderEl && !isUserSeekingSlider) { sliderEl.max = String(dur); sliderEl.value = String(visualCur); }
          }, 250);
        }
      } else {
        stopVisualProgressLoop();
      }
    }

    function renderPlayerUI() {
      if (!interleavedQueueIds && appState && appState.playbackState && Array.isArray(appState.playbackState.interleavedQueueIds) && appState.playbackState.interleavedQueueIds.length > 0) {
        interleavedQueueIds = appState.playbackState.interleavedQueueIds.slice();
      }
      const activeId = appState.playbackState.activeAudioId;
      const audioObj = appState.audios.find(a => a.id === activeId);
      const isPlaying = isNativeAudioActive() ? Boolean(appState.playbackState.isPlaying && activeId) : (!audioEl.paused && Boolean(activeId));

      document.getElementById('iconMiniPlay').classList.toggle('hidden', isPlaying);
      document.getElementById('iconMiniPause').classList.toggle('hidden', !isPlaying);
      document.getElementById('iconFullPlay').classList.toggle('hidden', isPlaying);
      document.getElementById('iconFullPause').classList.toggle('hidden', !isPlaying);

      const rate = Number(appState.playbackState.playbackRate) || 1;
      document.getElementById('btnMiniSpeed').textContent = `${String(rate).replace('.', ',')}x`;
      document.querySelectorAll('.speed-btn').forEach(btn => {
        btn.classList.toggle('active', Number(btn.getAttribute('data-speed-rate')) === rate);
      });

      document.getElementById('btnToggleAutoPlayNext').textContent = `Sequência Automática: ${appState.playbackState.autoPlayNext ? 'ON' : 'OFF'}`;
      const repLabels = { none: 'Repetir: Não', one: 'Repetir: 1 Áudio', all: 'Repetir: Lista' };
      document.getElementById('btnToggleRepeatMode').textContent = repLabels[appState.playbackState.repeatMode] || 'Repetir: Não';

      if (!audioObj) {
        document.getElementById('miniPlayerTitle').textContent = 'Nenhum áudio em reprodução';
        document.getElementById('miniPlayerMeta').textContent = 'Toque em um áudio na Biblioteca';
        document.getElementById('miniPlayerProgressBar').style.width = '0%';
        document.getElementById('miniPlayerCover').innerHTML = '♫';
        document.getElementById('fullPlayerCoverArt').innerHTML = '♫';
        return;
      }

      const sub = appState.subjects.find(s => s.id === audioObj.subjectId);
      const cover = audioObj.coverImage || (sub ? sub.coverImage : null);
      const color = sub ? sub.color : '#71717a';
      const cur = isNativeAudioActive() ? (appState.playbackState.currentTime || audioObj.currentTime || 0) : (audioEl.currentTime || audioObj.currentTime || 0);
      const dur = audioObj.duration || audioEl.duration || 1;
      const posPct = Math.min(100, Math.max(0, (cur / dur) * 100));

      const evalCheck = StudyEngine.evaluateAudioCompletion({
        duration: dur, currentTime: cur, listenedIntervals: audioObj.listenedIntervals || [], reachedNaturalEnd: audioObj.status === 'completed'
      });

      document.getElementById('miniPlayerCover').innerHTML = getCoverHtml(cover, color, audioObj.customName);
      document.getElementById('miniPlayerTitle').textContent = audioObj.customName;
      document.getElementById('miniPlayerMeta').textContent = `${sub ? sub.name : 'Matéria'} • ${formatSecondsMMSS(cur)} / ${formatSecondsMMSS(dur)}`;
      document.getElementById('miniPlayerProgressBar').style.width = `${posPct}%`;

      document.getElementById('fullPlayerCoverArt').innerHTML = getCoverHtml(cover, color, audioObj.customName);
      document.getElementById('fullPlayerSubjectName').textContent = sub ? `${sub.name} • Ciclo #${sub.currentCycleNumber || 1}` : 'Matéria';
      document.getElementById('fullPlayerAudioTitle').textContent = audioObj.customName;
      document.getElementById('fullPlayerOriginalFile').textContent = audioObj.originalFileName;
      document.getElementById('fullPlayerCurrentTime').textContent = formatSecondsMMSS(cur);
      syncVisualProgressAnchor(audioObj.id, cur, isPlaying);

      // Bloco 3: Botão e tela de Modo Direção / Academia (alto contraste + botões grandes)
      (function renderDrivingModeUI() {
        const autoNextBtn = document.getElementById('btnToggleAutoPlayNext');
        if (autoNextBtn && autoNextBtn.parentNode && !document.getElementById('btnOpenDrivingMode')) {
          const drvBtn = document.createElement('button');
          drvBtn.type = 'button';
          drvBtn.id = 'btnOpenDrivingMode';
          drvBtn.textContent = 'Modo Direção / Academia';
          drvBtn.style.cssText = 'width:100%;margin-top:8px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.22);background:#18181c;color:#f4f4f5;font-size:13px;font-weight:700;cursor:pointer;';
          drvBtn.onclick = () => {
            const ov = document.getElementById('drivingModeOverlay');
            if (ov) ov.style.display = 'flex';
          };
          autoNextBtn.parentNode.parentNode.insertBefore(drvBtn, autoNextBtn.parentNode.nextSibling);
        }

        let overlay = document.getElementById('drivingModeOverlay');
        if (!overlay) {
          overlay = document.createElement('div');
          overlay.id = 'drivingModeOverlay';
          overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#000000;color:#ffffff;display:none;flex-direction:column;justify-content:space-between;padding:24px 20px calc(28px + env(safe-area-inset-bottom, 0px));box-sizing:border-box;';
          overlay.innerHTML =
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">' +
              '<div id="drivingModeSubject" style="font-size:15px;font-weight:700;color:#a1a1aa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Matéria</div>' +
              '<button type="button" id="btnCloseDrivingMode" style="padding:10px 18px;border-radius:12px;border:2px solid #ffffff;background:#18181c;color:#ffffff;font-size:15px;font-weight:800;cursor:pointer;">Sair</button>' +
            '</div>' +
            '<div style="text-align:center;padding:12px 4px;">' +
              '<div id="drivingModeTitle" style="font-size:22px;font-weight:800;line-height:1.25;color:#ffffff;margin-bottom:10px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">Áudio</div>' +
              '<div id="drivingModeTime" style="font-size:30px;font-weight:800;font-variant-numeric:tabular-nums;color:#fcd34d;">00:00 / 00:00</div>' +
            '</div>' +
            '<div style="display:flex;flex-direction:column;gap:16px;align-items:center;width:100%;">' +
              '<button type="button" id="btnDrivingPlayPause" style="width:132px;height:132px;border-radius:999px;border:none;background:#ffffff;color:#000000;font-size:24px;font-weight:900;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 8px 30px rgba(255,255,255,0.22);">PLAY</button>' +
              '<div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;width:100%;">' +
                '<button type="button" id="btnDrivingBack15" style="height:76px;border-radius:16px;border:2px solid rgba(255,255,255,0.28);background:#18181c;color:#ffffff;font-size:22px;font-weight:800;cursor:pointer;">-15s</button>' +
                '<button type="button" id="btnDrivingFwd15" style="height:76px;border-radius:16px;border:2px solid rgba(255,255,255,0.28);background:#18181c;color:#ffffff;font-size:22px;font-weight:800;cursor:pointer;">+15s</button>' +
              '</div>' +
              '<div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;width:100%;">' +
                '<button type="button" id="btnDrivingPrev" style="height:76px;border-radius:16px;border:2px solid rgba(255,255,255,0.28);background:#18181c;color:#ffffff;font-size:20px;font-weight:800;cursor:pointer;">Anterior</button>' +
                '<button type="button" id="btnDrivingNext" style="height:76px;border-radius:16px;border:2px solid rgba(255,255,255,0.28);background:#18181c;color:#ffffff;font-size:20px;font-weight:800;cursor:pointer;">Próxima</button>' +
              '</div>' +
            '</div>';
          document.body.appendChild(overlay);
          document.getElementById('btnCloseDrivingMode').onclick = () => { overlay.style.display = 'none'; };
          document.getElementById('btnDrivingPlayPause').onclick = () => {
            const fullBtn = document.getElementById('btnFullPlayPause');
            if (fullBtn) fullBtn.click();
          };
          document.getElementById('btnDrivingBack15').onclick = () => seekRelative(-15);
          document.getElementById('btnDrivingFwd15').onclick = () => seekRelative(15);
          document.getElementById('btnDrivingPrev').onclick = () => skipTrack(-1);
          document.getElementById('btnDrivingNext').onclick = () => skipTrack(1);
        }

        const drvSub = document.getElementById('drivingModeSubject');
        const drvTitle = document.getElementById('drivingModeTitle');
        const drvTime = document.getElementById('drivingModeTime');
        const drvPlay = document.getElementById('btnDrivingPlayPause');
        if (drvSub) drvSub.textContent = sub ? sub.name : 'Matéria';
        if (drvTitle) drvTitle.textContent = audioObj.customName;
        if (drvTime) drvTime.textContent = formatSecondsMMSS(cur) + ' / ' + formatSecondsMMSS(dur);
        if (drvPlay) drvPlay.textContent = isPlaying ? 'PAUSAR' : 'TOCAR';
      })();

      // Observação visual de interrupção (independente do progresso normal; some apenas após conclusão natural)
      (function renderInterruptionNotice() {
        const anchorEl = document.getElementById('fullPlayerOriginalFile');
        if (!anchorEl || !anchorEl.parentNode) return;
        let noticeEl = document.getElementById('fullPlayerInterruptionNotice');
        if (!noticeEl) {
          noticeEl = document.createElement('div');
          noticeEl.id = 'fullPlayerInterruptionNotice';
          noticeEl.style.cssText = 'margin-top:6px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.35;background:rgba(245,158,11,0.14);color:#fcd34d;border:1px solid rgba(245,158,11,0.35);display:none;cursor:pointer;';
          anchorEl.parentNode.insertBefore(noticeEl, anchorEl.nextSibling);
        }
        if (audioObj.lastInterruption && typeof StudyEngine.reconcileAudioInterruption === 'function') {
          StudyEngine.reconcileAudioInterruption(audioObj);
        }
        const intr = (audioObj.status !== 'completed' && audioObj.lastInterruption && Number(audioObj.lastInterruption.stoppedAtSec) > 0)
          ? audioObj.lastInterruption
          : null;
        const gapInfo = (audioObj.status !== 'completed' && typeof StudyEngine.getFirstGapInfo === 'function')
          ? StudyEngine.getFirstGapInfo(audioObj)
          : null;
        if (gapInfo) {
          const gStart = formatSecondsMMSS(gapInfo.startSec);
          const gEnd = formatSecondsMMSS(gapInfo.endSec);
          noticeEl.textContent = 'Lacuna em ' + gStart + ' → ' + gEnd + ' · Toque para ir até lá';
          noticeEl.title = 'Toque para ir diretamente para o trecho faltante da aula';
          noticeEl.style.display = 'block';
          noticeEl.onclick = function () {
            const target = Math.max(0, Number((gapInfo.startSec - 1.5).toFixed(3)));
            if (isNativeAudioActive()) {
              getNativeAudioPlugin().seekTo({ positionSec: target }).catch(() => {});
            } else if (audioEl) {
              audioEl.currentTime = target;
            }
            appState.playbackState.currentTime = target;
            lastAudioTickTime = target;
            renderPlayerUI();
          };
        } else if (intr) {
          const stopStr = formatSecondsMMSS(intr.stoppedAtSec);
          const contStr = formatSecondsMMSS(intr.continuousUntilSec || 0);
          noticeEl.textContent = 'Interrompido em ' + stopStr + ' · Ouvido sem interrupção até ' + contStr;
          noticeEl.title = 'Toque para voltar ao ponto onde a aula foi interrompida';
          noticeEl.style.display = 'block';
          noticeEl.onclick = function () {
            const target = typeof StudyEngine.resolveAudioResumePosition === 'function'
              ? StudyEngine.resolveAudioResumePosition(audioObj)
              : intr.stoppedAtSec;
            if (isNativeAudioActive()) {
              getNativeAudioPlugin().seekTo({ positionSec: target }).catch(() => {});
            } else if (audioEl) {
              audioEl.currentTime = target;
            }
            appState.playbackState.currentTime = target;
            lastAudioTickTime = target;
            renderPlayerUI();
          };
        } else {
          noticeEl.style.display = 'none';
          noticeEl.onclick = null;
        }
      })();
      document.getElementById('fullPlayerTotalDuration').textContent = formatSecondsMMSS(dur);

      if (!isUserSeekingSlider) {
        const slider = document.getElementById('fullPlayerSeekSlider');
        slider.max = String(dur);
        slider.value = String(cur);
      }

      const statusLabels = { completed: 'Concluído', in_progress: 'Em andamento', pending: 'Pendente' };
      document.getElementById('fullPlayerStatusBadge').textContent = statusLabels[audioObj.status] || 'Pendente';
      document.getElementById('fullPlayerRealListenedBadge').textContent = `Cobertura: ${evalCheck.coverageRatio}%${evalCheck.hasInternalGaps ? ' (c/ lacuna)' : ''}`;
      renderTacticalPlayerTools(audioObj);
    }

    function renderTacticalPlayerTools(audioObj) {
      const interBadge = document.getElementById('interleavedModeBadge');
      if (interBadge) {
        if (Array.isArray(interleavedQueueIds) && interleavedQueueIds.length > 0 && audioObj) {
          const pos = interleavedQueueIds.indexOf(audioObj.id);
          interBadge.classList.remove('hidden');
          document.getElementById('interleavedModeText').textContent = `Modo Intercalado: faixa ${pos >= 0 ? pos + 1 : 1} de ${interleavedQueueIds.length}`;
        } else {
          interBadge.classList.add('hidden');
        }
      }
      const btnA = document.getElementById('btnLoopA');
      const btnB = document.getElementById('btnLoopB');
      btnA.textContent = loopPointA !== null ? `A: ${formatSecondsMMSS(loopPointA)}` : 'Ponto A';
      btnB.textContent = loopPointB !== null ? `B: ${formatSecondsMMSS(loopPointB)}` : 'Ponto B';
      btnA.classList.toggle('active', loopPointA !== null);
      btnB.classList.toggle('active', loopPointB !== null);

      const listEl = document.getElementById('fullPlayerBookmarksList');
      const countEl = document.getElementById('bookmarksCountBadge');
      const bms = (audioObj && Array.isArray(audioObj.bookmarks)) ? audioObj.bookmarks : [];
      countEl.textContent = String(bms.length);

      if (bms.length === 0) {
        listEl.innerHTML = `<span style="font-size:11px; color:#71717a; font-style:italic;">Nenhum ponto marcado ainda.</span>`;
        return;
      }

      listEl.innerHTML = bms.map(bm => `
        <div class="bookmark-row">
          <button type="button" data-jump-bm="${bm.timeSec}" style="flex:1; text-align:left; color:#f4f4f5; font-weight:700;">
            <span style="color:#eab308; font-family:monospace;">${formatSecondsMMSS(bm.timeSec)}</span> — ${escapeHtml(bm.note)}
          </button>
          <button type="button" data-del-bm="${escapeHtml(bm.id)}" style="color:#ef4444; font-weight:800; padding:2px 6px;">✕</button>
        </div>
      `).join('');

      listEl.querySelectorAll('[data-jump-bm]').forEach(btn => {
        btn.onclick = async () => {
          const sec = Number(btn.getAttribute('data-jump-bm')) || 0;
          await seekActivePlayerTo(sec);
        };
      });
      listEl.querySelectorAll('[data-del-bm]').forEach(btn => {
        btn.onclick = async () => {
          const bmId = btn.getAttribute('data-del-bm');
          audioObj.bookmarks = (audioObj.bookmarks || []).filter(x => x.id !== bmId);
          await persistAppState();
          renderPlayerUI();
          renderLibrarySubjectDetail();
        };
      });
    }

    async function cycleAudioDifficulty(audioId) {
      const audio = appState.audios.find(a => a.id === audioId);
      if (!audio) return;
      const order = ['normal', 'critico', 'atencao', 'dominado'];
      const cur = audio.difficulty || 'normal';
      audio.difficulty = order[(order.indexOf(cur) + 1) % order.length];
      await persistAppState();
      renderLibrarySubjectDetail();
      const labels = { normal: 'Normal', critico: 'Crítico (Revisão Prioritária)', atencao: 'Atenção', dominado: 'Dominado' };
      showToast(`Nível atualizado para: ${labels[audio.difficulty]}`, 'info');
    }

    /* ==================== RECORDAÇÃO ATIVA, INTERCALAÇÃO E POMODORO ==================== */
    function openActiveRecallModal(audioObj) {
      pendingRecallAudioId = audioObj.id;
      selectedRecallScore = 2;
      document.getElementById('recallAudioSubtitle').textContent = `Áudio concluído: ${audioObj.customName}`;
      document.getElementById('inputRecallNote').value = audioObj.lastRecallNote || '';
      document.querySelectorAll('[data-recall-score]').forEach(b => {
        b.classList.toggle('selected', Number(b.getAttribute('data-recall-score')) === 2);
      });
      document.getElementById('activeRecallModal').classList.remove('hidden');
    }

    function startInterleavedReviewSession() {
      const forcedDay = simulatedDaySelection === 'realtime' ? null : Number(simulatedDaySelection);
      const overview = StudyEngine.getTodayStudyOverview(appState, new Date(), forcedDay);
      const sourceSubjects = overview.todaySubjects.length > 0
        ? overview.todaySubjects
        : appState.subjects.map(s => StudyEngine.getSubjectProgress(appState, s.id));

      const buckets = sourceSubjects
        .map(p => p.audios.filter(a => a.status !== 'completed'))
        .filter(list => list.length > 0);

      if (buckets.length === 0) {
        showToast('Não há áudios pendentes disponíveis para montar uma fila intercalada.', 'warning');
        return;
      }

      // Interleaving (Round-robin): 1 áudio da Matéria A -> 1 da Matéria B -> 1 da Matéria C...
      const queue = [];
      let round = 0;
      let added = true;
      while (added) {
        added = false;
        for (const list of buckets) {
          if (round < list.length) {
            queue.push(list[round].id);
            added = true;
          }
        }
        round++;
      }

      interleavedQueueIds = queue;
      if (appState && appState.playbackState) appState.playbackState.interleavedQueueIds = Array.isArray(queue) ? queue.slice() : null;
      startPlayingAudio(queue[0], true);
      document.getElementById('fullPlayerModal').classList.remove('hidden');
      showToast(`Revisão Intercalada iniciada (${queue.length} áudios alternados entre ${buckets.length} matéria(s))!`);
    }

    function stopPomodoro(skipNativeCall = false) {
      if (pomoState.intervalId) { clearInterval(pomoState.intervalId); pomoState.intervalId = null; }
      pomoState.active = false;
      pomoState.phaseEndsAtMs = null;
      if (!skipNativeCall && isNativeAudioActive() && typeof getNativeAudioPlugin().stopPomodoro === 'function') {
        getNativeAudioPlugin().stopPomodoro().catch(e => console.warn('Erro ao parar Pomodoro nativo:', e && e.message ? e.message : e));
      }
      const txt = document.getElementById('pomodoroStatusText');
      if (txt) txt.textContent = 'Desligado';
      ['btnPomo25', 'btnPomo50'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.remove('active');
      });
    }

    async function startPomodoro(focusMin, breakMin) {
      stopPomodoro(true);
      pomoState.active = true;
      pomoState.phase = 'focus';
      pomoState.focusMin = focusMin;
      pomoState.breakMin = breakMin;
      pomoState.phaseEndsAtMs = Date.now() + focusMin * 60 * 1000;
      if (isNativeAudioActive() && typeof getNativeAudioPlugin().startPomodoro === 'function') {
        try {
          const res = await getNativeAudioPlugin().startPomodoro({ focusMin, breakMin });
          if (res && res.phaseEndsAtMs) pomoState.phaseEndsAtMs = Number(res.phaseEndsAtMs);
        } catch (err) {
          showToast('Erro ao iniciar Pomodoro nativo: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      }
      document.getElementById(focusMin === 25 ? 'btnPomo25' : 'btnPomo50').classList.add('active');
      updatePomodoroTick();
      pomoState.intervalId = setInterval(updatePomodoroTick, 1000);
      showToast(`Pomodoro Tático ${focusMin}/${breakMin} iniciado! Foco total.`);
    }

    function updatePomodoroTick() {
      if (!pomoState.active || !pomoState.phaseEndsAtMs) return;
      const remSec = Math.max(0, Math.ceil((pomoState.phaseEndsAtMs - Date.now()) / 1000));
      const txt = document.getElementById('pomodoroStatusText');
      // No Android nativo, o StudyAudioMediaService executa a pausa e transição mesmo com WebView suspensa
      if (remSec <= 0 && !isNativeAudioActive()) {
        if (pomoState.phase === 'focus') {
          pauseActivePlayer();
          pomoState.phase = 'break';
          pomoState.phaseEndsAtMs = Date.now() + pomoState.breakMin * 60 * 1000;
          triggerLocalNotification(`Bloco de ${pomoState.focusMin} min concluído! Áudio pausado para ${pomoState.breakMin} min de descanso neural.`);
          showToast(`Pausa Pomodoro (${pomoState.breakMin} min)! Descanse a mente para consolidar a memória.`, 'warning');
        } else {
          pomoState.phase = 'focus';
          pomoState.phaseEndsAtMs = Date.now() + pomoState.focusMin * 60 * 1000;
          showToast(`Descanso encerrado! Pronto para novo bloco de ${pomoState.focusMin} min.`, 'success');
        }
      }
      if (txt) {
        const label = pomoState.phase === 'focus' ? 'FOCO' : 'PAUSA';
        txt.textContent = `${label} ${formatSecondsMMSS(remSec)}`;
      }
    }

    function clearSleepTimer(skipNativeCall = false) {
      sleepTimerMode = 'off';
      sleepTimerExpiresAtMs = null;
      if (sleepTimerIntervalId) { clearInterval(sleepTimerIntervalId); sleepTimerIntervalId = null; }
      if (!skipNativeCall && isNativeAudioActive() && typeof getNativeAudioPlugin().setSleepTimer === 'function') {
        getNativeAudioPlugin().setSleepTimer({ mode: 'off', durationMin: 0 }).catch(e => console.warn('Erro ao limpar Sleep Timer nativo:', e && e.message ? e.message : e));
      }
      const sel = document.getElementById('selectSleepTimer');
      if (sel) sel.value = 'off';
      const lbl = document.getElementById('sleepTimerStatusLabel');
      if (lbl) lbl.classList.add('hidden');
    }

    function updateSleepTimerStatusUI() {
      const lbl = document.getElementById('sleepTimerStatusLabel');
      if (!lbl) return;
      if (sleepTimerMode === 'off') {
        lbl.classList.add('hidden');
      } else if (sleepTimerMode === 'end_track') {
        lbl.classList.remove('hidden');
        lbl.textContent = 'Temporizador ativo: pausará automaticamente ao fim deste áudio.';
      } else if (sleepTimerExpiresAtMs) {
        const remSec = Math.max(0, Math.ceil((sleepTimerExpiresAtMs - Date.now()) / 1000));
        if (remSec <= 0) {
          // No Android nativo, StudyAudioMediaService já pausou o ExoPlayer mesmo com tela bloqueada
          if (!isNativeAudioActive()) pauseActivePlayer();
          clearSleepTimer(true);
          showToast('Temporizador de sono encerrado. Reprodução pausada para proteger seu progresso.', 'info');
        } else {
          lbl.classList.remove('hidden');
          lbl.textContent = `Pausa automática em ${formatSecondsMMSS(remSec)}`;
        }
      }
    }

    function syncNativeTimersToUI() {
      const nt = appState && appState.playbackState && appState.playbackState.nativeTimers;
      if (!nt) return;
      if (nt.loopAB) {
        if (nt.loopAB.audioId && nt.loopAB.audioId === appState.playbackState.activeAudioId && nt.loopAB.pointASec >= 0 && nt.loopAB.pointBSec > nt.loopAB.pointASec) {
          loopPointA = Number(nt.loopAB.pointASec.toFixed(1));
          loopPointB = Number(nt.loopAB.pointBSec.toFixed(1));
        } else {
          loopPointA = null;
          loopPointB = null;
        }
      }
      if (nt.sleepTimer) {
        if (nt.sleepTimer.mode === 'off') {
          clearSleepTimer(true);
        } else {
          sleepTimerMode = nt.sleepTimer.mode;
          sleepTimerExpiresAtMs = nt.sleepTimer.expiresAtMs > 0 ? Number(nt.sleepTimer.expiresAtMs) : null;
          if (sleepTimerMode === 'timed' && sleepTimerExpiresAtMs && !sleepTimerIntervalId) {
            sleepTimerIntervalId = setInterval(updateSleepTimerStatusUI, 1000);
          }
          updateSleepTimerStatusUI();
        }
      }
      if (nt.pomodoro) {
        if (!nt.pomodoro.active) {
          stopPomodoro(true);
        } else {
          pomoState.active = true;
          pomoState.phase = nt.pomodoro.phase || 'focus';
          pomoState.focusMin = nt.pomodoro.focusMin || 25;
          pomoState.breakMin = nt.pomodoro.breakMin || 5;
          pomoState.phaseEndsAtMs = nt.pomodoro.phaseEndsAtMs > 0 ? Number(nt.pomodoro.phaseEndsAtMs) : null;
          if (!pomoState.intervalId) pomoState.intervalId = setInterval(updatePomodoroTick, 1000);
          updatePomodoroTick();
        }
      }
    }

    function syncMediaSession() {
      if (!('mediaSession' in navigator)) return;
      const audioObj = appState.audios.find(a => a.id === appState.playbackState.activeAudioId);
      if (!audioObj) return;
      const sub = appState.subjects.find(s => s.id === audioObj.subjectId);
      const cover = audioObj.coverImage || (sub ? sub.coverImage : null);
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: audioObj.customName,
          artist: sub ? sub.name : 'Minha Biblioteca',
          album: 'Foco Áudio Concursos',
          artwork: cover ? [{ src: cover, sizes: '360x360', type: 'image/jpeg' }] : []
        });
        navigator.mediaSession.playbackState = audioEl.paused ? 'paused' : 'playing';
        navigator.mediaSession.setActionHandler('play', () => audioEl.play());
        navigator.mediaSession.setActionHandler('pause', () => audioEl.pause());
        navigator.mediaSession.setActionHandler('seekbackward', () => seekRelative(-15));
        navigator.mediaSession.setActionHandler('seekforward', () => seekRelative(15));
        navigator.mediaSession.setActionHandler('previoustrack', () => skipTrack(-1));
        navigator.mediaSession.setActionHandler('nexttrack', () => skipTrack(1));
      } catch (e) { console.warn("Aviso técnico capturado:", e && e.message ? e.message : e); }
    }

    async function seekRelative(delta) {
      if (!appState.playbackState.activeAudioId) return;
      if (isNativeAudioActive()) {
        try {
          const res = await getNativeAudioPlugin().seekRelative({ deltaSec: delta });
          if (res && typeof res.positionSec === 'number') {
            appState.playbackState.currentTime = res.positionSec;
            lastAudioTickTime = res.positionSec;
          }
          renderPlayerUI();
        } catch (err) {
          showToast('Erro ao buscar posição no player nativo: ' + err.message, 'error');
        }
        return;
      }
      const dur = audioEl.duration || 0;
      const target = Math.max(0, Math.min(dur, (audioEl.currentTime || 0) + delta));
      lastAudioTickTime = target;
      audioEl.currentTime = target;
      renderPlayerUI();
    }

    function skipTrack(dir) {
      const activeId = appState.playbackState.activeAudioId;
      const cur = appState.audios.find(a => a.id === activeId);
      if (!cur) return;
      if (Array.isArray(interleavedQueueIds) && interleavedQueueIds.length > 0) {
        const nextIdx = interleavedQueueIds.indexOf(activeId) + dir;
        if (nextIdx >= 0 && nextIdx < interleavedQueueIds.length) startPlayingAudio(interleavedQueueIds[nextIdx], true);
        else showToast(dir > 0 ? 'Fim da fila intercalada.' : 'Início da fila intercalada.', 'info');
        return;
      }
      const list = appState.audios.filter(a => a.subjectId === cur.subjectId).sort((a, b) => a.order - b.order);
      const nextIdx = list.findIndex(a => a.id === activeId) + dir;
      if (nextIdx >= 0 && nextIdx < list.length) startPlayingAudio(list[nextIdx].id, true);
      else showToast(dir > 0 ? 'Último áudio da matéria.' : 'Primeiro áudio da matéria.', 'info');
    }

    async function triggerLocalNotification(text, title = 'Foco Áudio Concursos') {
      if (!appState.settings.notificationsEnabled) return;
      // Exibe aviso visual na interface
      document.getElementById('localNotificationText').textContent = text;
      document.getElementById('localNotificationBanner').classList.remove('hidden');

      // Dispara notificação nativa real no Android/iOS via @capacitor/local-notifications
      const localNotifPlugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
      if (localNotifPlugin && typeof localNotifPlugin.schedule === 'function') {
        try {
          const perm = await localNotifPlugin.checkPermissions();
          if (perm.display !== 'granted') {
            const req = await localNotifPlugin.requestPermissions();
            if (req.display !== 'granted') return;
          }
          await localNotifPlugin.schedule({
            notifications: [{
              id: Math.floor(Date.now() % 2147483000),
              title,
              body: text,
              schedule: { at: new Date(Date.now() + 300) }
            }]
          });
          return;
        } catch (err) {
          showToast('Aviso: falha ao agendar notificação nativa: ' + err.message, 'warning');
        }
      }

      // Fallback Web Notification API quando permitido no navegador
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try { new Notification(title, { body: text }); } catch (e) { console.warn("Aviso técnico capturado:", e && e.message ? e.message : e); }
      }
    }

    function runAutomatedSelfDiagnostic() {
      const out = document.getElementById('automatedSelfTestOutput');
      out.classList.remove('hidden');
      const lines = [];
      function addLine(ok, label, msg) {
        lines.push(`<div style="color:${ok ? '#1ed760' : '#ef4444'}">${ok ? '✔ [PASSOU]' : '✘ [FALHOU]'} <strong>${escapeHtml(label)}:</strong> ${escapeHtml(msg)}</div>`);
      }
      let ivGap = [];
      for (let t = 0; t < 50; t++) ivGap = StudyEngine.recordPlaybackTick(ivGap, t, t + 1, 1.0);
      for (let t = 51; t < 120; t++) ivGap = StudyEngine.recordPlaybackTick(ivGap, t, t + 1, 1.0);
      const rGap = StudyEngine.evaluateAudioCompletion({ duration: 120, currentTime: 120, listenedIntervals: ivGap, reachedNaturalEnd: true });
      addLine(!rGap.isCompleted && rGap.hasInternalGaps, 'Lacuna de 1s no meio', `Bloqueado (hasInternalGaps=${rGap.hasInternalGaps})`);

      let ivFull = [];
      for (let t = 0; t < 119; t++) ivFull = StudyEngine.recordPlaybackTick(ivFull, t, t + 1, 1.0);
      const rFull = StudyEngine.evaluateAudioCompletion({ duration: 120, currentTime: 119, listenedIntervals: ivFull, reachedNaturalEnd: true });
      addLine(rFull.isCompleted && !rFull.hasInternalGaps, 'Reprodução integral (~100%)', `Aprovado (isCompleted=${rFull.isCompleted})`);

      const tmp = StudyEngine.createInitialState();
      tmp.audios.push({ id: 'a1', subjectId: 's1', customName: 'T', duration: 100, currentTime: 42, status: 'in_progress', listenedIntervals: [[0, 42]] });
      tmp.playbackState = { activeAudioId: 'a1', currentTime: 42, isPlaying: true };
      const rec = StudyEngine.recoverAfterUnexpectedStop(tmp);
      addLine(rec.recovered && rec.resumePositionSec === 42 && rec.status === 'in_progress', 'Recuperação pós-Force Stop', 'Posição 42s restaurada sem conclusão falsa');
      out.innerHTML = lines.join('');
    }

    function bindUIEvents() {
      document.querySelectorAll('.nav-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.getAttribute('data-nav-tab')));
      });

      const toggleThemeFn = async () => {
        applyTheme(appState.settings.theme === 'dark' ? 'light' : 'dark');
        await persistAppState();
        renderAll();
      };
      document.getElementById('btnQuickThemeToggle').addEventListener('click', toggleThemeFn);
      document.getElementById('btnSettingsToggleTheme').addEventListener('click', toggleThemeFn);
      document.getElementById('selectSimulatedDay').addEventListener('change', (e) => { simulatedDaySelection = e.target.value; renderHomeTab(); });
      document.getElementById('btnGoToRoutineFromHome').addEventListener('click', () => switchTab('rotina'));
      document.getElementById('btnGoToLibraryFromHome').addEventListener('click', () => switchTab('biblioteca'));
      document.getElementById('btnResumeLastAudio').addEventListener('click', async () => {
        if (!appState.playbackState.activeAudioId) return;
        document.getElementById('fullPlayerModal').classList.remove('hidden');
        if (isNativeAudioActive()) {
          const smartRewindEnabled = appState.settings && appState.settings.smartRewindOnResume !== false;
          const smartRewindSec = Number(appState.settings && appState.settings.smartRewindSeconds) || 3;
          const shouldApplySmartRewind = Boolean(
            smartRewindEnabled &&
            ((!lastPausedTimestampMs) || (Date.now() - lastPausedTimestampMs) >= 4000) &&
            (Number(appState.playbackState.currentTime) || 0) > 0.5
          );
          try {
            const coord = ensureSessionRecoveryCoordinator();
            const res = await coord.recoverAndResumePlayback({
              autoPlay: true,
              applySmartRewind: shouldApplySmartRewind,
              smartRewindSeconds: smartRewindSec,
              resumeSessionId: currentResumeSessionId
            });
            if (!res || !res.ok) {
              showToast('Não foi possível retomar o áudio: ' + ((res && res.error) || 'erro desconhecido'), 'error');
            } else if (res.smartRewindApplied && res.rewindSecondsApplied > 0) {
              showToast(`Retrocesso inteligente: -${Math.round(res.rewindSecondsApplied)}s confirmados (${formatSecondsMMSS(res.confirmedPositionSec)}).`, 'info');
            }
            renderPlayerUI();
          } catch (err) {
            showToast('Erro ao retomar player nativo: ' + (err && err.message ? err.message : String(err)), 'error');
          }
          return;
        }
        await startPlayingAudio(appState.playbackState.activeAudioId, true);
      });

      document.getElementById('btnDismissNotification').addEventListener('click', () => document.getElementById('localNotificationBanner').classList.add('hidden'));
      document.getElementById('toggleNotificationsEnabled').addEventListener('change', async (e) => {
        appState.settings.notificationsEnabled = e.target.checked; await persistAppState();
      });
      document.getElementById('btnTriggerTestNotification').addEventListener('click', () => {
        triggerLocalNotification(StudyEngine.getTodayStudyOverview(appState, new Date()).summaryMessage);
      });
      document.getElementById('btnRequestPersistentStorage').addEventListener('click', async () => {
        await LocalDB.requestPersistentStorage(); await renderSettingsAndHardwareTab(); showToast('Persistência solicitada.');
      });
      document.getElementById('btnResetHardwareChecklist').addEventListener('click', async () => {
        appState.hardwareHomologation = {}; await persistAppState(); renderSettingsAndHardwareTab();
      });
      document.getElementById('btnRunAutomatedSelfTest').addEventListener('click', runAutomatedSelfDiagnostic);

      // Capas personalizadas para Nova Matéria
      document.getElementById('inputNewSubjectCoverFile').addEventListener('change', async (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        try {
          pendingNewSubjectCover = await processCoverImageFile(f);
          const safePreview = sanitizeCoverDataUrl(pendingNewSubjectCover); document.getElementById('newSubjectCoverPreview').innerHTML = safePreview ? `<img src="${escapeHtml(safePreview)}" alt="Prévia">` : '<span style="font-size:11px; color:var(--text-muted); text-align:center; padding:6px;">Imagem inválida</span>';
        } catch (err) { showToast('Erro ao carregar imagem.', 'error'); }
      });
      document.getElementById('btnClearNewSubjectCover').addEventListener('click', () => {
        pendingNewSubjectCover = null;
        document.getElementById('inputNewSubjectCoverFile').value = '';
        document.getElementById('newSubjectCoverPreview').innerHTML = `<span style="font-size:11px; color:var(--text-muted); text-align:center; padding:6px;">Sem capa</span>`;
      });

      // Capas dinâmicas para Matéria ou Áudio existente
      document.getElementById('inputDynamicCoverPicker').addEventListener('change', async (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f || !coverPickerTarget) return;
        try {
          const dataUrl = await processCoverImageFile(f);
          if (coverPickerTarget.type === 'subject') {
            const sub = appState.subjects.find(s => s.id === coverPickerTarget.id);
            if (sub) sub.coverImage = dataUrl;
          } else if (coverPickerTarget.type === 'audio') {
            const aud = appState.audios.find(a => a.id === coverPickerTarget.id);
            if (aud) aud.coverImage = dataUrl;
          }
          await persistAppState();
          renderAll();
          showToast('Imagem de capa atualizada!');
        } catch (err) { showToast('Erro ao processar imagem.', 'error'); }
        coverPickerTarget = null;
      });

      // Modal Nova Matéria
      const subjectModal = document.getElementById('subjectModal');
      document.getElementById('btnOpenNewSubjectModal').addEventListener('click', () => {
        document.getElementById('inputSubjectName').value = '';
        pendingNewSubjectCover = null;
        document.getElementById('newSubjectCoverPreview').innerHTML = `<span style="font-size:11px; color:var(--text-muted); text-align:center; padding:6px;">Sem capa</span>`;
        subjectModal.classList.remove('hidden');
      });
      const closeSubModal = () => subjectModal.classList.add('hidden');
      document.getElementById('btnCloseSubjectModal').addEventListener('click', closeSubModal);
      document.getElementById('btnCancelSubjectModal').addEventListener('click', closeSubModal);
      document.getElementById('btnSaveSubjectModal').addEventListener('click', async () => {
        const name = document.getElementById('inputSubjectName').value.trim();
        const color = document.getElementById('inputSubjectColor').value;
        if (!name) { showToast('Informe o nome da matéria.', 'warning'); return; }
        const newSub = {
          id: 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          name, color, coverImage: pendingNewSubjectCover, currentCycleNumber: 1, cycleStartedAt: new Date().toISOString()
        };
        appState.subjects.push(newSub);
        selectedLibrarySubjectId = newSub.id;
        await persistAppState();
        closeSubModal();
        renderAll();
        showToast(`Matéria "${name}" criada!`);
      });

      // Modal Importar Áudios (Android SAF nativo com Google Drive + Web fallback)
      const importModal = document.getElementById('importAudioModal');
      document.getElementById('btnOpenImportModal').addEventListener('click', () => openImportModal(selectedLibrarySubjectId));

      let importModalToken = 0;

      function setImportLoadingState(isLoading, message = 'Carregando e verificando áudios...') {
        const box = document.getElementById('importLoadingIndicator');
        const txt = document.getElementById('importLoadingText');
        const btnConfirm = document.getElementById('btnConfirmImportAudios');
        if (box) box.classList.toggle('hidden', !isLoading);
        if (txt) txt.textContent = message;
        if (btnConfirm) btnConfirm.disabled = isLoading;
      }

      async function cleanupUncommittedNativeImports(listToClean = null) {
        const source = Array.isArray(listToClean) ? listToClean : (pendingImportFiles || []);
        const toClean = source.filter(item => item && item.alreadyCopiedNative && item.nativeRelativePath);
        for (const item of toClean) {
          await LocalDB.deleteAudioBlob(item.id, { relativePath: item.nativeRelativePath }).catch(() => {});
        }
        if (!listToClean) pendingImportFiles = [];
      }

      const closeImpModal = async (discardPendingNative = false) => {
        importModalToken++;
        setImportLoadingState(false);
        if (discardPendingNative) {
          await cleanupUncommittedNativeImports();
          document.getElementById('inputAudioFilesPicker').value = '';
          document.getElementById('importSelectedCountText').textContent = 'Nenhum arquivo selecionado';
          document.getElementById('importPendingFilesPreview').classList.add('hidden');
          document.getElementById('importPendingFilesPreview').innerHTML = '';
        }
        importModal.classList.add('hidden');
      };
      document.getElementById('btnCloseImportModal').addEventListener('click', () => closeImpModal(true));
      document.getElementById('btnCancelImportModal').addEventListener('click', () => closeImpModal(true));

      function renderPendingImportPreviewList() {
        const previewEl = document.getElementById('importPendingFilesPreview');
        previewEl.innerHTML = '';
        if (pendingImportFiles.length === 0) {
          previewEl.classList.add('hidden');
          document.getElementById('importSelectedCountText').textContent = 'Nenhum arquivo selecionado';
          return;
        }
        previewEl.classList.remove('hidden');
        const loadingCount = pendingImportFiles.filter(x => x.loading).length;
        const readyCount = pendingImportFiles.filter(x => !x.loading && !x.failed).length;
        document.getElementById('importSelectedCountText').textContent = loadingCount > 0
          ? `Carregando... (${readyCount} de ${pendingImportFiles.length} pronto(s))`
          : `${readyCount} arquivo(s) prontos`;

        pendingImportFiles.forEach((item, idx) => {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex; gap:6px; align-items:center; padding:4px 6px; border-radius:8px; background:var(--bg-card); border:1px solid var(--border-subtle);';

          if (item.loading) {
            row.innerHTML = `
              <div class="import-spinner"></div>
              <span style="flex:1; min-width:0; font-size:12px; color:var(--text-primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(item.customName || item.originalFileName)}</span>
              <span style="font-size:10px; font-weight:700; color:var(--amber); flex-shrink:0;">Carregando...</span>
            `;
          } else if (item.failed) {
            row.innerHTML = `
              <span style="flex:1; min-width:0; font-size:12px; color:var(--danger); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">✕ ${escapeHtml(item.originalFileName)} (erro)</span>
              <button type="button" data-remove-pending-idx="${idx}" title="Remover" class="btn-mini-action" style="color:var(--danger); flex-shrink:0;">✕</button>
            `;
            row.querySelector('[data-remove-pending-idx]').addEventListener('click', () => {
              pendingImportFiles.splice(idx, 1);
              renderPendingImportPreviewList();
            });
          } else {
            const fmtBadge = item.detectedFormat && item.detectedFormat !== 'UNKNOWN'
              ? `<span style="font-size:10px; font-weight:700; padding:2px 6px; border-radius:6px; background:var(--accent-soft); color:var(--accent); flex-shrink:0;">${escapeHtml(item.detectedFormat)}</span>`
              : '';
            row.innerHTML = `<input type="text" value="${escapeHtml(item.customName)}" style="flex:1; min-width:0; font-size:12px; padding:6px 8px;">${fmtBadge}<span style="font-size:11px; color:var(--text-secondary); flex-shrink:0;">${formatSecondsMMSS(item.duration)}</span><button type="button" data-remove-pending-idx="${idx}" title="Remover este áudio" class="btn-mini-action" style="color:var(--danger); flex-shrink:0;">✕</button>`;
            row.querySelector('input').addEventListener('input', (ev) => { pendingImportFiles[idx].customName = ev.target.value; });
            row.querySelector('[data-remove-pending-idx]').addEventListener('click', async () => {
              const removed = pendingImportFiles.splice(idx, 1);
              await cleanupUncommittedNativeImports(removed);
              renderPendingImportPreviewList();
            });
          }
          previewEl.appendChild(row);
        });
      }

      if (isNativeAudioActive() && typeof getNativeAudioPlugin().addListener === 'function') {
        getNativeAudioPlugin().addListener('audioImportProgress', (ev) => {
          if (!ev || importModal.classList.contains('hidden')) return;
          if (ev.phase === 'started' && Array.isArray(ev.items)) {
            pendingImportFiles = ev.items.map(slot => ({
              loading: true,
              failed: false,
              originalFileName: slot.name || 'Áudio',
              customName: (slot.name || 'Áudio').replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ')
            }));
            renderPendingImportPreviewList();
          } else if (ev.phase === 'itemDone' && typeof ev.index === 'number' && ev.item) {
            const it = ev.item;
            if (it.ok) {
              pendingImportFiles[ev.index] = {
                loading: false,
                failed: false,
                alreadyCopiedNative: true,
                id: it.id,
                customName: it.customName || it.originalFileName,
                originalFileName: it.originalFileName,
                nativeRelativePath: it.nativeRelativePath,
                mimeType: it.mimeType || 'audio/mpeg',
                detectedFormat: it.detectedFormat || 'MP3',
                fileSize: Number(it.fileSize) || 0,
                duration: Number(it.duration) || 0,
                contentHash: it.contentHash || ''
              };
            } else {
              pendingImportFiles[ev.index] = {
                loading: false,
                failed: true,
                originalFileName: it.originalFileName || 'Arquivo',
                errorMessage: it.errorMessage || 'Falha ao importar'
              };
            }
            renderPendingImportPreviewList();
          }
        });
      }

      // No Android nativo: usa ACTION_OPEN_DOCUMENT (SAF / Google Drive) com cópia em streaming ANTES da duração!
      const labelImportPicker = document.getElementById('labelImportAudioPicker');
      if (labelImportPicker) {
        labelImportPicker.addEventListener('click', async (ev) => {
          if (!isNativeAudioActive()) return; // Na Web, segue normalmente para <input type="file">
          const plugin = getNativeAudioPlugin();
          if (!plugin || typeof plugin.pickAndImportAudios !== 'function') return;

          ev.preventDefault();
          const myToken = ++importModalToken;
          await cleanupUncommittedNativeImports();
          setImportLoadingState(true, 'Aguardando seleção e copiando áudios...');
          document.getElementById('importSelectedCountText').textContent = 'Abrindo seletor Android (Drive/Aparelho) e copiando...';
          LocalDB.beginOperationLock('import');
          try {
            const res = await plugin.pickAndImportAudios();
            if (myToken !== importModalToken || importModal.classList.contains('hidden')) {
              const stray = Array.isArray(res && res.imported) ? res.imported.map(it => ({ alreadyCopiedNative: true, id: it.id, nativeRelativePath: it.nativeRelativePath })) : [];
              await cleanupUncommittedNativeImports(stray);
              return;
            }
            if (!res || res.cancelled) {
              document.getElementById('importSelectedCountText').textContent = 'Nenhum arquivo selecionado';
              return;
            }
            const imported = Array.isArray(res.imported) ? res.imported : [];
            const failedList = Array.isArray(res.failed) ? res.failed : [];

            for (const fErr of failedList) {
              const msg = fErr.errorMessage || (typeof AudioImportUtils !== 'undefined'
                ? AudioImportUtils.formatImportErrorMessage(fErr.errorCode, fErr.originalFileName)
                : 'Falha ao importar arquivo.');
              showToast(msg, 'error');
            }

            pendingImportFiles = imported.map(it => ({
              alreadyCopiedNative: true,
              id: it.id,
              customName: it.customName || it.originalFileName,
              originalFileName: it.originalFileName,
              nativeRelativePath: it.nativeRelativePath,
              mimeType: it.mimeType || 'audio/mpeg',
              detectedFormat: it.detectedFormat || 'MP3',
              fileSize: Number(it.fileSize) || 0,
              duration: Number(it.duration) || 0,
              contentHash: it.contentHash || ''
            })).sort((a, b) => String(a.customName || a.originalFileName || '').localeCompare(String(b.customName || b.originalFileName || ''), 'pt-BR', { numeric: true, sensitivity: 'base' }));

            if (pendingImportFiles.length === 0) {
              document.getElementById('importSelectedCountText').textContent = failedList.length > 0
                ? `${failedList.length} arquivo(s) rejeitado(s) durante a verificação`
                : 'Nenhum arquivo válido selecionado';
              renderPendingImportPreviewList();
              return;
            }
            renderPendingImportPreviewList();
          } catch (safErr) {
            document.getElementById('importSelectedCountText').textContent = 'Erro ao acessar provedor de arquivos';
            showToast('Não foi possível acessar o seletor de arquivos: ' + (safErr && safErr.message ? safErr.message : String(safErr)), 'error');
          } finally {
            setImportLoadingState(false);
            LocalDB.endOperationLock('import');
          }
        });
      }

      // Fallback Web (<input type="file">) com detecção por magic bytes e mensagens específicas
      document.getElementById('inputAudioFilesPicker').addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []);
        pendingImportFiles = [];
        const previewEl = document.getElementById('importPendingFilesPreview');
        previewEl.innerHTML = '';
        if (files.length === 0) {
          document.getElementById('importSelectedCountText').textContent = 'Nenhum arquivo selecionado';
          previewEl.classList.add('hidden');
          return;
        }
        document.getElementById('importSelectedCountText').textContent = `Lendo ${files.length} arquivo(s)...`;
        previewEl.classList.remove('hidden');

        let rejectedCount = 0;
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          if (!f.size || f.size <= 0) {
            rejectedCount++;
            showToast(typeof AudioImportUtils !== 'undefined' ? AudioImportUtils.formatImportErrorMessage('EMPTY_FILE', f.name) : `Arquivo vazio: "${f.name}".`, 'error');
            continue;
          }
          let detected = { format: 'UNKNOWN', mimeType: f.type || 'audio/mpeg' };
          try {
            const headBuf = await f.slice(0, 32).arrayBuffer();
            if (typeof AudioImportUtils !== 'undefined') {
              detected = AudioImportUtils.detectAudioFormatFromBytes(new Uint8Array(headBuf), f.name, f.type);
            }
          } catch (headErr) {}

          const dur = await probeAudioDuration(f);
          if (!dur || dur <= 0 || !isFinite(dur)) {
            rejectedCount++;
            const errCode = detected.format === 'UNKNOWN' ? 'UNSUPPORTED_FORMAT' : 'DURATION_UNREADABLE';
            const msg = typeof AudioImportUtils !== 'undefined'
              ? AudioImportUtils.formatImportErrorMessage(errCode, f.name)
              : `Não foi possível determinar a duração real de "${f.name}".`;
            showToast(msg, 'error');
            continue;
          }
          pendingImportFiles.push({
            alreadyCopiedNative: false,
            file: f,
            customName: f.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' '),
            originalFileName: f.name,
            fileSize: f.size,
            mimeType: detected.mimeType && detected.mimeType !== 'application/octet-stream' ? detected.mimeType : (f.type || 'audio/mpeg'),
            detectedFormat: detected.format,
            duration: dur
          });
        }
        if (pendingImportFiles.length === 0) {
          document.getElementById('importSelectedCountText').textContent = rejectedCount > 0
            ? `${rejectedCount} arquivo(s) rejeitado(s) na verificação`
            : 'Nenhum arquivo válido selecionado';
          previewEl.classList.add('hidden');
          return;
        }
        pendingImportFiles.sort((a, b) => String(a.customName || a.originalFileName || '').localeCompare(String(b.customName || b.originalFileName || ''), 'pt-BR', { numeric: true, sensitivity: 'base' }));
        renderPendingImportPreviewList();
      });

      document.getElementById('btnConfirmImportAudios').addEventListener('click', async () => {
        const targetSubId = document.getElementById('selectImportTargetSubject').value;
        if (!targetSubId || pendingImportFiles.length === 0) { showToast('Selecione os arquivos primeiro.', 'warning'); return; }
        let importedCount = 0, skippedDuplicates = 0;
        const baseOrder = appState.audios.filter(a => a.subjectId === targetSubId).length;
        LocalDB.beginOperationLock('import');
        setImportLoadingState(true, `Importando ${pendingImportFiles.length} áudio(s) para a matéria...`);
        try {
          for (let i = 0; i < pendingImportFiles.length; i++) {
            const item = pendingImportFiles[i];
            if (item.loading || item.failed || !item.duration || item.duration <= 0) { continue; }

            if (item.alreadyCopiedNative) {
              const isDupByHash = item.contentHash && appState.audios.some(a => a.subjectId === targetSubId && (a.contentHash === item.contentHash || a.signature === item.contentHash));
              if (isDupByHash) {
                // Remove cópia física duplicada para não deixar órfão
                await LocalDB.deleteAudioBlob(item.id, { relativePath: item.nativeRelativePath }).catch(() => {});
                skippedDuplicates++;
                continue;
              }
              appState.audios.push({
                id: item.id, subjectId: targetSubId, customName: (item.customName || item.originalFileName).trim(),
                originalFileName: item.originalFileName, nativeRelativePath: item.nativeRelativePath,
                mimeType: item.mimeType, detectedFormat: item.detectedFormat, fileSize: item.fileSize,
                duration: item.duration, contentHash: item.contentHash, signature: item.contentHash, order: baseOrder + importedCount,
                status: 'pending', currentTime: 0, listenedIntervals: [], completedAt: null, coverImage: null
              });
              importedCount++;
              continue;
            }

            const arrayBuf = await item.file.arrayBuffer();
            const contentHash = await computeContentSha256(arrayBuf);
            const isDupByHash = appState.audios.some(a => a.subjectId === targetSubId && (a.contentHash === contentHash || a.signature === contentHash));
            if (isDupByHash) { skippedDuplicates++; continue; }
            const newId = 'aud_' + Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2, 6);
            const saveInfo = await LocalDB.saveAudioBlob(
              newId,
              new Blob([arrayBuf], { type: item.mimeType }),
              { originalFileName: item.originalFileName, mimeType: item.mimeType }
            );
            appState.audios.push({
              id: newId, subjectId: targetSubId, customName: (item.customName || item.originalFileName).trim(),
              originalFileName: item.originalFileName, nativeRelativePath: saveInfo.relativePath,
              mimeType: item.mimeType, detectedFormat: item.detectedFormat, fileSize: item.fileSize,
              duration: item.duration, contentHash, signature: contentHash, order: baseOrder + importedCount,
              status: 'pending', currentTime: 0, listenedIntervals: [], completedAt: null, coverImage: null
            });
            importedCount++;
          }
          pendingImportFiles = [];
          selectedLibrarySubjectId = targetSubId;
          await persistAppState();
          await closeImpModal(false);
          renderAll();
          showToast(skippedDuplicates > 0 ? `${importedCount} importado(s). ${skippedDuplicates} duplicado(s) ignorado(s).` : `${importedCount} áudio(s) importado(s)!`);
        } catch (err) { showToast('Erro de armazenamento: ' + err.message, 'error'); }
        finally { setImportLoadingState(false); LocalDB.endOperationLock('import'); }
      });

      document.getElementById('selectChartPeriod').addEventListener('change', () => renderPerformanceTab());

      // Player
      const openFull = () => document.getElementById('fullPlayerModal').classList.remove('hidden');
      const closeFull = () => document.getElementById('fullPlayerModal').classList.add('hidden');
      document.getElementById('btnOpenPlayerModal').addEventListener('click', openFull);
      document.getElementById('miniPlayerInfoArea').addEventListener('click', openFull);
      document.getElementById('btnCloseFullPlayer').addEventListener('click', closeFull);

      const togglePlay = async () => {
        if (!appState.playbackState.activeAudioId) {
          if (appState.audios.length > 0) await startPlayingAudio(appState.audios[0].id, true);
          else showToast('Importe um áudio na Biblioteca primeiro.', 'info');
          return;
        }
        const smartRewindEnabled = appState.settings && appState.settings.smartRewindOnResume !== false;
        const smartRewindSec = Number(appState.settings && appState.settings.smartRewindSeconds) || 3;

        if (isNativeAudioActive()) {
          const plugin = getNativeAudioPlugin();
          try {
            if (!appState.playbackState.isPlaying) {
              const shouldApplySmartRewind = Boolean(
                smartRewindEnabled &&
                ((!lastPausedTimestampMs) || (Date.now() - lastPausedTimestampMs) >= 4000) &&
                (Number(appState.playbackState.currentTime) || 0) > 0.5
              );
              const coord = ensureSessionRecoveryCoordinator();
              const res = await coord.recoverAndResumePlayback({
                autoPlay: true,
                applySmartRewind: shouldApplySmartRewind,
                smartRewindSeconds: smartRewindSec,
                resumeSessionId: currentResumeSessionId
              });
              if (!res || !res.ok) {
                showToast('Não foi possível retomar o áudio: ' + ((res && res.error) || 'erro desconhecido'), 'error');
                renderPlayerUI();
                return;
              }
              // Informa o retrocesso inteligente SOMENTE após confirmação real do ExoPlayer!
              if (res.smartRewindApplied && res.rewindSecondsApplied > 0) {
                showToast(`Retrocesso inteligente: -${Math.round(res.rewindSecondsApplied)}s confirmados (${formatSecondsMMSS(res.confirmedPositionSec)}).`, 'info');
              } else if (res.smartRewindFallbackUsed) {
                showToast('Retrocesso inteligente indisponível nesta retomada; reprodução continuada na posição salva.', 'warning');
              }
            } else {
              await plugin.pause();
              appState.playbackState.isPlaying = false;
              lastPausedTimestampMs = Date.now();
              currentResumeSessionId = 'resume_pause_' + Date.now();
              await persistAppState();
            }
            renderPlayerUI();
          } catch (err) {
            showToast('Erro ao controlar player nativo: ' + (err && err.message ? err.message : String(err)), 'error');
          }
          return;
        }

        // Fallback Web: se audioEl ainda não tem src carregado (após reabrir aba), recarrega o áudio antes de tocar
        if (!audioEl.src) {
          await startPlayingAudio(appState.playbackState.activeAudioId, true);
          return;
        }

        if (audioEl.paused) {
          if (smartRewindEnabled && lastPausedTimestampMs && (Date.now() - lastPausedTimestampMs) >= 4000 && audioEl.currentTime > 0.5) {
            const rewindTarget = Math.max(0, audioEl.currentTime - smartRewindSec);
            lastAudioTickTime = rewindTarget;
            audioEl.currentTime = rewindTarget;
            showToast(`Retrocesso inteligente: -${smartRewindSec}s para retomar o contexto.`, 'info');
          }
          try { await audioEl.play(); } catch (e) { console.warn("Aviso técnico capturado:", e && e.message ? e.message : e); }
        } else {
          audioEl.pause();
          lastPausedTimestampMs = Date.now();
          currentResumeSessionId = 'resume_web_pause_' + Date.now();
        }
      };
      document.getElementById('btnMiniPlayPause').addEventListener('click', togglePlay);
      document.getElementById('btnFullPlayPause').addEventListener('click', togglePlay);
      document.getElementById('btnMiniBack15').addEventListener('click', () => seekRelative(-15));
      document.getElementById('btnMiniFwd15').addEventListener('click', () => seekRelative(15));
      document.getElementById('btnFullBack15').addEventListener('click', () => seekRelative(-15));
      document.getElementById('btnFullFwd15').addEventListener('click', () => seekRelative(15));
      document.getElementById('btnFullPrevAudio').addEventListener('click', () => skipTrack(-1));
      document.getElementById('btnFullNextAudio').addEventListener('click', () => skipTrack(1));

      const speeds = [1, 1.25, 1.5, 1.75, 2];
      document.getElementById('btnMiniSpeed').addEventListener('click', async () => {
        const cur = Number(appState.playbackState.playbackRate) || 1;
        const next = speeds[(speeds.indexOf(cur) + 1) % speeds.length];
        appState.playbackState.playbackRate = next; if (isNativeAudioActive()) { await getNativeAudioPlugin().setPlaybackSpeed({ rate: next }).catch(e => showToast(e.message, 'error')); } else { audioEl.playbackRate = next; } await persistAppState(); renderPlayerUI();
      });
      document.querySelectorAll('.speed-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const r = Number(btn.getAttribute('data-speed-rate'));
          appState.playbackState.playbackRate = r; if (isNativeAudioActive()) { await getNativeAudioPlugin().setPlaybackSpeed({ rate: r }).catch(e => showToast(e.message, 'error')); } else { audioEl.playbackRate = r; } await persistAppState(); renderPlayerUI();
        });
      });
      document.getElementById('btnToggleAutoPlayNext').addEventListener('click', async () => {
        appState.playbackState.autoPlayNext = !appState.playbackState.autoPlayNext;
        if (isNativeAudioActive() && typeof getNativeAudioPlugin().setAutoPlayNext === "function") {
          await getNativeAudioPlugin().setAutoPlayNext({ enabled: appState.playbackState.autoPlayNext }).catch(e => showToast(e.message, "error"));
        }
        await persistAppState(); renderPlayerUI();
      });
      document.getElementById('btnToggleRepeatMode').addEventListener('click', async () => {
        const modes = ['none', 'one', 'all'];
        appState.playbackState.repeatMode = modes[(modes.indexOf(appState.playbackState.repeatMode) + 1) % modes.length];
        if (isNativeAudioActive() && typeof getNativeAudioPlugin().setRepeatMode === "function") {
          await getNativeAudioPlugin().setRepeatMode({ mode: appState.playbackState.repeatMode }).catch(e => showToast(e.message, "error"));
        }
        await persistAppState(); renderPlayerUI();
      });

      // Retrocesso Inteligente (3s) nas Configurações
      document.getElementById('toggleSmartRewind').addEventListener('change', async (e) => {
        appState.settings.smartRewindOnResume = e.target.checked;
        await persistAppState();
        showToast(e.target.checked ? 'Retrocesso inteligente de 3s ativado.' : 'Retrocesso inteligente desativado.');
      });

      // Recordação Ativa (Active Recall)
      document.getElementById('toggleActiveRecall').addEventListener('change', async (e) => {
        appState.settings.activeRecallEnabled = e.target.checked;
        await persistAppState();
        showToast(e.target.checked ? 'Checklist de Recordação Ativa ativado.' : 'Recordação Ativa desativada.');
      });

      document.getElementById('toggleShowExamCountdown').addEventListener('change', async (e) => {
        appState.settings.showExamCountdown = e.target.checked;
        await persistAppState();
        renderAll();
      });
      document.getElementById('toggleShowSpacedRepetition').addEventListener('change', async (e) => {
        appState.settings.showSpacedRepetition = e.target.checked;
        await persistAppState();
        renderAll();
      });
      document.getElementById('toggleShowAdvancedPlayerTools').addEventListener('change', async (e) => {
        appState.settings.showAdvancedPlayerTools = e.target.checked;
        await persistAppState();
        applyModularFeatureVisibility();
      });
      document.querySelectorAll('[data-recall-score]').forEach(btn => {
        btn.addEventListener('click', () => {
          selectedRecallScore = Number(btn.getAttribute('data-recall-score')) || 2;
          document.querySelectorAll('[data-recall-score]').forEach(b => {
            b.classList.toggle('selected', Number(b.getAttribute('data-recall-score')) === selectedRecallScore);
          });
        });
      });
      const closeRecall = () => { document.getElementById('activeRecallModal').classList.add('hidden'); pendingRecallAudioId = null; };
      document.getElementById('btnCloseRecallModal').addEventListener('click', closeRecall);
      document.getElementById('btnSkipRecallModal').addEventListener('click', closeRecall);
      document.getElementById('btnSaveRecallModal').addEventListener('click', async () => {
        const aud = appState.audios.find(a => a.id === pendingRecallAudioId);
        if (aud) {
          aud.lastRecallNote = document.getElementById('inputRecallNote').value.trim();
          aud.lastRecallScore = selectedRecallScore;
          if (selectedRecallScore === 1) {
            aud.difficulty = 'critico';
            aud.srsStage = 0;
            scheduleNextSpacedReview(aud); // Se esqueceu, reforça revisão em 24h e marca como Crítico
          } else if (selectedRecallScore === 2 && !aud.difficulty) {
            aud.difficulty = 'atencao';
          } else if (selectedRecallScore === 3) {
            aud.difficulty = 'dominado';
          }
          await persistAppState();
          renderAll();
          showToast('Recordação Ativa salva! Prioridade e revisão atualizadas.');
        }
        closeRecall();
      });

      // Modo Revisão Intercalada (Interleaving)
      document.getElementById('btnStartInterleavedReview').addEventListener('click', startInterleavedReviewSession);
      document.getElementById('btnExitInterleavedMode').addEventListener('click', () => {
        interleavedQueueIds = null;
        if (appState && appState.playbackState) appState.playbackState.interleavedQueueIds = null;
        renderPlayerUI();
        showToast('Modo Intercalado encerrado.', 'info');
      });

      // Pomodoro Tático
      document.getElementById('btnPomo25').addEventListener('click', () => startPomodoro(25, 5));
      document.getElementById('btnPomo50').addEventListener('click', () => startPomodoro(50, 10));
      document.getElementById('btnPomoStop').addEventListener('click', () => { stopPomodoro(); showToast('Pomodoro desativado.', 'info'); });

      // Contagem Regressiva da Prova
      const examModal = document.getElementById('examTargetModal');
      document.getElementById('btnConfigureExamTarget').addEventListener('click', () => {
        const t = appState.examTarget || { name: '', dateISO: '' };
        document.getElementById('inputExamName').value = t.name || '';
        document.getElementById('inputExamDate').value = t.dateISO || '';
        examModal.classList.remove('hidden');
      });
      const closeExamModal = () => examModal.classList.add('hidden');
      document.getElementById('btnCloseExamModal').addEventListener('click', closeExamModal);
      document.getElementById('btnCancelExamModal').addEventListener('click', closeExamModal);
      document.getElementById('btnSaveExamModal').addEventListener('click', async () => {
        appState.examTarget = {
          name: document.getElementById('inputExamName').value.trim(),
          dateISO: document.getElementById('inputExamDate').value
        };
        await persistAppState();
        closeExamModal();
        renderHomeTab();
        showToast('Alvo da prova salvo com sucesso!');
      });
      document.getElementById('btnClearExamTarget').addEventListener('click', async () => {
        appState.examTarget = { name: '', dateISO: '' };
        await persistAppState();
        closeExamModal();
        renderHomeTab();
        showToast('Data da prova removida.', 'info');
      });

      // Busca Global Instantânea
      const searchInput = document.getElementById('inputGlobalSearch');
      searchInput.addEventListener('input', (e) => runGlobalSearch(e.target.value));
      document.getElementById('btnClearGlobalSearch').addEventListener('click', () => {
        searchInput.value = '';
        runGlobalSearch('');
      });

      // Caderno de Resumo Automático (.TXT) & Reexibir Guias de 1ª Visita
      document.getElementById('btnExportStudySummaryTxt').addEventListener('click', exportAutomaticStudySummaryTxt);
      document.getElementById('btnResetOnboardingGuides').addEventListener('click', async () => {
        appState.seenTabGuides = {};
        await persistAppState();
        renderTabGuide(activeTab);
        showToast('Instruções de primeira visita reativadas para todas as 5 abas!');
      });

      // Modal Sobre o App & Assinatura E.C.S.
      const aboutModal = document.getElementById('aboutAppModal');
      document.getElementById('btnOpenAboutModal').addEventListener('click', () => aboutModal.classList.remove('hidden'));
      const closeAbout = () => aboutModal.classList.add('hidden');
      document.getElementById('btnCloseAboutModal').addEventListener('click', closeAbout);
      document.getElementById('btnOkAboutModal').addEventListener('click', closeAbout);

      // Loop A-B (execução nativa no StudyAudioMediaService no Android; HTML5 apenas na Web)
      document.getElementById('btnLoopA').addEventListener('click', async () => {
        if (!appState.playbackState.activeAudioId) return;
        const liveSec = await getLiveActivePositionSec();
        loopPointA = Number(liveSec.toFixed(1));
        if (loopPointB !== null && loopPointB <= loopPointA) {
          loopPointB = null;
          if (isNativeAudioActive() && typeof getNativeAudioPlugin().clearLoopAB === 'function') {
            await getNativeAudioPlugin().clearLoopAB().catch(() => {});
          }
        }
        renderPlayerUI();
        showToast(`Ponto A definido em ${formatSecondsMMSS(loopPointA)}.`, 'info');
      });
      document.getElementById('btnLoopB').addEventListener('click', async () => {
        if (!appState.playbackState.activeAudioId) return;
        const liveSec = await getLiveActivePositionSec();
        const cur = Number(liveSec.toFixed(1));
        if (loopPointA === null) {
          showToast('Defina o Ponto A primeiro.', 'warning');
          return;
        }
        if (cur <= loopPointA + 0.5) {
          showToast('O Ponto B deve ficar depois do Ponto A.', 'warning');
          return;
        }
        loopPointB = cur;
        if (isNativeAudioActive() && typeof getNativeAudioPlugin().setLoopAB === 'function') {
          try {
            await getNativeAudioPlugin().setLoopAB({
              audioId: appState.playbackState.activeAudioId,
              pointASec: loopPointA,
              pointBSec: loopPointB
            });
          } catch (err) {
            showToast('Erro ao ativar Loop A-B nativo: ' + (err && err.message ? err.message : String(err)), 'error');
            return;
          }
        } else {
          await seekActivePlayerTo(loopPointA);
        }
        renderPlayerUI();
        showToast(`Loop A-B ativo (${formatSecondsMMSS(loopPointA)} → ${formatSecondsMMSS(loopPointB)}).`);
      });
      document.getElementById('btnClearLoopAB').addEventListener('click', async () => {
        loopPointA = null;
        loopPointB = null;
        if (isNativeAudioActive() && typeof getNativeAudioPlugin().clearLoopAB === 'function') {
          await getNativeAudioPlugin().clearLoopAB().catch(e => console.warn('Erro ao limpar Loop A-B nativo:', e && e.message ? e.message : e));
        }
        renderPlayerUI();
        showToast('Loop A-B desativado.', 'info');
      });

      // Temporizador de Sono (execução nativa no StudyAudioMediaService no Android)
      document.getElementById('selectSleepTimer').addEventListener('change', async (e) => {
        const val = e.target.value;
        clearSleepTimer();
        if (val === 'off') return;
        sleepTimerMode = val === 'end_track' ? 'end_track' : 'timed';
        e.target.value = val;
        const mins = val === 'end_track' ? 0 : (Number(val) || 15);
        if (isNativeAudioActive() && typeof getNativeAudioPlugin().setSleepTimer === 'function') {
          try {
            const res = await getNativeAudioPlugin().setSleepTimer({ mode: sleepTimerMode, durationMin: mins });
            if (res && res.expiresAtMs) sleepTimerExpiresAtMs = Number(res.expiresAtMs);
          } catch (err) {
            showToast('Erro ao configurar temporizador nativo: ' + (err && err.message ? err.message : String(err)), 'error');
          }
        } else if (val !== 'end_track') {
          sleepTimerExpiresAtMs = Date.now() + mins * 60 * 1000;
        }
        if (val !== 'end_track') {
          sleepTimerIntervalId = setInterval(updateSleepTimerStatusUI, 1000);
        }
        updateSleepTimerStatusUI();
        showToast(val === 'end_track' ? 'Pausará ao concluir este áudio.' : `Temporizador definido para ${val} min.`);
      });

      // Marcadores de Tempo com Nota Rápida (consulta posição real ao vivo do ExoPlayer no Android)
      document.getElementById('btnAddBookmark').addEventListener('click', async () => {
        const audioObj = appState.audios.find(a => a.id === appState.playbackState.activeAudioId);
        if (!audioObj) { showToast('Selecione um áudio primeiro.', 'warning'); return; }
        const liveSec = await getLiveActivePositionSec();
        const sec = Number(liveSec.toFixed(1));
        const res = await openCustomDialog({
          title: `Marcar Ponto em ${formatSecondsMMSS(sec)}`,
          message: 'Digite uma nota rápida para revisar este trecho (ex.: pegadinha de banca, exceção da lei):',
          showInput: true,
          defaultValue: '',
          confirmText: 'Salvar Marcador'
        });
        if (!res.confirmed) return;
        if (!Array.isArray(audioObj.bookmarks)) audioObj.bookmarks = [];
        audioObj.bookmarks.push({
          id: 'bm_' + Date.now(),
          timeSec: sec,
          note: res.value || 'Ponto importante de revisão'
        });
        audioObj.bookmarks.sort((a, b) => a.timeSec - b.timeSec);
        await persistAppState();
        renderPlayerUI();
        renderLibrarySubjectDetail();
        showToast(`Marcador salvo em ${formatSecondsMMSS(sec)}!`);
      });

      const slider = document.getElementById('fullPlayerSeekSlider');
      slider.addEventListener('input', () => { isUserSeekingSlider = true; document.getElementById('fullPlayerCurrentTime').textContent = formatSecondsMMSS(slider.value); });
      slider.addEventListener('change', async () => { const t = Number(slider.value) || 0; lastAudioTickTime = t; appState.playbackState.currentTime = t; if (isNativeAudioActive()) { await getNativeAudioPlugin().seekTo({ positionSec: t }).catch(e => showToast(e.message, 'error')); } else { audioEl.currentTime = t; } isUserSeekingSlider = false; renderPlayerUI(); });

      // Backup e Restauração 100% Offline via BackupManager + ZipArchive (ZERO CDN!)
      document.getElementById('btnExportBackupZip').addEventListener('click', async () => {
        try {
          if (isNativeAudioActive()) {
            const plugin = getNativeAudioPlugin();
            if (plugin && typeof plugin.createStreamingBackupZip === 'function') {
              showToast('Gerando backup .ZIP em streaming... aguarde.', 'info');
              const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
              const res = await plugin.createStreamingBackupZip({
                stateJson: JSON.stringify(appState),
                filename: `backup_foco_audio_concursos_${ts}.zip`
              });
              showToast(`Backup .ZIP salvo em ${res.savedPath} (${res.binariesCount} áudio(s))!`);
              return;
            }
          }
          const pkg = await BackupManager.createFullBackupPackage(
            appState,
            (audioId, meta) => LocalDB.getAudioBlob(audioId, meta),
            LocalDB.PLATFORM_STORAGE_SPEC
          );
          const saved = await triggerBrowserDownload(pkg.blob, pkg.filename, 'application/zip');
          showToast(saved && saved.savedPath
            ? `Backup .ZIP salvo em ${saved.savedPath} (${pkg.manifestSummary.binariesCount} áudio(s))!`
            : `Backup .ZIP 100% offline exportado (${pkg.manifestSummary.binariesCount} áudio(s))!`);
        } catch (err) {
          showToast('Erro ao gerar backup offline: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      });

      const restoreBackupLabel = document.getElementById('labelRestoreBackupFile');
      if (restoreBackupLabel) {
        restoreBackupLabel.addEventListener('click', async (ev) => {
          if (!isNativeAudioActive()) return;
          const nativePlugin = getNativeAudioPlugin();
          if (!nativePlugin || typeof nativePlugin.pickAndValidateBackupZip !== 'function' || typeof nativePlugin.commitStagedBackupRestore !== 'function') {
            return;
          }
          ev.preventDefault();
          try {
            showToast('Abrindo seletor de backup .ZIP (modo streaming sem limite de tamanho)...');
            const valRes = await nativePlugin.pickAndValidateBackupZip();
            if (!valRes || valRes.cancelled) return;
            const sum = valRes.summary || {};
            const mbStr = sum.totalBytes ? ` (${(sum.totalBytes / (1024 * 1024)).toFixed(1)} MB)` : '';
            const cRes = await openCustomDialog({
              title: 'Backup Validado — Confirmar Restauração?',
              message: `Integridade verificada (CRC-32): ${sum.subjectsCount || 0} matéria(s), ${sum.audiosCount || 0} áudio(s) (${sum.binariesCount || 0} binário(s))${mbStr}. Substituir os dados atuais?`,
              confirmText: 'Sim, Substituir e Restaurar'
            });
            if (!cRes.confirmed) {
              if (typeof nativePlugin.cancelStagedBackupRestore === 'function') {
                await nativePlugin.cancelStagedBackupRestore().catch(() => {});
              }
              return;
            }

            stopPlaybackAndClear();
            LocalDB.beginOperationLock('restore');
            try {
              const parsedState = JSON.parse(valRes.stateJson);
              const commitRes = await nativePlugin.commitStagedBackupRestore();
              if (!commitRes || !commitRes.ok) {
                throw new Error('Falha ao efetivar arquivos de áudio da restauração.');
              }
              const saveRes = await LocalDB.saveState(parsedState);
              if (saveRes && saveRes.ok === false) {
                throw new Error(saveRes.error || 'Falha ao salvar estado restaurado.');
              }
              appState = Object.assign(StudyEngine.createInitialState(), parsedState);
              sessionController = null; sessionRecoveryCoordinator = null;
              applyTheme(appState.settings ? appState.settings.theme : 'dark');
              selectedLibrarySubjectId = appState.subjects[0] ? appState.subjects[0].id : null;
              renderAll();
              showToast(`Backup restaurado em streaming com sucesso (${commitRes.restoredBinariesCount || 0} áudio(s) recuperados)!`);
            } finally {
              LocalDB.endOperationLock('restore');
            }
          } catch (err) {
            showToast((err && err.message) ? err.message : 'Erro ao restaurar backup .ZIP.', 'error');
          }
        });
      }

      document.getElementById('inputRestoreBackupFile').addEventListener('change', async (e) => {
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;

        // PASSOS 1, 2 e 3: Abrir, validar arquivo/CRC-32, manifesto e presença de TODOS os áudios antes de alterar nada
        let validatedBackup = null;
        try {
          validatedBackup = await BackupManager.validateBackupFile(file, file.name);
        } catch (validationErr) {
          showToast('Backup rejeitado (seus dados atuais foram preservados): ' + validationErr.message, 'error');
          return;
        }

        // PASSO 4 (prévia) e confirmação explícita do usuário
        const cRes = await openCustomDialog({
          title: 'Backup Validado — Confirmar Restauração?',
          message: `Integridade verificada (CRC-32): ${validatedBackup.summary.subjectsCount} matéria(s), ${validatedBackup.summary.audiosCount} áudio(s) (${validatedBackup.summary.binariesCount} binário(s)). Substituir os dados atuais?`,
          confirmText: 'Sim, Substituir e Restaurar'
        });
        if (!cRes.confirmed) return;

        // PASSOS 4, 5, 6 e 7: Restauração transacional persistente com journal em disco + lock contra limpeza de órfãos
        stopPlaybackAndClear();
        LocalDB.beginOperationLock('restore');
        let restoreRes;
        try {
          restoreRes = await BackupManager.executeValidatedRestore({
            validatedBackup,
            currentState: appState,
            confirmedByUser: true,
            txFs: LocalDB.createDiskTransactionAdapter(),
            checkCapacityFn: (bytes) => LocalDB.checkStorageCapacity(bytes, 2 * 1024 * 1024),
            getAudioBlobFn: (id, meta) => LocalDB.getAudioBlob(id, meta),
            saveAudioBlobFn: (id, bin, meta) => LocalDB.saveAudioBlob(id, bin, meta),
            deleteAudioBlobFn: (id, meta) => LocalDB.deleteAudioBlob(id, meta),
            saveStateFn: (st) => LocalDB.saveState(st)
          });
        } finally {
          LocalDB.endOperationLock('restore');
        }

        if (!restoreRes.ok) {
          if (restoreRes.outcome === 'uncertain') {
            LocalDB.beginOperationLock('restore_uncertain');
            showToast('Atenção: restauração interrompida sem confirmação segura. Reinicie o aplicativo para validar os dados. Detalhe: ' + (restoreRes.error || ''), 'error');
          } else {
            showToast(restoreRes.error || 'Falha ao restaurar backup. Seus dados anteriores foram preservados.', 'error');
          }
          return;
        }

        if (isNativeAudioActive()) {
          const np = getNativeAudioPlugin();
          if (np && typeof np.clearNativeIntervals === 'function') {
            await np.clearNativeIntervals({ clearAll: true }).catch(() => {});
          }
        }
        appState = restoreRes.restoredState;
        sessionController = null; sessionRecoveryCoordinator = null;
        applyTheme(appState.settings ? appState.settings.theme : 'dark');
        selectedLibrarySubjectId = appState.subjects[0] ? appState.subjects[0].id : null;
        renderAll();
        if (restoreRes.outcome === 'committed_cleanup_pending' || restoreRes.cleanupPending) {
          showToast(`Backup restaurado com sucesso (${restoreRes.restoredBinariesCount} áudio(s)), com limpeza de temporários pendente para a próxima abertura.`, 'warning');
        } else {
          showToast(`Backup restaurado com sucesso (${restoreRes.restoredBinariesCount} áudio(s) recuperados)!`);
        }
      });

      document.getElementById('btnResetAllAppData').addEventListener('click', async () => {
        const res = await openCustomDialog({ title: 'Apagar Dados Locais?', message: 'Confirma a exclusão de todas as matérias, capas e áudios?', confirmText: 'Apagar Tudo', isDanger: true });
        if (!res.confirmed) return;
        stopPlaybackAndClear();
        if (isNativeAudioActive()) {
          const np = getNativeAudioPlugin();
          if (np && typeof np.clearNativeIntervals === 'function') {
            await np.clearNativeIntervals({ clearAll: true }).catch(() => {});
          }
        }
        await LocalDB.clearAllData();
        appState = StudyEngine.createInitialState(); sessionController = null; sessionRecoveryCoordinator = null; selectedLibrarySubjectId = null;
        await persistAppState(); renderAll();
      });
    }

    async function triggerBrowserDownload(blob, filename, mimeType = 'application/octet-stream') {
      if (isNativeAudioActive()) {
        const plugin = getNativeAudioPlugin();
        if (plugin && typeof plugin.saveToDownloads === 'function') {
          const base64Data = await LocalDB.binaryToBase64(blob);
          const res = await plugin.saveToDownloads({
            filename,
            mimeType: mimeType || (blob && blob.type) || 'application/octet-stream',
            base64Data
          });
          if (!res || res.ok === false) {
            throw new Error((res && res.error) || 'Falha ao salvar arquivo na pasta Downloads.');
          }
          return res;
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = filename;
      document.body.appendChild(a); a.click();
      setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
      return { ok: true, savedPath: null };
    }

    window.addEventListener('DOMContentLoaded', async () => {
      await LocalDB.requestPersistentStorage();
      const diskTxAdapter = LocalDB.createDiskTransactionAdapter();
      if (diskTxAdapter && typeof BackupManager.recoverInterruptedRestore === 'function') {
        try {
          const recOut = await BackupManager.recoverInterruptedRestore({
            txFs: diskTxAdapter,
            saveStateFn: (st) => LocalDB.saveState(st)
          });
          if (recOut && recOut.status === 'journal_read_failed') {
            LocalDB.beginOperationLock('journal_read_failed');
            showToast('Alerta de leitura no armazenamento: ' + (recOut.error || 'não foi possível verificar se há restauração pendente. Limpeza automática pausada por segurança.'), 'error');
          } else if (recOut && recOut.recovered && recOut.status === 'rolled_back') {
            showToast('Restauração interrompida recuperada com segurança: arquivos originais restaurados.', 'warning');
          }
        } catch (recErr) {
          console.error('Erro na recuperação automática de restauração:', recErr);
          showToast('Alerta na recuperação de restauração: ' + (recErr && recErr.message ? recErr.message : String(recErr)), 'error');
        }
      }

      const saved = await LocalDB.loadState();
      if (saved && Array.isArray(saved.subjects)) {
        appState = Object.assign(StudyEngine.createInitialState(), saved);
        if (!appState.examTarget) appState.examTarget = { name: '', dateISO: '' };
        if (!appState.seenTabGuides) appState.seenTabGuides = {};
        if (!appState.hardwareHomologation) appState.hardwareHomologation = {};
        StudyEngine.recoverAfterUnexpectedStop(appState);
        await persistAppState();
      } else {
        appState = StudyEngine.createInitialState();
        await persistAppState();
      }
      selectedLibrarySubjectId = appState.subjects[0] ? appState.subjects[0].id : null;
      applyTheme(appState.settings ? appState.settings.theme : 'dark');
      document.getElementById('toggleNotificationsEnabled').checked = appState.settings && appState.settings.notificationsEnabled !== false;
      document.getElementById('toggleSmartRewind').checked = appState.settings && appState.settings.smartRewindOnResume !== false;
      document.getElementById('toggleActiveRecall').checked = appState.settings && appState.settings.activeRecallEnabled !== false;
      document.getElementById('toggleShowExamCountdown').checked = appState.settings && appState.settings.showExamCountdown !== false;
      document.getElementById('toggleShowSpacedRepetition').checked = appState.settings && appState.settings.showSpacedRepetition !== false;
      document.getElementById('toggleShowAdvancedPlayerTools').checked = appState.settings && appState.settings.showAdvancedPlayerTools !== false;
      applyModularFeatureVisibility();
      bindUIEvents();

      // Sincronização em tempo real e pós-segundo plano usando AudioPlayerController.createPlaybackSessionController
      let nativeBackgroundSyncInFlight = null;
      async function runNativeBackgroundSync() {
        if (!isNativeAudioActive()) return;
        if (nativeBackgroundSyncInFlight) return nativeBackgroundSyncInFlight;
        nativeBackgroundSyncInFlight = (async () => {
          const plugin = getNativeAudioPlugin();
          const ctrl = ensureSessionController();
          try {
            const previouslyCompletedIds = new Set(
              (appState.audios || []).filter(a => a && a.status === 'completed').map(a => a.id)
            );
            const syncOut = await ctrl.syncWithTransactionalAck({
              fetchPendingEventsFn: async () => {
                const res = await plugin.fetchPendingBackgroundTelemetry();
                return res && res.eventsJson ? JSON.parse(res.eventsJson) : [];
              },
              fetchSnapshotFn: async () => (typeof plugin.getPlaybackSnapshot === "function" ? plugin.getPlaybackSnapshot() : null),
              persistStateFn: async () => persistAppState(),
              acknowledgeNativeEventsFn: async (upToSeqId) => plugin.acknowledgeBackgroundTelemetry({ upToSeqId })
            });
            if (syncOut && (syncOut.processedCount > 0 || syncOut.snapshotApplied)) {
              let srsChanged = false;
              if (isSpacedRepetitionEnabled()) {
                for (const aud of (appState.audios || [])) {
                  if (aud && aud.status === 'completed' && !previouslyCompletedIds.has(aud.id)) {
                    if (handleCompletedAudioSpacedReview(aud)) srsChanged = true;
                  }
                }
              }
              if (srsChanged) await persistAppState();
              syncNativeTimersToUI();
              renderAll();
            }
          } catch (err) {
            showToast('Falha ao sincronizar eventos em segundo plano: ' + err.message, 'error');
          } finally {
            nativeBackgroundSyncInFlight = null;
          }
        })();
        return nativeBackgroundSyncInFlight;
      }

      if (isNativeAudioActive()) {
        const nativePlugin = getNativeAudioPlugin();
        if (typeof nativePlugin.addListener === 'function') {
          let lastTickPersistMs = 0;
          const TICK_PERSIST_INTERVAL_MS = 5000;
          nativePlugin.addListener('nativeAudioEvent', async (ev) => {
            const ctrl = ensureSessionController();
            const out = ctrl.processTelemetryEvent(ev);
            if (out && out.handled) {
              const isTickOnly = out.type === 'tick';
              const nowMs = Date.now();
              const shouldPersistNow = !isTickOnly || (nowMs - lastTickPersistMs >= TICK_PERSIST_INTERVAL_MS);
              if (shouldPersistNow) {
                lastTickPersistMs = nowMs;
                const saveRes = await persistAppState();
                if ((!saveRes || saveRes.ok !== false) && typeof ev.seqId === 'number' && typeof nativePlugin.acknowledgeBackgroundTelemetry === 'function') {
                  nativePlugin.acknowledgeBackgroundTelemetry({ upToSeqId: ev.seqId }).catch((ackErr) => {
                    console.warn("Falha ao confirmar ACK de telemetria nativa (evento será reconciliado no próximo sync):", ackErr && ackErr.message ? ackErr.message : ackErr);
                  });
                }
              }
              if (out.type === 'sleepTimerTriggered' || out.type === 'pomodoroPhaseChanged' || out.type === 'loopJump') {
                syncNativeTimersToUI();
              }
              if (isTickOnly) {
                renderPlayerUI();
              } else {
                renderAll();
              }
              if (out.type === 'naturalEnded') {
                const endedAud = appState.audios.find(a => a.id === out.audioId);
                if (endedAud) {
                  if (out.isCompleted) {
                    handleCompletedAudioSpacedReview(endedAud);
                    showToast(`"${endedAud.customName}" concluído pelo player nativo!`);
                    const drivingEl = document.getElementById('drivingModeOverlay');
                    const isDrivingOpen = Boolean(drivingEl && !drivingEl.classList.contains('hidden'));
                    if (!isDrivingOpen && appState.settings && appState.settings.activeRecallEnabled !== false) {
                      openActiveRecallModal(endedAud);
                    }
                  } else {
                    const evalCheck = StudyEngine.evaluateAudioCompletion({
                      duration: endedAud.duration,
                      currentTime: endedAud.currentTime || endedAud.duration,
                      listenedIntervals: endedAud.listenedIntervals || [],
                      reachedNaturalEnd: true
                    });
                    showToast(`"${endedAud.customName}" terminou com lacunas (${evalCheck.coverageRatio}%). Não concluído.`, 'warning');
                  }
                }
              }
            }
          });
        }
        if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App && typeof window.Capacitor.Plugins.App.addListener === 'function') {
          window.Capacitor.Plugins.App.addListener('appStateChange', ({ isActive }) => {
            if (isActive) {
              runNativeBackgroundSync();
            } else {
              persistAppState().catch(() => {});
            }
          });
          
          window.Capacitor.Plugins.App.addListener('backButton', () => {
            const openModalIds = [
              'drivingModeOverlay',
              'customDialogModal',
              'activeRecallModal',
              'examTargetModal',
              'aboutAppModal',
              'subjectModal',
              'importAudioModal',
              'fullPlayerModal'
            ];
            for (const mId of openModalIds) {
              const el = document.getElementById(mId);
              if (el && !el.classList.contains('hidden')) {
                if (mId === 'importAudioModal') {
                  document.getElementById('btnCancelImportModal').click();
                } else {
                  el.classList.add('hidden');
                }
                return;
              }
            }
            if (activeTab !== 'inicio') {
              switchTab('inicio');
              return;
            }
            if (typeof window.Capacitor.Plugins.App.minimizeApp === 'function') {
              window.Capacitor.Plugins.App.minimizeApp();
            }
          });

        }
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') runNativeBackgroundSync();
          else persistAppState().catch(() => {});
        });
        await runNativeBackgroundSync();
      }

      // Reconciliação segura de órfãos com quarentena (somente após DB carregado e recuperação concluída)
      if (typeof LocalDB.reconcileOrphanAudioFiles === 'function') {
        LocalDB.reconcileOrphanAudioFiles(appState).then((recRes) => {
          if (recRes && recRes.errors && recRes.errors.length > 0) {
            console.warn('Avisos na reconciliação de órfãos:', recRes.errors);
          }
        }).catch((e) => console.warn('Aviso ao reconciliar arquivos órfãos:', e && e.message ? e.message : e));
      }

      // Indicador dinâmico de conectividade (@capacitor/network no Android + fallback Web)
      let networkStatusCtrl = null;
      if (typeof NetworkStatusController !== 'undefined' && typeof NetworkStatusController.createNetworkStatusController === 'function') {
        const pillEl = document.getElementById('networkStatusPill');
        const textEl = document.getElementById('networkStatusText');
        const applyNetworkStatusUI = (st) => {
          if (!pillEl || !textEl || !st) return;
          textEl.textContent = st.displayText || st.label || 'Verificando...';
          pillEl.title = st.tooltip || '';
          pillEl.classList.remove('is-connected', 'is-disconnected', 'is-checking');
          if (st.state === 'connected') pillEl.classList.add('is-connected');
          else if (st.state === 'disconnected') pillEl.classList.add('is-disconnected');
          else pillEl.classList.add('is-checking');
        };
        networkStatusCtrl = NetworkStatusController.createNetworkStatusController({
          windowObj: window,
          navigatorObj: navigator,
          documentObj: document,
          onChange: applyNetworkStatusUI
        });
        networkStatusCtrl.start().catch((netErr) => {
          console.warn('Aviso ao iniciar monitor de conectividade:', netErr && netErr.message ? netErr.message : netErr);
        });
        const cleanupNetworkListeners = () => {
          if (networkStatusCtrl) {
            networkStatusCtrl.destroy();
            networkStatusCtrl = null;
          }
        };
        window.addEventListener('pagehide', cleanupNetworkListeners, { once: true });
        window.addEventListener('beforeunload', cleanupNetworkListeners, { once: true });
      }

      renderTabGuide('inicio');
      renderAll();
    });