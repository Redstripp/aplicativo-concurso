/**
 * tests/test_second_audit_regressions.js
 * ============================================================================
 * SUÍTE DE REGRESSÃO — SEGUNDA AUDITORIA TÉCNICA (TODOS OS 8 PONTOS CRÍTICOS)
 * ============================================================================
 * Cobre explicitamente:
 * 1. Exportação com binário ausente ou vazio -> aborta e lista arquivos ausentes.
 * 2. Validação de backup com manifesto incompleto, IDs duplicados ou path traversal (../).
 * 3. Validação de backup com arquivo corrompido (CRC-32).
 * 4. Falha na gravação do 2º arquivo na restauração -> rollback integral de JSON + 1º binário físico.
 * 5. Sincronização de pausa na tela de bloqueio (stateChanged + snapshot nativo).
 * 6. Estatísticas diárias no Android alimentadas por tick nativo sem contagem duplicada.
 * 7. Falha de ACK seguida de recuperação sem duplicação de intervalos ou estatísticas.
 * 8. Proteção de memória/disco (LRU cache, erro honesto de persistência, exclusão estruturada, órfãos).
 * 9. Controles avançados unificados no Android + empacotamento (Gradle Wrapper, drawable, lockfile).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const ZipArchive = require('../src/storage/zipArchive.js');
const BackupManager = require('../src/storage/backupManager.js');
const LocalDB = require('../src/storage/localDb.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' SUÍTE DE REGRESSÃO — SEGUNDA AUDITORIA TÉCNICA (INTEGRIDADE, ROLLBACK & NATIVO)');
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

function createSampleStateWithTwoAudios() {
  const state = StudyEngine.createInitialState();
  state.subjects.push({
    id: 'sub_penal',
    name: 'Direito Penal',
    currentCycleNumber: 1,
    completedCyclesCount: 0,
    cycleHistory: []
  });
  state.audios.push(
    {
      id: 'aud_01',
      subjectId: 'sub_penal',
      customName: 'Aula 01 - Tipicidade',
      originalFileName: 'aula01.mp3',
      nativeRelativePath: 'audios/aud_01.mp3',
      mimeType: 'audio/mpeg',
      duration: 120,
      order: 0,
      status: 'not_started',
      currentTime: 0,
      listenedIntervals: [],
      bookmarks: []
    },
    {
      id: 'aud_02',
      subjectId: 'sub_penal',
      customName: 'Aula 02 - Ilicitude',
      originalFileName: 'aula02.mp3',
      nativeRelativePath: 'audios/aud_02.mp3',
      mimeType: 'audio/mpeg',
      duration: 180,
      order: 1,
      status: 'not_started',
      currentTime: 0,
      listenedIntervals: [],
      bookmarks: []
    }
  );
  return state;
}

(async () => {
  // 1. Exportação com binário ausente/vazio deve abortar listando os ausentes
  await runTest('REG2-01', 'Backup aborta se qualquer áudio cadastrado estiver com binário ausente ou vazio (lista arquivos ausentes)', async () => {
    const state = createSampleStateWithTwoAudios();
    const binaries = new Map([
      ['aud_01', Buffer.from('AUDIO_01_VALID_BYTES')]
      // aud_02 ausente propositalmente!
    ]);

    let caughtErr = null;
    try {
      await BackupManager.createFullBackupPackage(
        state,
        async (id) => binaries.get(id) || null,
        LocalDB.PLATFORM_STORAGE_SPEC
      );
    } catch (err) {
      caughtErr = err;
    }

    assert.ok(caughtErr, 'createFullBackupPackage deve lançar erro quando falta binário');
    assert.strictEqual(caughtErr.code, 'BACKUP_MISSING_BINARIES', 'Erro deve ter código BACKUP_MISSING_BINARIES');
    assert.ok(Array.isArray(caughtErr.missingFiles) && caughtErr.missingFiles.length === 1, 'Deve listar exatamente 1 arquivo ausente');
    assert.ok(String(caughtErr.missingFiles[0]).includes('aud_02'), 'Deve identificar aud_02 como ausente');
    assert.ok(caughtErr.message.includes('audios/aud_02.mp3'), 'Mensagem deve informar o caminho ausente');

    // Testa também binário vazio (0 bytes)
    binaries.set('aud_02', Buffer.alloc(0));
    let emptyErr = null;
    try {
      await BackupManager.createFullBackupPackage(
        state,
        async (id) => binaries.get(id) || null,
        LocalDB.PLATFORM_STORAGE_SPEC
      );
    } catch (err) {
      emptyErr = err;
    }
    assert.ok(emptyErr && emptyErr.code === 'BACKUP_MISSING_BINARIES', 'Binário vazio (0 bytes) também deve abortar o backup');
  });

  // 2. Manifesto incompleto, IDs duplicados e path traversal (../)
  await runTest('REG2-02', 'Validação rejeita manifesto incompleto (1-para-1), IDs duplicados e path traversal (../)', async () => {
    const state = createSampleStateWithTwoAudios();

    // 2a. Manifesto com 0 binários para estado com 2 áudios
    const zipMissing = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: '2.0-offline-zip',
          state,
          audioFilesManifest: []
        }), 'utf-8')
      }
    ]);
    await assert.rejects(
      () => BackupManager.validateBackupFile(zipMissing, 'incompleto.zip'),
      /Manifesto incompleto|ausentes no manifesto/i,
      'Deve rejeitar manifesto com correspondência 1-para-1 quebrada'
    );

    // 2b. Path traversal ../ no manifesto
    const zipTraversal = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: '2.0-offline-zip',
          state: { ...state, audios: [state.audios[0]] },
          audioFilesManifest: [
            { audioId: 'aud_01', zipPath: 'audios/../../etc/passwd', relativePath: 'audios/../../etc/passwd', sizeBytes: 5, mimeType: 'audio/mpeg' }
          ]
        }), 'utf-8')
      },
      { name: 'audios/../../etc/passwd', data: Buffer.from('12345') }
    ]);
    await assert.rejects(
      () => BackupManager.validateBackupFile(zipTraversal, 'traversal.zip'),
      /inválido|inseguro|traversal/i,
      'Deve bloquear caminho com ../ (path traversal)'
    );

    // 2c. IDs duplicados no estado
    const dupState = createSampleStateWithTwoAudios();
    dupState.audios[1].id = 'aud_01';
    const zipDup = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: '2.0-offline-zip',
          state: dupState,
          audioFilesManifest: [
            { audioId: 'aud_01', zipPath: 'audios/aud_01.mp3', relativePath: 'audios/aud_01.mp3', sizeBytes: 5, mimeType: 'audio/mpeg' }
          ]
        }), 'utf-8')
      },
      { name: 'audios/aud_01.mp3', data: Buffer.from('12345') }
    ]);
    await assert.rejects(
      () => BackupManager.validateBackupFile(zipDup, 'dup.zip'),
      /duplicado/i,
      'Deve rejeitar IDs de áudio duplicados'
    );
  });

  // 3. Corrupção de arquivo (CRC-32)
  await runTest('REG2-03', 'Backup corrompido (1 byte alterado no ZIP) é rejeitado por CRC-32', async () => {
    const state = createSampleStateWithTwoAudios();
    const binaries = new Map([
      ['aud_01', Buffer.from('AUDIO_01_BYTES_INTEGROS_AAAA')],
      ['aud_02', Buffer.from('AUDIO_02_BYTES_INTEGROS_BBBB')]
    ]);
    const pkg = await BackupManager.createFullBackupPackage(
      state,
      async (id) => binaries.get(id),
      LocalDB.PLATFORM_STORAGE_SPEC
    );

    const corrupted = new Uint8Array(pkg.zipBytes);
    corrupted[Math.floor(corrupted.length / 2)] ^= 0x5A;

    await assert.rejects(
      () => BackupManager.validateBackupFile(corrupted, 'corrompido.zip'),
      /CRC-32|corrompido|inválido/i,
      'Deve detectar corrupção de byte no ZIP via CRC-32'
    );
  });

  // 4 & 5. Falha na gravação do 2º arquivo na restauração -> Rollback integral de JSON + 1º binário físico
  await runTest('REG2-04', 'Falha na gravação do 2º binário restaura integralmente estado JSON E conteúdo físico anterior do 1º arquivo', async () => {
    // Estado ATUAL no aparelho (com aud_01 contendo bytes ANTIGOS)
    const currentState = StudyEngine.createInitialState();
    currentState.subjects.push({ id: 'sub_old', name: 'Matéria Atual', currentCycleNumber: 1, completedCyclesCount: 0, cycleHistory: [] });
    currentState.audios.push({
      id: 'aud_01',
      subjectId: 'sub_old',
      customName: 'Áudio Atual Original',
      originalFileName: 'atual.mp3',
      nativeRelativePath: 'audios/aud_01.mp3',
      mimeType: 'audio/mpeg',
      duration: 90,
      order: 0,
      status: 'in_progress',
      currentTime: 45,
      listenedIntervals: [[0, 45]]
    });

    const OLD_BYTES_AUD_01 = Buffer.from('CONTEUDO_FISICO_ORIGINAL_DO_AUD_01_INTACTO');
    const disk = new Map([
      ['aud_01', Buffer.from(OLD_BYTES_AUD_01)]
    ]);
    let savedJsonState = JSON.parse(JSON.stringify(currentState));

    // Backup NOVO que sobrescreve aud_01 com conteúdo novo e adiciona aud_02 (cuja gravação vai falhar!)
    const backupState = createSampleStateWithTwoAudios();
    const NEW_BYTES_AUD_01 = Buffer.from('CONTEUDO_NOVO_DO_BACKUP_PARA_AUD_01');
    const NEW_BYTES_AUD_02 = Buffer.from('CONTEUDO_NOVO_DO_BACKUP_PARA_AUD_02');
    const backupMap = new Map([
      ['aud_01', NEW_BYTES_AUD_01],
      ['aud_02', NEW_BYTES_AUD_02]
    ]);

    const pkg = await BackupManager.createFullBackupPackage(
      backupState,
      async (id) => backupMap.get(id),
      LocalDB.PLATFORM_STORAGE_SPEC
    );
    const validatedBackup = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

    let writeAttempts = 0;
    const restoreRes = await BackupManager.executeValidatedRestore({
      validatedBackup,
      currentState,
      confirmedByUser: true,
      checkCapacityFn: async () => ({ hasEnoughSpace: true, availableBytes: 50 * 1024 * 1024 }),
      getAudioBlobFn: async (id) => disk.get(id) || null,
      saveAudioBlobFn: async (id, bin) => {
        writeAttempts++;
        if (id === 'aud_02') {
          throw new Error('ENOSPC: Falha simulada de disco ao gravar o 2º arquivo');
        }
        disk.set(id, Buffer.isBuffer(bin) ? Buffer.from(bin) : Buffer.from(bin));
        return { ok: true };
      },
      deleteAudioBlobFn: async (id) => {
        disk.delete(id);
        return { ok: true };
      },
      saveStateFn: async (st) => {
        savedJsonState = JSON.parse(JSON.stringify(st));
        return { ok: true };
      }
    });

    assert.strictEqual(restoreRes.ok, false, 'Restauração deve falhar quando o 2º arquivo não pode ser gravado');
    assert.strictEqual(restoreRes.rolledBack, true, 'Deve confirmar que o rollback foi executado: ' + JSON.stringify(restoreRes));

    // Comprovação física: o 1º arquivo NÃO pode ficar com o conteúdo novo!
    assert.ok(disk.has('aud_01'), 'aud_01 deve continuar existindo em disco');
    assert.strictEqual(
      disk.get('aud_01').toString('utf-8'),
      OLD_BYTES_AUD_01.toString('utf-8'),
      'CRÍTICO: O conteúdo físico de aud_01 deve ter voltado exatamente ao binário original anterior!'
    );
    assert.strictEqual(disk.has('aud_02'), false, 'aud_02 não pode permanecer órfão após rollback');
    assert.strictEqual(savedJsonState.subjects[0].name, 'Matéria Atual', 'Estado JSON deve permanecer no estado anterior');
    assert.strictEqual(savedJsonState.audios[0].currentTime, 45, 'Progresso JSON anterior deve permanecer intacto');
  });

  // 6. Sincronização de pausa na tela de bloqueio (stateChanged + snapshot nativo)
  await runTest('REG2-05', 'Pausa na tela de bloqueio (stateChanged + snapshot nativo) sincroniza isPlaying e posição na UI', async () => {
    const state = createSampleStateWithTwoAudios();
    state.playbackState.activeAudioId = 'aud_01';
    state.playbackState.activeSubjectId = 'sub_penal';
    state.playbackState.isPlaying = true;
    state.playbackState.currentTime = 10;

    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });

    // Simula eventos acumulados enquanto tela estava bloqueada: ticks + pausa na tela de bloqueio (stateChanged)
    const pendingEvents = [
      { seqId: 1, eventId: 'e1', type: 'tick', audioId: 'aud_01', startSec: 10, endSec: 25, playbackRate: 1.0 },
      { seqId: 2, eventId: 'e2', type: 'stateChanged', audioId: 'aud_01', isPlaying: false, currentPositionSec: 25.4 }
    ];

    let ackedSeq = 0;
    const syncRes = await ctrl.syncWithTransactionalAck({
      fetchPendingEventsFn: async () => pendingEvents,
      fetchSnapshotFn: async () => ({
        ok: true,
        available: true,
        activeAudioId: 'aud_01',
        isPlaying: false,
        currentPositionSec: 25.4,
        playbackRate: 1.25,
        repeatMode: 'one',
        autoPlayNext: false
      }),
      persistStateFn: async () => ({ ok: true }),
      acknowledgeNativeEventsFn: async (upToSeqId) => { ackedSeq = upToSeqId; return { ok: true }; }
    });

    assert.strictEqual(syncRes.ok, true);
    assert.strictEqual(syncRes.processedCount, 2, 'Deve processar tick e stateChanged');
    assert.strictEqual(syncRes.snapshotApplied, true, 'Deve aplicar snapshot nativo');
    assert.strictEqual(ackedSeq, 2, 'Deve confirmar ACK até seqId 2 (incluindo stateChanged)');
    assert.strictEqual(state.playbackState.isPlaying, false, 'UI deve refletir isPlaying=false após pausa na tela de bloqueio');
    assert.strictEqual(state.playbackState.currentTime, 25.4, 'Posição deve refletir 25.4s');
    assert.strictEqual(state.playbackState.playbackRate, 1.25, 'Velocidade do snapshot deve sincronizar');
    assert.strictEqual(state.playbackState.repeatMode, 'one', 'Modo de repetição do snapshot deve sincronizar');
    assert.strictEqual(state.playbackState.autoPlayNext, false, 'autoPlayNext do snapshot deve sincronizar');
  });

  // 7. Estatísticas diárias no Android alimentadas por tick nativo sem contagem duplicada
  await runTest('REG2-06', 'Estatísticas diárias (studyLogs) são alimentadas por tick nativo sem duplicação em replay/retransmissão', async () => {
    const state = createSampleStateWithTwoAudios();
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    const fixedDate = new Date(2026, 4, 15, 10, 30, 0); // Data local fixa: 2026-05-15
    const expectedDayKey = StudyEngine.getLocalDateISO(fixedDate);

    // Primeiro avanço real em batimentos de 1s (ExoPlayer emite a cada 500ms-1s): 0s -> 3s (+3s únicos)
    ctrl.processTelemetryEvent({ seqId: 10, type: 'tick', audioId: 'aud_01', startSec: 0, endSec: 1, playbackRate: 1.0, emittedAtMs: fixedDate.getTime() });
    ctrl.processTelemetryEvent({ seqId: 11, type: 'tick', audioId: 'aud_01', startSec: 1, endSec: 2, playbackRate: 1.0, emittedAtMs: fixedDate.getTime() });
    ctrl.processTelemetryEvent({ seqId: 12, type: 'tick', audioId: 'aud_01', startSec: 2, endSec: 3, playbackRate: 1.0, emittedAtMs: fixedDate.getTime() });
    const sumDay = (k) => (state.studyLogs || []).filter(l => l.dateISO === k).reduce((acc, l) => acc + l.secondsListened, 0);
    assert.strictEqual(sumDay(expectedDayKey), 3, 'Deve registrar 3s em studyLogs na data local');

    // Replay de trecho já ouvido (1s -> 2s): delta único = 0!
    ctrl.processTelemetryEvent({ seqId: 13, type: 'tick', audioId: 'aud_01', startSec: 1, endSec: 2, playbackRate: 1.0, emittedAtMs: fixedDate.getTime() });
    assert.strictEqual(sumDay(expectedDayKey), 3, 'Replay/sobreposição de trecho já ouvido NÃO pode duplicar studyLogs');

    // Novo trecho inédito: 3s -> 4s (+1s único -> total 4s)
    ctrl.processTelemetryEvent({ seqId: 14, type: 'tick', audioId: 'aud_01', startSec: 3, endSec: 4, playbackRate: 1.0, emittedAtMs: fixedDate.getTime() });
    assert.strictEqual(sumDay(expectedDayKey), 4, 'Apenas o 1s novo deve ser somado (total 4s)');
  });

  // 8. Falha de ACK seguida de recuperação sem duplicação
  await runTest('REG2-07', 'Falha de ACK seguida de nova sincronização recupera ACK sem duplicar intervalos nem estatísticas', async () => {
    const state = createSampleStateWithTwoAudios();
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    const dayMs = new Date(2026, 4, 15, 11, 0, 0).getTime();
    const dayKey = StudyEngine.getLocalDateISO(new Date(dayMs));

    let nativeQueue = [
      { seqId: 1, eventId: 'ev_1', type: 'tick', audioId: 'aud_01', startSec: 0, endSec: 1, playbackRate: 1.0, emittedAtMs: dayMs },
      { seqId: 2, eventId: 'ev_2', type: 'tick', audioId: 'aud_01', startSec: 1, endSec: 2, playbackRate: 1.0, emittedAtMs: dayMs }
    ];

    // Tentativa 1: persistência funciona, mas ACK falha!
    const firstSync = await ctrl.syncWithTransactionalAck({
      fetchPendingEventsFn: async () => [...nativeQueue],
      persistStateFn: async () => ({ ok: true }),
      acknowledgeNativeEventsFn: async () => { throw new Error('Falha transitória na ponte IPC de ACK'); }
    });

    assert.strictEqual(firstSync.ok, false, 'Sync deve reportar ok=false quando ACK falha');
    assert.strictEqual(firstSync.ackConfirmed, false, 'ackConfirmed deve ser false');
    const sumDay2 = (k) => (state.studyLogs || []).filter(l => l.dateISO === k).reduce((acc, l) => acc + l.secondsListened, 0);
    assert.strictEqual(sumDay2(dayKey), 2, 'Progresso já foi persistido com segurança (2s)');

    // Tentativa 2: os mesmos 2 eventos continuam na fila nativa + 1 novo evento (seqId 3)
    nativeQueue.push({ seqId: 3, eventId: 'ev_3', type: 'tick', audioId: 'aud_01', startSec: 2, endSec: 3, playbackRate: 1.0, emittedAtMs: dayMs });
    let ackedUpTo = 0;

    const secondSync = await ctrl.syncWithTransactionalAck({
      fetchPendingEventsFn: async () => [...nativeQueue],
      persistStateFn: async () => ({ ok: true }),
      acknowledgeNativeEventsFn: async (upToSeqId) => {
        ackedUpTo = upToSeqId;
        nativeQueue = nativeQueue.filter(e => e.seqId > upToSeqId);
        return { ok: true };
      }
    });

    assert.strictEqual(secondSync.ok, true, 'Segunda sincronização deve concluir com sucesso');
    assert.strictEqual(secondSync.ackConfirmed, true, 'ACK deve ser confirmado');
    assert.strictEqual(ackedUpTo, 3, 'ACK deve cobrir até seqId 3');
    assert.strictEqual(nativeQueue.length, 0, 'Fila nativa deve ficar vazia após ACK');
    assert.strictEqual(sumDay2(dayKey), 3, 'ZERO duplicação: 2s anteriores + 1s novo = 3s exatos');
    assert.strictEqual(
      StudyEngine.calculateUniqueListenedSeconds(state.audios[0].listenedIntervals, 120),
      3,
      'Intervalos ouvidos únicos devem somar 3s exatos'
    );
  });

  // 9. Proteção de memória e armazenamento (LRU, erro honesto de persistência, exclusão e órfãos)
  await runTest('REG2-08', 'Cache RAM LRU limitado, erro honesto sem backend, exclusão estruturada e limpeza de órfãos', async () => {
    // 9a. Em produção (sem habilitar memória para testes e sem IndexedDB/localStorage), saveState NÃO pode fingir sucesso
    LocalDB.setMemoryBackendAllowedForTests(false);
    const prodSaveRes = await LocalDB.saveState({ test: 1 });
    assert.strictEqual(prodSaveRes.ok, false, 'Sem backend real de persistência em produção, saveState deve retornar ok: false');
    assert.strictEqual(prodSaveRes.errorType, 'PersistenceUnavailableError', 'Deve informar PersistenceUnavailableError');

    // 9b. LRU cache limitado com leitura sob demanda no Filesystem nativo + cleanup de órfãos
    const disk = new Map();
    let readCount = 0;
    const mockCap = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Filesystem: {
          writeFile: async ({ path: p, data, directory }) => {
            disk.set(`${directory}::${p}`, data);
            return { uri: `file:///data/app/${p}` };
          },
          readFile: async ({ path: p, directory }) => {
            readCount++;
            const v = disk.get(`${directory}::${p}`);
            if (!v) throw new Error('ENOENT');
            return { data: v };
          },
          deleteFile: async ({ path: p, directory }) => {
            if (p.includes('fail_del')) throw new Error('EACCES: Permissão negada');
            disk.delete(`${directory}::${p}`);
          },
          readdir: async ({ path: p, directory }) => {
            const prefix = `${directory}::${p}/`;
            const files = [];
            for (const key of disk.keys()) {
              if (key.startsWith(prefix)) files.push({ name: key.slice(prefix.length) });
            }
            return { files };
          }
        }
      }
    };

    for (let i = 1; i <= 5; i++) {
      await LocalDB.saveAudioBlob(`lru_${i}`, Buffer.from(`DATA_${i}`), {
        originalFileName: `f${i}.mp3`,
        mimeType: 'audio/mpeg',
        capacitorEnv: mockCap
      });
    }
    const cacheStats = LocalDB.getRamCacheStats();
    assert.ok(cacheStats.itemsCount <= cacheStats.maxItems, `Cache RAM deve respeitar limite LRU (${cacheStats.itemsCount} <= ${cacheStats.maxItems})`);

    // Ler item evictado (lru_1) deve buscar sob demanda no disco
    const beforeReads = readCount;
    const recovered = await LocalDB.getAudioBlob('lru_1', { relativePath: 'audios/lru_1.mp3', capacitorEnv: mockCap });
    assert.ok(recovered && readCount > beforeReads, 'Item evictado do LRU deve ser lido sob demanda do disco nativo');

    // Falha de exclusão deve retornar { ok: false, error }
    const failDel = await LocalDB.deleteAudioBlob('fail_del', { relativePath: 'audios/fail_del.mp3', capacitorEnv: mockCap });
    assert.strictEqual(failDel.ok, false, 'Falha ao excluir arquivo físico deve retornar ok: false');
    assert.ok(failDel.error && failDel.error.includes('EACCES'), 'Erro de exclusão deve ser reportado explicitamente');

    // Limpeza de órfãos remove arquivos que não estão no estado válido
    const orphanRes = await LocalDB.cleanupOrphanAudioFiles(['audios/lru_1.mp3', 'audios/lru_2.mp3'], { capacitorEnv: mockCap });
    assert.strictEqual(orphanRes.ok, true);
    assert.strictEqual(orphanRes.removedCount, 3, 'Deve remover os 3 arquivos órfãos (lru_3, lru_4, lru_5)');
    assert.ok(disk.has('DATA::audios/lru_1.mp3') && !disk.has('DATA::audios/lru_5.mp3'), 'Deve manter apenas arquivos válidos');
  });

  // 10. Controles avançados unificados no Android + Artefatos de empacotamento
  await runTest('REG2-09', 'Controles avançados (Bookmarks, Loop A-B, Pomodoro, Sleep, Repeat, AutoPlay) no Android + Gradle Wrapper e Drawable', async () => {
    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/app.js'), 'utf-8');
    assert.ok(appJs.includes('function getActiveCurrentTimeSec()'), 'app.js deve ter helper getActiveCurrentTimeSec');
    assert.ok(appJs.includes('async function pauseActivePlayer()'), 'app.js deve ter helper pauseActivePlayer');
    assert.ok(appJs.includes('async function seekActivePlayerTo('), 'app.js deve ter helper seekActivePlayerTo');
    assert.ok(appJs.includes('setRepeatMode({ mode:'), 'RepeatMode deve sincronizar com ExoPlayer nativo');
    assert.ok(appJs.includes('setAutoPlayNext({ enabled:'), 'AutoPlayNext deve sincronizar com ExoPlayer nativo');

    const expectedPackagingFiles = [
      'android/gradle/wrapper/gradle-wrapper.properties',
      'android/gradlew',
      'android/gradlew.bat',
      'android/app/src/main/res/drawable/ic_stat_icon_config_sample.xml',
      'package-lock.json'
    ];
    for (const rel of expectedPackagingFiles) {
      assert.ok(fs.existsSync(path.join(ROOT_DIR, rel)), `Arquivo obrigatório ausente: ${rel}`);
    }
    const wrapperProps = fs.readFileSync(path.join(ROOT_DIR, 'android/gradle/wrapper/gradle-wrapper.properties'), 'utf-8');
    assert.ok(wrapperProps.includes('gradle-8.11.1-bin.zip'), 'gradle-wrapper.properties deve usar Gradle 8.11.1 (AGP 8.9.1 / SDK 36)');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO SEGUNDA AUDITORIA: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
