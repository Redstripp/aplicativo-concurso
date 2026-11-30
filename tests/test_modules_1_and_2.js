/**
 * tests/test_modules_1_and_2.js
 * Suíte de Testes Automatizados e Verificação de Qualidade — MÓDULO 1 e MÓDULO 2
 * Valida rigorosamente:
 * - Correção 1: Conclusão quase integral (~100%) com tolerância técnica máxima de 1 a 2s (rejeitando 92% ou 95% em áudios longos).
 * - Correção 2: Mapeamento correto de diretórios privados por plataforma (Directory.Data no Android e Directory.LibraryNoCloud no iOS), verificação de espaço, persistência e QuotaExceededError.
 * - Correção 3: Recuperação pós-Force Stop (parada forçada interrompe áudio, preserva posição e intervalos anteriores e NÃO marca o áudio interrompido como concluído).
 * - Correção 4: Declaração explícita de limitação técnica sobre atenção cognitiva e audibilidade física.
 * - Ciclos independentes, rotina semanal sem perda na virada de dias e ciclo completo de Backup/Restauração.
 */

const assert = require('assert');
const StudyEngine = require('../src/core/studyEngine.js');
const LocalDB = require('../src/storage/localDb.js');
const BackupManager = require('../src/storage/backupManager.js');

