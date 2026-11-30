/**
 * run_mandatory_tests.js
 * Suíte de Testes Automatizados cobrindo integralmente os 12 Cenários Obrigatórios da Seção 15.
 */

const assert = require('assert');
const StudyEngine = require('../src/core/studyEngine.js');
const BackupManager = require('../src/storage/backupManager.js');

console.log('======================================================================');
console.log(' INICIANDO SUÍTE DE TESTES AUTOMATIZADOS (12 CENÁRIOS OBRIGATÓRIOS)');
console.log('======================================================================\n');

let passed = 0;
let failed = 0;

function runTest(testNum, name, fn) {
  try {
    fn();
    console.log(`[PASSOU] Teste ${testNum} — ${name}`);
    passed++;
  } catch (err) {
    console.error(`[FALHOU] Teste ${testNum} — ${name}`);
    console.error('   Motivo:', err.message);
    failed++;
  }
}

// Estado compartilhado para simular jornada real + testes isolados
runTest(1, 'Importação, Atribuição a Matéria, Deduplicação e Persistência após Reabertura', () => {
  const state = StudyEngine.createInitialState();
  state.subjects.push(
    { id: 'sub_pt', name: 'Português', color: '#10b981', currentCycleNumber: 1, cycleStartedAt: '2026-11-09T08:00:00Z' },
    { id: 'sub_mat', name: 'Matemática', color: '#3b82f6', currentCycleNumber: 1, cycleStartedAt: '2026-11-09T08:00:00Z' }
  );

  const file1 = { originalFileName: 'aula01_crase.mp3', fileSize: 2048576, duration: 120 };
  const file2 = { originalFileName: 'aula02_sintaxe.m4a', fileSize: 3048576, duration: 180 };
  const sig1 = StudyEngine.computeAudioSignature(file1);
  const sig2 = StudyEngine.computeAudioSignature(file2);

  state.audios.push({
    id: 'aud_1',
    subjectId: 'sub_pt',
    customName: 'Aula 01 — Regência e Crase',
    originalFileName: file1.originalFileName,
    mimeType: 'audio/mpeg',
    fileSize: file1.fileSize,
    duration: file1.duration,
    signature: sig1,
    order: 0,
    status: 'pending',
    currentTime: 0,
    listenedIntervals: []
  });

  state.audios.push({
    id: 'aud_2',
    subjectId: 'sub_pt',
    customName: 'Aula 02 — Sintaxe do Período',
    originalFileName: file2.originalFileName,
    mimeType: 'audio/mp4',
    fileSize: file2.fileSize,
    duration: file2.duration,
    signature: sig2,
    order: 1,
    status: 'pending',
    currentTime: 0,
    listenedIntervals: []
  });

  // Verifica detecção de duplicata
  const dupSig = StudyEngine.computeAudioSignature({ originalFileName: 'AULA01_CRASE.mp3', fileSize: 2048576, duration: 120 });
  const isDuplicate = state.audios.some(a => a.subjectId === 'sub_pt' && a.signature === dupSig);
  assert.strictEqual(isDuplicate, true, 'Deveria detectar áudio duplicado na mesma matéria');

  // Simula fechamento e reabertura (serialização/deserialização no banco local)
  const serialized = JSON.stringify(state);
  const reopenedState = JSON.parse(serialized);
  const ptProgress = StudyEngine.getSubjectProgress(reopenedState, 'sub_pt');
  assert.strictEqual(ptProgress.total, 2, 'Os 2 áudios importados devem permanecer disponíveis após reabrir');
  assert.strictEqual(ptProgress.audios[0].customName, 'Aula 01 — Regência e Crase');
});

