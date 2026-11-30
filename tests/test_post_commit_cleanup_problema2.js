/**
 * tests/test_post_commit_cleanup_problema2.js
 * ============================================================================
 * PROBLEMA 2 — RESULTADOS EXPLÍCITOS PÓS-COMMIT (COMMITTED, CLEANUP PENDING,
 *              ROLLED BACK E UNCERTAIN)
 * ============================================================================
 * Garante que uma falha na limpeza APÓS o commit jamais seja reportada como
 * falha de restauração (ok: false) nem deixe a interface dessincronizada do disco.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const StudyEngine = require('../src/core/studyEngine.js');
const BackupManager = require('../src/storage/backupManager.js');

console.log('================================================================================');
console.log(' PROBLEMA 2 — TRATAMENTO PÓS-COMMIT (COMMITTED / CLEANUP_PENDING / UNCERTAIN)');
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

function makeState(id, name, audioId) {
  const st = StudyEngine.createInitialState();
  st.subjects.push({ id, name, color: '#1e3a8a', currentCycleNumber: 1 });
  st.audios.push({
    id: audioId, subjectId: id, customName: `Áudio ${audioId}`,
    originalFileName: `${audioId}.mp3`, nativeRelativePath: `audios/${audioId}.mp3`,
    mimeType: 'audio/mpeg', duration: 60, order: 0, status: 'in_progress', currentTime: 10, listenedIntervals: [[0, 10]]
  });
  return st;
}

function makeDiskAdapter(rootDir, hooks = {}) {
  function resolveSafe(rel) {
    return path.resolve(rootDir, String(rel).replace(/\\/g, '/').replace(/^\/+/, ''));
  }
  return {
    async writeBinary(rel, bin) {
      const full = resolveSafe(rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.isBuffer(bin) ? bin : Buffer.from(bin));
      return { ok: true };
    },
    async readBinary(rel) {
      if (hooks.failRead) return hooks.failRead(rel);
      const full = resolveSafe(rel);
      return fs.existsSync(full) ? fs.readFileSync(full) : null;
    },
    async writeText(rel, txt) {
      const full = resolveSafe(rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(txt), 'utf-8');
      return { ok: true };
    },
    async readText(rel) {
      if (hooks.failReadText) return hooks.failReadText(rel);
      const full = resolveSafe(rel);
      return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : null;
    },
    async deleteFile(rel) {
      if (hooks.failDelete && hooks.failDelete(rel)) {
        throw new Error('EBUSY: falha simulada na limpeza de ' + rel);
      }
      const full = resolveSafe(rel);
      if (fs.existsSync(full)) fs.unlinkSync(full);
      return { ok: true };
    },
    async renameFileAtomic(from, to) {
      const f = resolveSafe(from);
      const t = resolveSafe(to);
      fs.mkdirSync(path.dirname(t), { recursive: true });
      fs.renameSync(f, t);
      return { ok: true };
    },
    async removeDir(dir) {
      if (hooks.failRemoveDir && hooks.failRemoveDir(dir)) {
        throw new Error('EBUSY: falha simulada ao remover pasta ' + dir);
      }
      const full = resolveSafe(dir);
      if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
      return { ok: true };
    }
  };
}

(async () => {
  // P2-01: Exceção na limpeza pós-commit retorna ok:true + outcome:'committed_cleanup_pending' + restoredState novo
  await runTest('P2-01', 'Exceção ao remover pasta/arquivo após COMMITTED retorna ok: true com outcome committed_cleanup_pending e novo estado aplicado', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-p2-01-'));
    try {
      const txFs = makeDiskAdapter(tmpDir, {
        failRemoveDir: (dir) => dir.startsWith('restore_backup/')
      });
      await txFs.writeBinary('audios/aud_old.mp3', Buffer.from('OLD_BYTES'));
      const origState = makeState('s_old', 'Matéria Antiga', 'aud_old');
      const newState = makeState('s_new', 'Matéria Nova Restaurada', 'aud_new');
      const pkg = await BackupManager.createFullBackupPackage(newState, async () => Buffer.from('NEW_BYTES'));
      const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      let persisted = origState;
      const res = await BackupManager.executeValidatedRestore({
        validatedBackup: validated,
        currentState: origState,
        confirmedByUser: true,
        txFs,
        saveStateFn: async (st) => { persisted = JSON.parse(JSON.stringify(st)); return { ok: true }; }
      });

      assert.strictEqual(res.ok, true, 'Commit já realizado não pode retornar ok: false');
      assert.strictEqual(res.outcome, 'committed_cleanup_pending');
      assert.strictEqual(res.cleanupPending, true);
      assert.strictEqual(res.restoredState.subjects[0].name, 'Matéria Nova Restaurada');
      assert.strictEqual(persisted.subjects[0].name, 'Matéria Nova Restaurada');
      assert.ok(res.cleanupWarning && res.cleanupWarning.includes('EBUSY'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // P2-02: Falha antes do commit com rollback confirmado retorna outcome:'rolled_back'
  await runTest('P2-02', 'Falha antes do commit com rollback confirmado retorna ok: false e outcome rolled_back', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-p2-02-'));
    try {
      const txFs = makeDiskAdapter(tmpDir);
      await txFs.writeBinary('audios/aud_old.mp3', Buffer.from('OLD_BYTES'));
      const origState = makeState('s_old', 'Matéria Antiga', 'aud_old');
      const newState = makeState('s_new', 'Matéria Nova', 'aud_new');
      const pkg = await BackupManager.createFullBackupPackage(newState, async () => Buffer.from('NEW_BYTES'));
      const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      let saveCalls = 0;
      const res = await BackupManager.executeValidatedRestore({
        validatedBackup: validated,
        currentState: origState,
        confirmedByUser: true,
        txFs,
        saveStateFn: async () => {
          saveCalls++;
          if (saveCalls === 1) return { ok: false, error: 'Erro simulado no commit' };
          return { ok: true };
        }
      });

      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.outcome, 'rolled_back');
      assert.strictEqual(res.rolledBack, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // P2-03: Falha sem confirmação segura do resultado retorna outcome:'uncertain'
  await runTest('P2-03', 'Falha na restauração somada a falha de leitura do journal na recuperação retorna ok: false e outcome uncertain', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-p2-03-'));
    try {
      let breakJournalRead = false;
      const txFs = makeDiskAdapter(tmpDir, {
        failReadText: (rel) => {
          if (breakJournalRead && rel === BackupManager.RESTORE_JOURNAL_PATH) {
            const err = new Error('EIO: journal ilegível na recuperação');
            err.code = 'EIO';
            throw err;
          }
          const full = path.resolve(tmpDir, rel);
          return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : null;
        }
      });
      await txFs.writeBinary('audios/aud_old.mp3', Buffer.from('OLD_BYTES'));
      const origState = makeState('s_old', 'Matéria Antiga', 'aud_old');
      const newState = makeState('s_new', 'Matéria Nova', 'aud_new');
      const pkg = await BackupManager.createFullBackupPackage(newState, async () => Buffer.from('NEW_BYTES'));
      const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      const res = await BackupManager.executeValidatedRestore({
        validatedBackup: validated,
        currentState: origState,
        confirmedByUser: true,
        txFs,
        saveStateFn: async () => {
          breakJournalRead = true;
          return { ok: false, error: 'Falha ao salvar estado' };
        }
      });

      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.outcome, 'uncertain');
      assert.strictEqual(res.rolledBack, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // P2-04: Interface (app.js) reconhece committed_cleanup_pending e uncertain
  await runTest('P2-04', 'src/ui/app.js diferencia committed_cleanup_pending (aplica novo estado + aviso) e uncertain (bloqueio seguro)', async () => {
    const appSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src/ui/app.js'), 'utf-8');
    assert.ok(appSrc.includes("restoreRes.outcome === 'committed_cleanup_pending'"), 'app.js deve tratar committed_cleanup_pending');
    assert.ok(appSrc.includes("restoreRes.outcome === 'uncertain'"), 'app.js deve tratar outcome uncertain');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO PROBLEMA 2 (PÓS-COMMIT SEGURO): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();