console.log('================================================================================');
console.log(' EXECUÇÃO DE TESTES REAIS — MÓDULO 1 (CORE) E MÓDULO 2 (STORAGE & BACKUP)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

async function runAsyncTest(code, title, fn) {
  try {
    await fn();
    console.log(`[PASSOU] ${code} — ${title}`);
    passed++;
  } catch (err) {
    console.error(`[FALHOU] ${code} — ${title}`);
    console.error('   Detalhe do erro:', err.message);
    failed++;
  }
}

(async () => {
  // ---------------------------------------------------------------------------
  // TESTES DO MÓDULO 1 — MOTOR DE REGRAS DE NEGÓCIO E CRITÉRIO DE CONCLUSÃO
  // ---------------------------------------------------------------------------

  await runAsyncTest('M1-T01', 'Rejeição do antigo limite de 92%: ouvir 95% de um áudio de 300s (faltando 15s) NÃO conclui', async () => {
    const duration = 300; // 5 minutos
    let intervals = [];
    // Ouve 285 segundos (95% do áudio) e depois pula os últimos 15s até o fim
    for (let t = 0; t < 285; t += 1) {
      intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
    }
    // Tenta saltar de 285s para 299.5s
    intervals = StudyEngine.recordPlaybackTick(intervals, 285, 299.5, 1.0);
    intervals = StudyEngine.recordPlaybackTick(intervals, 299.5, 300, 1.0);

    const res = StudyEngine.evaluateAudioCompletion({
      duration: 300,
      currentTime: 300,
      listenedIntervals: intervals,
      reachedNaturalEnd: true
    });

    assert.strictEqual(res.isCompleted, false, 'Com 285.5s ouvidos de 300s (95.17%), NÃO pode concluir pois faltam 14.5s (> tolerância máxima de 1.5s-2s)');
    assert.strictEqual(res.status, 'in_progress');
    assert.strictEqual(res.uniqueSeconds, 285.5);
    assert.strictEqual(res.requiredSeconds, 298.5); // 300s - 1.5s de tolerância técnica
  });

  await runAsyncTest('M1-T02', 'Conclusão legítima (~100%): reprodução contínua até o término natural dentro da tolerância técnica de 1.5s', async () => {
    const duration = 300;
    let intervals = [];
    // Reproduz continuamente de 0 até 299.2s (diferença de 0.8s do final no evento ended do player)
    for (let t = 0; t < 299; t += 1) {
      intervals = StudyEngine.recordPlaybackTick(intervals, t, t + 1, 1.0);
    }
    intervals = StudyEngine.recordPlaybackTick(intervals, 299, 299.2, 1.0);

    const res = StudyEngine.evaluateAudioCompletion({
      duration: 300,
      currentTime: 299.2,
      listenedIntervals: intervals,
      reachedNaturalEnd: true
    });

    assert.strictEqual(res.isCompleted, true, 'Deveria concluir pois ouviu 299.2s de 300s (99.73%) e atingiu o término natural');
    assert.strictEqual(res.status, 'completed');
    assert.ok(res.technicalToleranceAppliedSec <= 2.0, 'Tolerância técnica nunca pode exceder 2 segundos');
  });

  await runAsyncTest('M1-T03', 'Término natural obrigatório: mesmo ouvindo 99.5%, se não chegou ao fim natural (ex.: pausou no final), não conclui', async () => {
    const duration = 100;
    let intervals = [[0, 99.5]];
    const res = StudyEngine.evaluateAudioCompletion({
      duration: 100,
      currentTime: 99.5,
      listenedIntervals: intervals,
      reachedNaturalEnd: false
    });
    assert.strictEqual(res.isCompleted, false, 'Sem evento de término natural (reachedNaturalEnd=false), não pode concluir');
    assert.strictEqual(res.status, 'in_progress');
  });

  await runAsyncTest('M1-T04', 'Recuperação pós-Force Stop (Parada Forçada): recupera áudio e posição salva sem marcar como concluído', async () => {
    const state = StudyEngine.createInitialState();
    state.subjects.push({ id: 'sub_pt', name: 'Português', currentCycleNumber: 1 });
    state.audios.push({
      id: 'aud_crase',
      subjectId: 'sub_pt',
      customName: 'Aula 01 — Crase',
      duration: 180,
      order: 0,
      status: 'in_progress',
      currentTime: 74.5,
      listenedIntervals: [[0, 74.5]]
    });
    state.playbackState = {
      activeSubjectId: 'sub_pt',
      activeAudioId: 'aud_crase',
      currentTime: 74.5,
      playbackRate: 1.25,
      isPlaying: true // Estava tocando quando sofreu Force Stop pelo sistema
    };

    const recovery = StudyEngine.recoverAfterUnexpectedStop(state);
    assert.strictEqual(recovery.recovered, true);
    assert.strictEqual(recovery.audioId, 'aud_crase');
    assert.strictEqual(recovery.resumePositionSec, 74.5, 'Deve recuperar exatamente a última posição salva (74.5s)');
    assert.strictEqual(recovery.uniqueListenedSeconds, 74.5, 'Deve preservar integralmente os intervalos já escutados');
    assert.strictEqual(recovery.status, 'in_progress', 'Jamais pode marcar o áudio interrompido como concluído');
    assert.strictEqual(state.playbackState.isPlaying, false, 'Após Force Stop, o estado reabre pausado pronto para retomar');
  });

  await runAsyncTest('M1-T05', 'Declaração explícita de limitação técnica (reprodução do player vs. atenção cognitiva/audibilidade)', async () => {
    const notice = StudyEngine.COMPLETION_POLICY.VERIFICATION_LIMITATION_NOTICE;
    assert.ok(notice.includes('reprodução registrada pelo player'), 'Deve declarar o que mede');
    assert.ok(notice.includes('não consegue determinar se você estava prestando atenção'), 'Deve explicitar limitação sobre atenção');
    assert.ok(notice.includes('efetivamente audível'), 'Deve explicitar limitação sobre audibilidade');
  });

  await runAsyncTest('M1-T06', 'Ciclos independentes e preservação de progresso na virada de múltiplos dias sem estudo', async () => {
    const state = StudyEngine.createInitialState();
    state.subjects.push(
      { id: 'pt', name: 'Português', currentCycleNumber: 1 },
      { id: 'mat', name: 'Matemática', currentCycleNumber: 1 }
    );
    state.audios.push(
      { id: 'p1', subjectId: 'pt', duration: 60, order: 0, status: 'completed', listenedIntervals: [[0, 60]] },
      { id: 'p2', subjectId: 'pt', duration: 60, order: 1, status: 'completed', listenedIntervals: [[0, 60]] },
      { id: 'm1', subjectId: 'mat', duration: 60, order: 0, status: 'completed', listenedIntervals: [[0, 60]] },
      { id: 'm2', subjectId: 'mat', duration: 60, order: 1, status: 'pending', listenedIntervals: [] }
    );
    state.routine[1] = ['pt', 'mat']; // Segunda-feira
    state.routine[5] = ['pt'];        // Sexta-feira

    // Passam-se 4 dias sem estudar (abre na Sexta-feira)
    const fridayOverview = StudyEngine.getTodayStudyOverview(state, new Date('2026-11-13T10:00:00-03:00'), 5);
    assert.strictEqual(fridayOverview.previousPendingSubjects.length, 1);
    assert.strictEqual(fridayOverview.previousPendingSubjects[0].subjectName, 'Matemática');

    // Matemática incompleta não pode iniciar novo ciclo
    const failMatCycle = StudyEngine.startNewSubjectCycle(state, 'mat', true);
    assert.strictEqual(failMatCycle.ok, false);

    // Português (100% concluído) inicia Ciclo #2 após confirmação do usuário
    const okPtCycle = StudyEngine.startNewSubjectCycle(state, 'pt', true);
    assert.strictEqual(okPtCycle.ok, true);
    assert.strictEqual(okPtCycle.newCycleNumber, 2);
    assert.strictEqual(state.cycleHistory.length, 1);
    assert.strictEqual(StudyEngine.getSubjectProgress(state, 'mat').completed, 1, 'Matemática permanece intacta');
  });

  // ---------------------------------------------------------------------------
  // TESTES DO MÓDULO 2 — DIRETÓRIOS NATIVOS, ESPAÇO LIVRE E BACKUP/RESTAURAÇÃO
  // ---------------------------------------------------------------------------

  await runAsyncTest('M2-T01', 'Mapeamento correto de diretórios nativos: Android usa DATA e iOS usa LIBRARY_NO_CLOUD (Library/NoCloud)', async () => {
    const androidTarget = LocalDB.resolvePlatformStorageTarget({
      isNativePlatform: () => true,
      getPlatform: () => 'android'
    });
    const iosTarget = LocalDB.resolvePlatformStorageTarget({
      isNativePlatform: () => true,
      getPlatform: () => 'ios'
    });
    const webTarget = LocalDB.resolvePlatformStorageTarget({
      isNativePlatform: () => false
    });

    assert.strictEqual(androidTarget.directory, 'DATA', 'Android deve usar Directory.Data (files/audios/)');
    assert.strictEqual(iosTarget.directory, 'LIBRARY_NO_CLOUD', 'iOS deve usar Directory.LibraryNoCloud (Library/NoCloud/audios/) e não Directory.Data');
    assert.strictEqual(webTarget.directory, 'INDEXED_DB');
  });

  await runAsyncTest('M2-T02', 'Verificação de espaço disponível e bloqueio preventivo com QuotaExceededError quando disco está cheio', async () => {
    await LocalDB.clearAllData();
    // Define limite simulado de 2 MB no dispositivo
    LocalDB.setSimulatedQuotaLimitForTests(2 * 1024 * 1024);

    // Tenta salvar um áudio de 500 KB com margem de segurança de 500 KB -> Deve passar (1 MB <= 2 MB)
    const buffer500KB = Buffer.alloc(500 * 1024, 1);
    const saveOk = await LocalDB.saveAudioBlob('aud_ok', buffer500KB, { safetyMarginBytes: 500 * 1024 });
    assert.strictEqual(saveOk.ok, true);

    // Tenta salvar outro áudio de 1.5 MB -> Deve lançar QuotaExceededError
    const buffer1500KB = Buffer.alloc(1500 * 1024, 2);
    let quotaErrorCaught = false;
    try {
      await LocalDB.saveAudioBlob('aud_overflow', buffer1500KB, { safetyMarginBytes: 500 * 1024 });
    } catch (err) {
      if (err.name === 'QuotaExceededError') {
        quotaErrorCaught = true;
      }
    }
    assert.strictEqual(quotaErrorCaught, true, 'Deveria bloquear a gravação e lançar QuotaExceededError quando o espaço é insuficiente');

    // Restaura limite normal
    LocalDB.setSimulatedQuotaLimitForTests(null);
  });

  await runAsyncTest('M2-T03', 'Backup e Restauração: exige confirmação antes de sobrescrever dados e restaura binários + estado fielmente', async () => {
    await LocalDB.clearAllData();
    const state = StudyEngine.createInitialState();
    state.subjects.push({ id: 'sub_const', name: 'Direito Constitucional', currentCycleNumber: 2 });
    state.audios.push({
      id: 'aud_art5',
      subjectId: 'sub_const',
      customName: 'Artigo 5º — Direitos e Garantias',
      originalFileName: 'artigo5.mp3',
      fileSize: 4096,
      duration: 120,
      order: 0,
      status: 'completed',
      listenedIntervals: [[0, 120]]
    });

    const sampleBinary = Buffer.from('FAKE_MP3_BINARY_PAYLOAD_FOR_BACKUP_TEST', 'utf-8');
    await LocalDB.saveAudioBlob('aud_art5', sampleBinary);
    await LocalDB.saveState(state);

    // Gera pacote completo de backup
    const backupPkg = await BackupManager.createFullBackupPackage(
      state,
      (id) => LocalDB.getAudioBlob(id),
      LocalDB.PLATFORM_STORAGE_SPEC
    );
    assert.strictEqual(backupPkg.manifestSummary.subjectsCount, 1);
    assert.strictEqual(backupPkg.manifestSummary.binariesCount, 1);

    // Tentativa de restaurar sobre dados existentes SEM confirmação do usuário -> Deve bloquear
    const unconfirmedRestore = await BackupManager.restoreFromBackupPayload({
      payload: backupPkg.zipBytes,
      confirmedByUser: false,
      hasExistingData: true
    });
    assert.strictEqual(unconfirmedRestore.ok, false);
    assert.strictEqual(unconfirmedRestore.requiresConfirmation, true);

    // Simula perda total dos dados locais
    await LocalDB.clearAllData();
    assert.strictEqual(await LocalDB.loadState(), null);
    assert.strictEqual(await LocalDB.getAudioBlob('aud_art5'), null);

    // Restaura COM confirmação explícita e verificação de capacidade
    const confirmedRestore = await BackupManager.restoreFromBackupPayload({
      payload: backupPkg.zipBytes,
      confirmedByUser: true,
      hasExistingData: false,
      checkCapacityFn: (bytes) => LocalDB.checkStorageCapacity(bytes, 1024),
      getAudioBlobFn: (id, meta) => LocalDB.getAudioBlob(id, meta),
      saveAudioBlobFn: (id, bin, meta) => LocalDB.saveAudioBlob(id, bin, Object.assign({ safetyMarginBytes: 1024 }, meta || {})),
      deleteAudioBlobFn: (id, meta) => LocalDB.deleteAudioBlob(id, meta),
      saveStateFn: (st) => LocalDB.saveState(st)
    });

    assert.strictEqual(confirmedRestore.ok, true);
    assert.strictEqual(confirmedRestore.restoredBinariesCount, 1);
    assert.strictEqual(confirmedRestore.restoredState.subjects[0].name, 'Direito Constitucional');

    const restoredBinary = await LocalDB.getAudioBlob('aud_art5');
    assert.ok(restoredBinary !== null && restoredBinary !== undefined, 'Binário restaurado não pode ser nulo');
    let restoredText = '';
    if (Buffer.isBuffer(restoredBinary)) {
      restoredText = restoredBinary.toString('utf-8');
    } else if (restoredBinary instanceof Uint8Array) {
      restoredText = Buffer.from(restoredBinary.buffer, restoredBinary.byteOffset, restoredBinary.byteLength).toString('utf-8');
    } else if (typeof restoredBinary.text === 'function') {
      restoredText = await restoredBinary.text();
    } else if (typeof restoredBinary.arrayBuffer === 'function') {
      restoredText = Buffer.from(await restoredBinary.arrayBuffer()).toString('utf-8');
    }
    assert.strictEqual(restoredText, 'FAKE_MP3_BINARY_PAYLOAD_FOR_BACKUP_TEST');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO DOS MÓDULOS 1 E 2: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');

  if (failed > 0) process.exit(1);
})();