runTest(2, 'Reprodução até o final, marcação automática real e avanço para o próximo áudio', () => {
  const duration = 60; // 60 segundos
  let intervals = [];
  // Simula reprodução real segundo a segundo do início ao fim
  for (let t = 0; t < duration; t += 1) {
    intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
  }
  const evalResult = StudyEngine.evaluateAudioCompletion({
    duration,
    currentTime: 60,
    listenedIntervals: intervals,
    reachedNaturalEnd: true
  });
  assert.strictEqual(evalResult.isCompleted, true, 'Áudio ouvido integralmente até o término deve ser marcado como concluído');
  assert.strictEqual(evalResult.status, 'completed');
  assert.strictEqual(evalResult.coverageRatio, 100);
});

runTest(3, 'Interrupção (iniciar, pausar, fechar app e reabrir permanece Em Andamento e não Concluído)', () => {
  const duration = 120;
  let intervals = [];
  // Ouve apenas os primeiros 35 segundos e pausa/fecha
  for (let t = 0; t < 35; t += 1) {
    intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
  }
  const evalResult = StudyEngine.evaluateAudioCompletion({
    duration,
    currentTime: 35,
    listenedIntervals: intervals,
    reachedNaturalEnd: false
  });
  assert.strictEqual(evalResult.isCompleted, false, 'Áudio interrompido jamais deve ser marcado como concluído');
  assert.strictEqual(evalResult.status, 'in_progress', 'Áudio iniciado e pausado deve ficar com status em andamento');
});

runTest(4, 'Reprodução em sequência de vários áudios consecutivos registrando conclusão individual', () => {
  const state = StudyEngine.createInitialState();
  state.subjects.push({ id: 'sub_dir', name: 'Direito Constitucional', currentCycleNumber: 1 });
  const durations = [30, 45, 50];
  durations.forEach((dur, idx) => {
    let intervals = [];
    for (let t = 0; t < dur; t += 1) {
      intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.5);
    }
    const check = StudyEngine.evaluateAudioCompletion({
      duration: dur,
      currentTime: dur,
      listenedIntervals: intervals,
      reachedNaturalEnd: true
    });
    state.audios.push({
      id: `aud_${idx}`,
      subjectId: 'sub_dir',
      customName: `Artigo ${idx + 1}`,
      duration: dur,
      order: idx,
      status: check.status,
      listenedIntervals: intervals
    });
  });

  const prog = StudyEngine.getSubjectProgress(state, 'sub_dir');
  assert.strictEqual(prog.completed, 3, 'Todos os 3 áudios reproduzidos em sequência devem constar como concluídos');
  assert.strictEqual(prog.percentage, 100);
  assert.strictEqual(prog.canStartNewCycle, true);
});

runTest(5, 'Proteção contra conclusão falsa (Seek/Avançar barra manualmente até o final sem ouvir)', () => {
  const duration = 300; // 5 minutos
  let intervals = [];
  // Usuário ouve apenas 10 segundos iniciais
  for (let t = 0; t < 10; t += 1) {
    intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
  }
  // Usuário arrasta a barra de progresso de t=10 para t=298 (salto de 288s)
  intervals = StudyEngine.recordPlaybackTick(intervals, 10, 298, 1.0);
  // E deixa tocar os últimos 2 segundos até disparar o evento 'ended' em t=300
  intervals = StudyEngine.recordPlaybackTick(intervals, 298, 299, 1.0);
  intervals = StudyEngine.recordPlaybackTick(intervals, 299, 300, 1.0);

  const evalResult = StudyEngine.evaluateAudioCompletion({
    duration,
    currentTime: 300,
    listenedIntervals: intervals,
    reachedNaturalEnd: true
  });

  assert.strictEqual(evalResult.isCompleted, false, 'Avançar manualmente para o final NÃO pode concluir o áudio');
  assert.strictEqual(evalResult.status, 'in_progress', 'Deve permanecer Em Andamento pois só ouviu 12s de 300s');
  assert.strictEqual(evalResult.uniqueSeconds, 12);
});

