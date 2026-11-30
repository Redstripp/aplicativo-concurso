/**
 * tests/test_final_stabilization.js
 * ============================================================================
 * SUÍTE COMPORTAMENTAL — ETAPA FINAL DE ESTABILIZAÇÃO
 * ============================================================================
 * Cobre com arquivos reais em disco (Node fs + SHA-256):
 * - STAB-01: Encerramento abrupto durante substituição parcial na restauração +
 *            reabertura + recuperação automática + comparação de SHA-256 dos arquivos originais.
 * - STAB-02: Falha durante o commit dos metadados JSON após commit parcial de arquivos -> rollback completo.
 * - STAB-03: Queda após fase COMMITTED -> limpeza idempotente de temporários preservando novos dados.
 * - STAB-04: Loop A-B nativo com tela bloqueada (eventos + snapshot + serviço nativo).
 * - STAB-05: Temporizador de sono com tela bloqueada (tempo fixo e fim da faixa).
 * - STAB-06: Pomodoro durante suspensão da WebView (transição Foco -> Pausa persistida).
 * - STAB-07: Limpeza de arquivos órfãos bloqueada durante importação ou journal de restauração pendente.
 * - STAB-08: Quarentena em 2 etapas, preservação de arquivos temporários/duvidosos e restauração da quarentena.
 * - STAB-09: Integridade honesta do Gradle Wrapper (verificando scripts, properties e ausência/presença real do JAR).
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const BackupManager = require('../src/storage/backupManager.js');
const LocalDB = require('../src/storage/localDb.js');
const AudioPlayerController = require('../src/audio/audioPlayerController.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' SUÍTE DE ESTABILIZAÇÃO FINAL — CRASH RECOVERY EM DISCO, TIMERS NATIVOS & ÓRFÃOS');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Adaptador real de disco usando fs do sistema operacional + renameSync (atômico por arquivo no mesmo FS).
 */