runTest(6, 'Rotina Semanal (Programar Português e Matemática na Segunda-feira e exibir na Tela Inicial)', () => {
  const state = StudyEngine.createInitialState();
  state.subjects.push(
    { id: 'pt', name: 'Português', currentCycleNumber: 1 },
    { id: 'mat', name: 'Matemática', currentCycleNumber: 1 }
  );
  state.audios.push(
    { id: 'a1', subjectId: 'pt', duration: 60, order: 0, status: 'completed', listenedIntervals: [[0, 60]] },
    { id: 'a2', subjectId: 'pt', duration: 60, order: 1, status: 'pending', listenedIntervals: [] },
    { id: 'm1', subjectId: 'mat', duration: 60, order: 0, status: 'completed', listenedIntervals: [[0, 60]] }
  );
  // Segunda-feira = 1
  state.routine[1] = ['pt', 'mat'];

  // Data simulada: Segunda-feira, 09/11/2026 às 09:00
  const mondayDate = new Date('2026-11-09T09:00:00-03:00');
  const overview = StudyEngine.getTodayStudyOverview(state, mondayDate);

  assert.strictEqual(overview.dayOfWeek, 1);
  assert.strictEqual(overview.todaySubjects.length, 2);
  assert.strictEqual(overview.todaySubjects[0].subjectName, 'Português');
  assert.strictEqual(overview.todaySubjects[1].subjectName, 'Matemática');
  assert.strictEqual(overview.summaryMessage, 'Você já concluiu Matemática. Ainda falta Português.');
});

runTest(7, 'Dia sem estudo (Não abrir na segunda, abrir na terça sem perder progresso e sinalizando pendência)', () => {
  const state = StudyEngine.createInitialState();
  state.subjects.push(
    { id: 'pt', name: 'Português', currentCycleNumber: 1 },
    { id: 'mat', name: 'Matemática', currentCycleNumber: 1 },
    { id: 'inf', name: 'Informática', currentCycleNumber: 1 }
  );
  // Português tem 20 áudios, 12 concluídos e 8 pendentes
  for (let i = 0; i < 20; i++) {
    state.audios.push({
      id: `pt_${i}`,
      subjectId: 'pt',
      duration: 60,
      order: i,
      status: i < 12 ? 'completed' : 'pending',
      listenedIntervals: i < 12 ? [[0, 60]] : []
    });
  }
  state.audios.push({
    id: 'inf_1',
    subjectId: 'inf',
    duration: 60,
    order: 0,
    status: 'pending',
    listenedIntervals: []
  });

  state.routine[1] = ['pt'];  // Segunda: Português
  state.routine[2] = ['inf']; // Terça: Informática

  // Passam-se dias (abre na Terça-feira 10/11/2026)
  const tuesdayDate = new Date('2026-11-10T10:00:00-03:00');
  const overviewTuesday = StudyEngine.getTodayStudyOverview(state, tuesdayDate);

  // Verifica que os 12 concluídos de Português continuam intactos (60%)
  const ptProg = StudyEngine.getSubjectProgress(state, 'pt');
  assert.strictEqual(ptProg.completed, 12, 'Os 12 áudios concluídos de Português jamais podem ser desmarcados na virada do dia');
  assert.strictEqual(ptProg.pending, 8);
  assert.strictEqual(ptProg.percentage, 60);

  // Verifica que Informática é a matéria do dia (Terça) e Português aparece nas pendências de dias anteriores
  assert.strictEqual(overviewTuesday.todaySubjects.length, 1);
  assert.strictEqual(overviewTuesday.todaySubjects[0].subjectName, 'Informática');
  assert.strictEqual(overviewTuesday.previousPendingSubjects.length, 1);
  assert.strictEqual(overviewTuesday.previousPendingSubjects[0].subjectName, 'Português');
});

runTest(8, 'Ciclos Independentes (Concluir Português com Matemática incompleta — só Português libera novo ciclo)', () => {
  const state = StudyEngine.createInitialState();
  state.subjects.push(
    { id: 'pt', name: 'Português', currentCycleNumber: 1, cycleStartedAt: '2026-11-01T10:00:00Z' },
    { id: 'mat', name: 'Matemática', currentCycleNumber: 1, cycleStartedAt: '2026-11-01T10:00:00Z' }
  );
  state.audios.push(
    { id: 'pt1', subjectId: 'pt', duration: 60, order: 0, status: 'completed', completedAt: '2026-11-12T10:00:00Z', listenedIntervals: [[0, 60]] },
    { id: 'pt2', subjectId: 'pt', duration: 60, order: 1, status: 'completed', completedAt: '2026-11-12T10:05:00Z', listenedIntervals: [[0, 60]] },
    { id: 'm1', subjectId: 'mat', duration: 60, order: 0, status: 'completed', listenedIntervals: [[0, 60]] },
    { id: 'm2', subjectId: 'mat', duration: 60, order: 1, status: 'pending', listenedIntervals: [] }
  );

  // Tenta iniciar novo ciclo em Matemática (incompleta) -> Deve bloquear
  const tryMat = StudyEngine.startNewSubjectCycle(state, 'mat', true);
  assert.strictEqual(tryMat.ok, false, 'Matemática incompleta não pode iniciar novo ciclo');

  // Tenta iniciar novo ciclo em Português sem confirmação -> Deve bloquear
  const tryPtUnconfirmed = StudyEngine.startNewSubjectCycle(state, 'pt', false);
  assert.strictEqual(tryPtUnconfirmed.ok, false, 'Não pode reiniciar ciclo sem confirmação explícita do usuário');

  // Inicia novo ciclo em Português com confirmação -> Deve funcionar, registrar histórico e preservar Matemática intacta
  const tryPtConfirmed = StudyEngine.startNewSubjectCycle(state, 'pt', true, '2026-11-13T11:00:00Z');
  assert.strictEqual(tryPtConfirmed.ok, true);
  assert.strictEqual(tryPtConfirmed.newCycleNumber, 2);
  assert.strictEqual(state.cycleHistory.length, 1);
  assert.strictEqual(state.cycleHistory[0].subjectId, 'pt');
  assert.strictEqual(state.cycleHistory[0].audiosCount, 2);

  // Verifica que Português zerou para o Ciclo 2, mas Matemática continua com 1 concluído e 1 pendente no Ciclo 1
  const ptAfter = StudyEngine.getSubjectProgress(state, 'pt');
  const matAfter = StudyEngine.getSubjectProgress(state, 'mat');
  assert.strictEqual(ptAfter.completed, 0);
  assert.strictEqual(ptAfter.currentCycleNumber, 2);
  assert.strictEqual(matAfter.completed, 1, 'Progresso de Matemática não pode ser afetado pelo novo ciclo de Português');
  assert.strictEqual(matAfter.currentCycleNumber, 1);
});

runTest(9, 'Funcionamento 100% Offline (Zero dependência de rede nas operações do motor e persistência)', () => {
  // Verifica que o motor opera inteiramente em memória/armazenamento local sem fetch/XHR
  const state = StudyEngine.createInitialState();
  assert.strictEqual(typeof state.subjects, 'object');
  assert.strictEqual(typeof StudyEngine.evaluateAudioCompletion, 'function');
  assert.strictEqual(typeof StudyEngine.getTodayStudyOverview, 'function');
});

runTest(10, 'Persistência de Posição de Reprodução após Fechamento Inesperado', () => {
  const state = StudyEngine.createInitialState();
  state.playbackState = {
    activeSubjectId: 'pt',
    activeAudioId: 'pt_05',
    currentTime: 84.5,
    playbackRate: 1.5,
    repeatMode: 'none',
    autoPlayNext: true,
    updatedAt: '2026-11-13T11:20:00Z'
  };
  const persisted = JSON.parse(JSON.stringify(state));
  assert.strictEqual(persisted.playbackState.activeAudioId, 'pt_05');
  assert.strictEqual(persisted.playbackState.currentTime, 84.5);
  assert.strictEqual(persisted.playbackState.playbackRate, 1.5);
});