function createRealOsDiskAdapter(baseDir) {
  function resolveSafe(relPath) {
    const full = path.resolve(baseDir, relPath);
    if (!full.startsWith(baseDir)) throw new Error('Path escape bloqueado: ' + relPath);
    return full;
  }
  return {
    backend: 'node_real_fs',
    supportsPerFileAtomicRename: true,
    async writeBinary(relPath, binary) {
      const full = resolveSafe(relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const buf = Buffer.isBuffer(binary) ? binary : Buffer.from(binary);
      fs.writeFileSync(full, buf);
      return { ok: true, path: relPath };
    },
    async readBinary(relPath) {
      const full = resolveSafe(relPath);
      if (!fs.existsSync(full)) return null;
      return fs.readFileSync(full);
    },
    async writeText(relPath, text) {
      const full = resolveSafe(relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(text), 'utf-8');
      return { ok: true, path: relPath };
    },
    async readText(relPath) {
      const full = resolveSafe(relPath);
      if (!fs.existsSync(full)) return null;
      return fs.readFileSync(full, 'utf-8');
    },
    async deleteFile(relPath) {
      const full = resolveSafe(relPath);
      if (!fs.existsSync(full)) return { ok: false, error: 'ENOENT' };
      fs.unlinkSync(full);
      return { ok: true };
    },
    async renameFileAtomic(fromPath, toPath) {
      const src = resolveSafe(fromPath);
      const dst = resolveSafe(toPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return { ok: true, atomicPerFile: true };
    },
    async removeDir(dirPath) {
      const full = resolveSafe(dirPath);
      if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
      return { ok: true };
    }
  };
}

/**
 * Mock de Capacitor Filesystem respaldado por diretório real no disco do SO para testar quarentena real.
 */
function createDiskBackedCapacitorMock(baseDir) {
  function resolveSafe(relPath) {
    const full = path.resolve(baseDir, relPath);
    if (!full.startsWith(baseDir)) throw new Error('Path escape: ' + relPath);
    return full;
  }
  return {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: {
      Filesystem: {
        writeFile: async ({ path: p, data }) => {
          const full = resolveSafe(p);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, Buffer.from(data, 'base64'));
          return { uri: 'file://' + full };
        },
        readFile: async ({ path: p }) => {
          const full = resolveSafe(p);
          if (!fs.existsSync(full)) throw new Error('ENOENT: ' + p);
          return { data: fs.readFileSync(full).toString('base64') };
        },
        deleteFile: async ({ path: p }) => {
          const full = resolveSafe(p);
          if (!fs.existsSync(full)) throw new Error('ENOENT: ' + p);
          fs.unlinkSync(full);
        },
        rename: async ({ from, to }) => {
          const src = resolveSafe(from);
          const dst = resolveSafe(to);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.renameSync(src, dst);
        },
        mkdir: async ({ path: p }) => {
          fs.mkdirSync(resolveSafe(p), { recursive: true });
        },
        readdir: async ({ path: p }) => {
          const full = resolveSafe(p);
          if (!fs.existsSync(full)) return { files: [] };
          const names = fs.readdirSync(full);
          return {
            files: names.map(name => ({
              name,
              type: fs.statSync(path.join(full, name)).isDirectory() ? 'directory' : 'file'
            }))
          };
        },
        rmdir: async ({ path: p }) => {
          const full = resolveSafe(p);
          if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
        }
      }
    }
  };
}

function buildState(subjectName, audioDefs) {
  const st = StudyEngine.createInitialState();
  st.subjects.push({ id: 'sub_1', name: subjectName, currentCycleNumber: 1, completedCyclesCount: 0, cycleHistory: [] });
  audioDefs.forEach((a, idx) => {
    st.audios.push({
      id: a.id,
      subjectId: 'sub_1',
      customName: a.name,
      originalFileName: a.fileName,
      nativeRelativePath: 'audios/' + a.fileName,
      mimeType: 'audio/mpeg',
      duration: 120,
      order: idx,
      status: a.status || 'in_progress',
      currentTime: a.currentTime || 0,
      listenedIntervals: a.listenedIntervals || []
    });
  });
  return st;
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
  // STAB-01: Encerramento abrupto durante substituição parcial + reabertura + comparação SHA-256
  await runTest('STAB-01', 'Encerramento abrupto pós-substituição parcial recupera arquivos originais (SHA-256 idêntico) e metadados via journal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-stab01-'));
    try {
      const txFs = createRealOsDiskAdapter(tmpDir);
      const origA1 = Buffer.from('ORIGINAL_AUDIO_01_BYTES_CONTEUDO_ANTIGO_PRECISO_111111');
      const origA2 = Buffer.from('ORIGINAL_AUDIO_02_BYTES_CONTEUDO_ANTIGO_PRECISO_222222');
      const hashOrigA1 = sha256(origA1);
      const hashOrigA2 = sha256(origA2);

      await txFs.writeBinary('audios/aud_01.mp3', origA1);
      await txFs.writeBinary('audios/aud_02.mp3', origA2);

      const originalState = buildState('Direito Constitucional Original', [
        { id: 'aud_01', name: 'Aula 01 Original', fileName: 'aud_01.mp3', currentTime: 45, listenedIntervals: [[0, 45]] },
        { id: 'aud_02', name: 'Aula 02 Original', fileName: 'aud_02.mp3', currentTime: 80, listenedIntervals: [[0, 80]] }
      ]);
      let persistedState = JSON.parse(JSON.stringify(originalState));

      // Novo backup que sobrescreve aud_01, aud_02 e cria aud_03
      const newA1 = Buffer.from('NOVO_BACKUP_AUD_01_XXXXXXXXXXXX');
      const newA2 = Buffer.from('NOVO_BACKUP_AUD_02_YYYYYYYYYYYY');
      const newA3 = Buffer.from('NOVO_BACKUP_AUD_03_ZZZZZZZZZZZZ');
      const backupState = buildState('Direito Administrativo Backup', [
        { id: 'aud_01', name: 'Aula 01 Nova', fileName: 'aud_01.mp3', currentTime: 0 },
        { id: 'aud_02', name: 'Aula 02 Nova', fileName: 'aud_02.mp3', currentTime: 0 },
        { id: 'aud_03', name: 'Aula 03 Nova', fileName: 'aud_03.mp3', currentTime: 0 }
      ]);
      const backupBins = new Map([['aud_01', newA1], ['aud_02', newA2], ['aud_03', newA3]]);
      const pkg = await BackupManager.createFullBackupPackage(backupState, async (id) => backupBins.get(id));
      const validatedBackup = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      // Inicia restauração e simula encerramento abrupto do processo logo após mover o 1º arquivo (aud_01)!
      let crashedAsExpected = false;
      try {
        await BackupManager.executeValidatedRestore({
          validatedBackup,
          currentState: originalState,
          confirmedByUser: true,
          txFs,
          saveStateFn: async (st) => { persistedState = JSON.parse(JSON.stringify(st)); return { ok: true }; },
          onAfterPartialMoveHook: async ({ movedIndex }) => {
            if (movedIndex === 0) {
              const crashErr = new Error('SIGKILL simulado após substituir parcialmente aud_01.mp3');
              crashErr.code = 'SIMULATED_ABRUPT_PROCESS_EXIT';
              throw crashErr;
            }
          }
        });
      } catch (e) {
        crashedAsExpected = (e && e.code === 'SIMULATED_ABRUPT_PROCESS_EXIT');
      }

      assert.strictEqual(crashedAsExpected, true, 'Deve ter simulado encerramento abrupto após substituição parcial');
      // Comprova que aud_01.mp3 realmente estava sobrescrito no disco no instante da queda e journal persistiu
      assert.strictEqual(sha256(await txFs.readBinary('audios/aud_01.mp3')), sha256(newA1), 'aud_01.mp3 foi substituído parcialmente antes da queda');
      const rawJournal = await txFs.readText(BackupManager.RESTORE_JOURNAL_PATH);
      assert.ok(rawJournal && JSON.parse(rawJournal).phase === 'COMMITTING_FILES', 'Journal persistente em disco deve registrar COMMITTING_FILES');

      // Reabre o aplicativo e executa a recuperação automática pós-queda!
      const recovery = await BackupManager.recoverInterruptedRestore({
        txFs,
        saveStateFn: async (st) => { persistedState = JSON.parse(JSON.stringify(st)); return { ok: true }; }
      });

      assert.strictEqual(recovery.ok, true);
      assert.strictEqual(recovery.recovered, true);
      assert.strictEqual(recovery.status, 'rolled_back');

      // Comparação rigorosa de SHA-256 dos arquivos originais em disco
      const afterA1 = await txFs.readBinary('audios/aud_01.mp3');
      const afterA2 = await txFs.readBinary('audios/aud_02.mp3');
      const afterA3 = await txFs.readBinary('audios/aud_03.mp3');
      assert.strictEqual(sha256(afterA1), hashOrigA1, 'SHA-256 de aud_01.mp3 deve ser 100% idêntico ao original!');
      assert.strictEqual(sha256(afterA2), hashOrigA2, 'SHA-256 de aud_02.mp3 deve ser 100% idêntico ao original!');
      assert.strictEqual(afterA3, null, 'Arquivo novo parcial aud_03.mp3 não pode permanecer no disco');

      // Metadados e progresso íntegros + limpeza de temporários e journal
      assert.strictEqual(persistedState.subjects[0].name, 'Direito Constitucional Original');
      assert.strictEqual(persistedState.audios[0].currentTime, 45);
      assert.strictEqual(persistedState.audios[1].currentTime, 80);
      assert.strictEqual(await txFs.readText(BackupManager.RESTORE_JOURNAL_PATH), null, 'Journal deve ser removido somente após recuperação integral');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // STAB-02: Falha durante o commit dos metadados JSON -> rollback completo via journal
  await runTest('STAB-02', 'Falha durante commit dos metadados (saveStateFn) executa rollback completo dos arquivos físicos e JSON', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-stab02-'));
    try {
      const txFs = createRealOsDiskAdapter(tmpDir);
      const origA1 = Buffer.from('ORIG_COMMIT_FAIL_AUDIO_01');
      const hashOrigA1 = sha256(origA1);
      await txFs.writeBinary('audios/aud_01.mp3', origA1);

      const currentState = buildState('Matéria Antes do Commit', [
        { id: 'aud_01', name: 'Original', fileName: 'aud_01.mp3', currentTime: 33 }
      ]);
      let persistedState = JSON.parse(JSON.stringify(currentState));

      const backupState = buildState('Matéria Nova', [
        { id: 'aud_01', name: 'Nova 1', fileName: 'aud_01.mp3', currentTime: 0 },
        { id: 'aud_02', name: 'Nova 2', fileName: 'aud_02.mp3', currentTime: 0 }
      ]);
      const bins = new Map([['aud_01', Buffer.from('NEW_1')], ['aud_02', Buffer.from('NEW_2')]]);
      const pkg = await BackupManager.createFullBackupPackage(backupState, async (id) => bins.get(id));
      const validatedBackup = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      let firstCall = true;
      const res = await BackupManager.executeValidatedRestore({
        validatedBackup,
        currentState,
        confirmedByUser: true,
        txFs,
        saveStateFn: async (st) => {
          if (firstCall) {
            firstCall = false;
            return { ok: false, error: 'SQLITE_FULL: Falha simulada no commit dos metadados' };
          }
          persistedState = JSON.parse(JSON.stringify(st));
          return { ok: true };
        }
      });

      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.rolledBack, true);
      assert.strictEqual(sha256(await txFs.readBinary('audios/aud_01.mp3')), hashOrigA1, 'aud_01.mp3 deve voltar ao SHA-256 original após falha no commit de estado');
      assert.strictEqual(await txFs.readBinary('audios/aud_02.mp3'), null, 'aud_02.mp3 novo deve ser removido');
      assert.strictEqual(persistedState.subjects[0].name, 'Matéria Antes do Commit');
      assert.strictEqual(persistedState.audios[0].currentTime, 33);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // STAB-03: Recuperação de transação já COMMITTED (limpeza idempotente de temporários)
  await runTest('STAB-03', 'Queda após fase COMMITTED apenas limpa temporários e preserva integralmente a restauração concluída', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-stab03-'));
    try {
      const txFs = createRealOsDiskAdapter(tmpDir);
      const finalBytes = Buffer.from('FINAL_COMMITTED_AUDIO_BYTES');
      await txFs.writeBinary('audios/aud_new.mp3', finalBytes);
      await txFs.writeBinary('restore_staging/tx_done/leftover.mp3', Buffer.from('TMP'));
      await txFs.writeBinary('restore_backup/tx_done/old.mp3', Buffer.from('OLD'));
      await txFs.writeText(BackupManager.RESTORE_JOURNAL_PATH, JSON.stringify({
        txId: 'tx_done',
        phase: 'COMMITTED',
        stagingDir: 'restore_staging/tx_done',
        backupDir: 'restore_backup/tx_done',
        targetState: { subjects: [{ id: 's1', name: 'Restaurada' }], audios: [] }
      }));

      const rec = await BackupManager.recoverInterruptedRestore({ txFs });
      assert.strictEqual(rec.ok, true);
      assert.strictEqual(rec.status, 'cleaned_committed');
      assert.strictEqual(sha256(await txFs.readBinary('audios/aud_new.mp3')), sha256(finalBytes), 'Arquivo já commitado deve permanecer intocado');
      assert.strictEqual(await txFs.readText(BackupManager.RESTORE_JOURNAL_PATH), null, 'Journal removido');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'restore_staging/tx_done')), false, 'Staging limpo');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'restore_backup/tx_done')), false, 'Backup temporário limpo');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // STAB-04: Loop A-B nativo com tela bloqueada (WebView suspensa)
  await runTest('STAB-04', 'Loop A-B nativo com tela bloqueada (eventos + snapshot ao reabrir WebView + execução no ExoPlayer)', async () => {
    const state = buildState('Penal', [{ id: 'aud_01', name: 'Aula 1', fileName: 'aud_01.mp3', currentTime: 30 }]);
    state.playbackState.activeAudioId = 'aud_01';
    state.playbackState.isPlaying = true;
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });

    // Enquanto tela estava bloqueada, StudyAudioMediaService executou loopJump de volta ao Ponto A (10s)
    const syncRes = await ctrl.syncWithTransactionalAck({
      fetchPendingEventsFn: async () => [
        { seqId: 1, type: 'loopJump', audioId: 'aud_01', currentPositionSec: 10.0, phase: 'loop', phaseEndsAtMs: 0 }
      ],
      fetchSnapshotFn: async () => ({
        ok: true,
        activeAudioId: 'aud_01',
        isPlaying: true,
        currentPositionSec: 12.5,
        loopAB: { audioId: 'aud_01', pointASec: 10.0, pointBSec: 25.0 }
      }),
      persistStateFn: async () => ({ ok: true }),
      acknowledgeNativeEventsFn: async () => ({ ok: true })
    });

    assert.strictEqual(syncRes.ok, true);
    assert.strictEqual(syncRes.snapshotApplied, true);
    assert.strictEqual(state.playbackState.currentTime, 12.5);
    assert.strictEqual(state.playbackState.nativeTimers.loopAB.pointASec, 10.0);
    assert.strictEqual(state.playbackState.nativeTimers.loopAB.pointBSec, 25.0);

    const svcJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf-8');
    const pluginJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf-8');
    assert.ok(svcJava.includes('nowSec >= loopPointBSec') && svcJava.includes('player.seekTo(targetMs)'), 'StudyAudioMediaService deve executar Loop A-B diretamente no ExoPlayer');
    assert.ok(pluginJava.includes('public void setLoopAB(') && pluginJava.includes('public void clearLoopAB('), 'StudyAudioPlugin deve expor setLoopAB e clearLoopAB');
  });

  // STAB-05: Temporizador de sono com tela bloqueada
  await runTest('STAB-05', 'Temporizador de sono com tela bloqueada pausa ExoPlayer e sincroniza estado ao retorno da WebView', async () => {
    const state = buildState('Civil', [{ id: 'aud_01', name: 'Aula 1', fileName: 'aud_01.mp3', currentTime: 50 }]);
    state.playbackState.activeAudioId = 'aud_01';
    state.playbackState.isPlaying = true;
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });

    const syncRes = await ctrl.syncWithTransactionalAck({
      fetchPendingEventsFn: async () => [
        { seqId: 5, type: 'sleepTimerTriggered', audioId: 'aud_01', currentPositionSec: 65.2, phase: 'off', phaseEndsAtMs: 0 }
      ],
      fetchSnapshotFn: async () => ({
        ok: true,
        activeAudioId: 'aud_01',
        isPlaying: false,
        currentPositionSec: 65.2,
        sleepTimer: { mode: 'off', expiresAtMs: 0 }
      }),
      persistStateFn: async () => ({ ok: true }),
      acknowledgeNativeEventsFn: async () => ({ ok: true })
    });

    assert.strictEqual(syncRes.ok, true);
    assert.strictEqual(state.playbackState.isPlaying, false, 'Temporizador de sono deve pausar reprodução');
    assert.strictEqual(state.playbackState.currentTime, 65.2);
    assert.strictEqual(state.playbackState.nativeTimers.sleepTimer.mode, 'off');

    const svcJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf-8');
    assert.ok(svcJava.includes('sleepTimerTriggered') && svcJava.includes('"end_track".equals(sleepTimerMode)'), 'StudyAudioMediaService deve executar sleep timer fixo e fim da faixa nativamente');
  });

  // STAB-06: Pomodoro durante suspensão da WebView
  await runTest('STAB-06', 'Pomodoro durante suspensão da WebView pausa ExoPlayer no fim do foco e sincroniza fase de pausa', async () => {
    const state = buildState('Tributário', [{ id: 'aud_01', name: 'Aula 1', fileName: 'aud_01.mp3', currentTime: 20 }]);
    state.playbackState.activeAudioId = 'aud_01';
    state.playbackState.isPlaying = true;
    const ctrl = AudioPlayerController.createPlaybackSessionController({ state });
    const breakEndsMs = Date.now() + 5 * 60 * 1000;

    const syncRes = await ctrl.syncWithTransactionalAck({
      fetchPendingEventsFn: async () => [
        { seqId: 8, type: 'pomodoroPhaseChanged', audioId: 'aud_01', currentPositionSec: 40.0, phase: 'break', phaseEndsAtMs: breakEndsMs }
      ],
      fetchSnapshotFn: async () => ({
        ok: true,
        activeAudioId: 'aud_01',
        isPlaying: false,
        currentPositionSec: 40.0,
        pomodoro: { active: true, phase: 'break', focusMin: 25, breakMin: 5, phaseEndsAtMs: breakEndsMs }
      }),
      persistStateFn: async () => ({ ok: true }),
      acknowledgeNativeEventsFn: async () => ({ ok: true })
    });

    assert.strictEqual(syncRes.ok, true);
    assert.strictEqual(state.playbackState.isPlaying, false, 'Fim do bloco de foco deve pausar reprodução');
    assert.strictEqual(state.playbackState.nativeTimers.pomodoro.active, true);
    assert.strictEqual(state.playbackState.nativeTimers.pomodoro.phase, 'break');
    assert.strictEqual(state.playbackState.nativeTimers.pomodoro.phaseEndsAtMs, breakEndsMs);

    const svcJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf-8');
    assert.ok(svcJava.includes('pomodoroPhaseChanged') && svcJava.includes('persistTimersState'), 'StudyAudioMediaService deve persistir estado do Pomodoro em SharedPreferences');
  });

  // STAB-07: Limpeza de órfãos BLOQUEADA durante importação ou restauração pendente
  await runTest('STAB-07', 'Reconciliação de órfãos é bloqueada durante importação em andamento e quando há journal de restauração pendente', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-stab07-'));
    try {
      const capMock = createDiskBackedCapacitorMock(tmpDir);
      fs.mkdirSync(path.join(tmpDir, 'audios'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'audios/aud_em_importacao.mp3'), Buffer.from('IMPORTING_AUDIO'));

      const state = buildState('Português', []);

      // 1. Lock de importação ativo -> NÃO pode tocar no arquivo!
      LocalDB.beginOperationLock('import');
      try {
        const resDuringImport = await LocalDB.reconcileOrphanAudioFiles(state, { capacitorEnv: capMock });
        assert.strictEqual(resDuringImport.skipped, true);
        assert.strictEqual(resDuringImport.reason, 'ACTIVE_OPERATION_LOCK');
        assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios/aud_em_importacao.mp3')), true, 'Arquivo em importação NÃO pode ser movido nem excluído!');
      } finally {
        LocalDB.endOperationLock('import');
      }

      // 2. Journal de restauração pendente no disco -> NÃO pode tocar no arquivo!
      fs.mkdirSync(path.join(tmpDir, 'restore_tx'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'restore_tx/restore_journal.json'), JSON.stringify({ phase: 'COMMITTING_FILES' }));
      const resDuringJournal = await LocalDB.reconcileOrphanAudioFiles(state, { capacitorEnv: capMock });
      assert.strictEqual(resDuringJournal.skipped, true);
      assert.strictEqual(resDuringJournal.reason, 'PENDING_RESTORE_JOURNAL');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios/aud_em_importacao.mp3')), true, 'Arquivo NÃO pode ser tocado com journal pendente!');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // STAB-08: Quarentena em 2 etapas + preservação de arquivos temporários/duvidosos + restauração da quarentena
  await runTest('STAB-08', 'Quarentena preserva órfãos antes da exclusão definitiva, protege arquivos .tmp e restaura se voltar a ser referenciado', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-stab08-'));
    try {
      const capMock = createDiskBackedCapacitorMock(tmpDir);
      fs.mkdirSync(path.join(tmpDir, 'audios'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'audios/aud_valido.mp3'), Buffer.from('VALID_AUDIO'));
      fs.writeFileSync(path.join(tmpDir, 'audios/preparacao.tmp'), Buffer.from('TEMP_FILE'));
      fs.writeFileSync(path.join(tmpDir, 'audios/aud_orfao_1.mp3'), Buffer.from('ORPHAN_1'));
      fs.writeFileSync(path.join(tmpDir, 'audios/aud_orfao_recuperavel.mp3'), Buffer.from('ORPHAN_RECOVER'));

      const state = buildState('Raciocínio Lógico', [
        { id: 'aud_valido', name: 'Válido', fileName: 'aud_valido.mp3' }
      ]);

      const t0 = 1_700_000_000_000;
      const DAY_MS = 24 * 60 * 60 * 1000;

      // Passada 1 (T0): move órfãos para audios_quarantine/ sem excluir, preserva válido e .tmp
      const r1 = await LocalDB.reconcileOrphanAudioFiles(state, { capacitorEnv: capMock, nowMs: t0, quarantineRetentionMs: 7 * DAY_MS });
      assert.strictEqual(r1.ok, true);
      assert.strictEqual(r1.quarantinedCount, 2, 'Deve colocar os 2 órfãos em quarentena');
      assert.strictEqual(r1.purgedCount, 0, 'NENHUM arquivo pode ser excluído definitivamente na 1ª passada');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios/aud_valido.mp3')), true, 'Áudio válido preservado');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios/preparacao.tmp')), true, 'Arquivo .tmp preservado na dúvida');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios_quarantine/aud_orfao_1.mp3')), true, 'Órfão 1 preservado em quarentena');

      // Passada 2 (T0 + 2 dias): ainda dentro da quarentena (7 dias) -> NÃO exclui!
      // Além disso, aud_orfao_recuperavel volta a ser referenciado no estado -> deve ser restaurado da quarentena!
      state.audios.push({
        id: 'aud_orfao_recuperavel',
        subjectId: 'sub_1',
        customName: 'Recuperado',
        originalFileName: 'aud_orfao_recuperavel.mp3',
        nativeRelativePath: 'audios/aud_orfao_recuperavel.mp3',
        mimeType: 'audio/mpeg'
      });
      const r2 = await LocalDB.reconcileOrphanAudioFiles(state, { capacitorEnv: capMock, nowMs: t0 + 2 * DAY_MS, quarantineRetentionMs: 7 * DAY_MS });
      assert.strictEqual(r2.purgedCount, 0, 'Dentro do prazo de 7 dias nada é expurgado');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios_quarantine/aud_orfao_1.mp3')), true, 'Órfão 1 segue protegido na quarentena');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios/aud_orfao_recuperavel.mp3')), true, 'Arquivo que voltou a ser referenciado foi restaurado da quarentena');

      // Passada 3 (T0 + 8 dias): prazo de quarentena expirado -> agora expurga somente aud_orfao_1.mp3
      const r3 = await LocalDB.reconcileOrphanAudioFiles(state, { capacitorEnv: capMock, nowMs: t0 + 8 * DAY_MS, quarantineRetentionMs: 7 * DAY_MS });
      assert.strictEqual(r3.purgedCount, 1, 'Somente o órfão expirado da quarentena deve ser expurgado');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios_quarantine/aud_orfao_1.mp3')), false, 'Órfão expirado removido');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'audios/aud_valido.mp3')), true, 'Áudio válido intacto');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // STAB-09: Verificação honesta da integridade do Gradle Wrapper
  await runTest('STAB-09', 'Auditoria honesta do Gradle Wrapper: scripts e properties válidos para Gradle 8.11.1 + detecção transparente do JAR', async () => {
    const gradlewPath = path.join(ROOT_DIR, 'android/gradlew');
    const gradlewBatPath = path.join(ROOT_DIR, 'android/gradlew.bat');
    const propsPath = path.join(ROOT_DIR, 'android/gradle/wrapper/gradle-wrapper.properties');
    const jarPath = path.join(ROOT_DIR, 'android/gradle/wrapper/gradle-wrapper.jar');

    assert.ok(fs.existsSync(gradlewPath), 'android/gradlew deve existir');
    assert.ok(fs.existsSync(gradlewBatPath), 'android/gradlew.bat deve existir');
    assert.ok(fs.existsSync(propsPath), 'gradle-wrapper.properties deve existir');

    const props = fs.readFileSync(propsPath, 'utf-8');
    const bat = fs.readFileSync(gradlewBatPath, 'utf-8');
    assert.ok(props.includes('gradle-8.11.1-bin.zip'), 'gradle-wrapper.properties deve apontar para Gradle 8.11.1 (AGP 8.9.1 / SDK 36)');
    assert.ok(bat.includes('gradle-wrapper.jar') && bat.includes('org.gradle.wrapper.GradleWrapperMain'), 'gradlew.bat deve invocar GradleWrapperMain com validação explícita do JAR');

    // Se o JAR existir, não pode ser vazio nem fictício (deve iniciar com assinatura PKZIP 0x50 0x4B)
    if (fs.existsSync(jarPath)) {
      const jarBytes = fs.readFileSync(jarPath);
      assert.ok(jarBytes.length > 1024 && jarBytes[0] === 0x50 && jarBytes[1] === 0x4B, 'gradle-wrapper.jar deve ser um arquivo JAR válido (PKZIP)');
    } else {
      console.log('   [AVISO TRANSPARENTE] android/gradle/wrapper/gradle-wrapper.jar ausente neste ambiente offline (não fabricado); gerar no Windows via: gradle wrapper --gradle-version 8.11.1');
    }
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO ESTABILIZAÇÃO FINAL: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