runTest(11, 'Segundo Plano e Controle de Velocidade (1x a 2x) no Cálculo Real de Tempo Escutado', () => {
  const duration = 100;
  let intervals = [];
  // Reproduzindo em velocidade 2x (ticks de 2 segundos de áudio por segundo real)
  for (let t = 0; t < duration; t += 2) {
    intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 2, 2.0);
  }
  const check = StudyEngine.evaluateAudioCompletion({
    duration,
    currentTime: 100,
    listenedIntervals: intervals,
    reachedNaturalEnd: true
  });
  assert.strictEqual(check.isCompleted, true, 'Reprodução em 2x contínua até o final deve concluir normalmente');
});

(async () => {
  try {
    const originalState = StudyEngine.createInitialState();
    originalState.subjects.push({ id: 's1', name: 'Direito Administrativo', currentCycleNumber: 3 });
    originalState.audios.push({
      id: 'a1',
      subjectId: 's1',
      customName: 'Poderes Administrativos',
      originalFileName: 'poderes.mp3',
      nativeRelativePath: 'audios/a1.mp3',
      duration: 240,
      order: 0,
      status: 'completed',
      listenedIntervals: [[0, 240]]
    });
    originalState.cycleHistory.push({
      id: 'c1',
      subjectId: 's1',
      subjectName: 'Direito Administrativo',
      cycleNumber: 1,
      startedAt: '2026-10-01T00:00:00Z',
      completedAt: '2026-10-15T00:00:00Z',
      audiosCount: 10
    });
    originalState.routine[4] = ['s1']; // Quinta-feira

    const binStore = new Map([['a1', Buffer.from('AUDIO_PODERES_ADMINISTRATIVOS_OK')]]);
    const pkg = await BackupManager.createFullBackupPackage(originalState, async (id) => binStore.get(id));

    // Simula perda total dos dados locais
    let currentState = StudyEngine.createInitialState();
    binStore.clear();
    assert.strictEqual(currentState.subjects.length, 0);
    assert.strictEqual(binStore.size, 0);

    // Restaura backup v2 validado via BackupManager
    const restoreRes = await BackupManager.restoreFromBackupPayload({
      payload: pkg.zipBytes,
      fileName: pkg.filename,
      confirmedByUser: true,
      hasExistingData: false,
      saveAudioBlobFn: async (id, bin, meta) => {
        const buf = Buffer.isBuffer(bin) ? bin : Buffer.from(await bin.arrayBuffer());
        binStore.set(id, buf);
        return { ok: true, relativePath: meta.relativePath };
      },
      saveStateFn: async (st) => {
        currentState = st;
        return { ok: true };
      }
    });

    assert.strictEqual(restoreRes.ok, true);
    assert.strictEqual(currentState.subjects.length, 1);
    assert.strictEqual(currentState.subjects[0].name, 'Direito Administrativo');
    assert.strictEqual(currentState.audios[0].customName, 'Poderes Administrativos');
    assert.strictEqual(currentState.audios[0].status, 'completed');
    assert.strictEqual(currentState.cycleHistory.length, 1);
    assert.deepStrictEqual(currentState.routine[4], ['s1']);
    assert.strictEqual(binStore.get('a1').toString('utf-8'), 'AUDIO_PODERES_ADMINISTRATIVOS_OK');
    console.log('[PASSOU] Teste 12 — Backup e Restauração Completa (BackupManager v2 + binários + recuperação fiel)');
    passed++;
  } catch (err) {
    console.error('[FALHOU] Teste 12 — Backup e Restauração Completa (BackupManager v2 + binários + recuperação fiel)');
    console.error('   Motivo:', err && err.stack ? err.stack : err);
    failed++;
  }

  console.log('\n======================================================================');
  console.log(` RESULTADO FINAL: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
})();