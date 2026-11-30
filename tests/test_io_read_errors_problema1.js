/**
 * tests/test_io_read_errors_problema1.js
 * ============================================================================
 * PROBLEMA 1 — DIFERENCIAÇÃO EXPLÍCITA ENTRE NOT_FOUND, READ_FAILED E READ_SUCCESS
 * ============================================================================
 * Garante que erros de I/O, permissão ou falhas inesperadas no sistema de arquivos
 * NUNCA sejam confundidos com arquivo inexistente (null), protegendo a recuperação
 * do journal, o backup de arquivos anteriores e a reconciliação de órfãos.
 */

const assert = require('assert');
const LocalDB = require('../src/storage/localDb.js');
const BackupManager = require('../src/storage/backupManager.js');
const StudyEngine = require('../src/core/studyEngine.js');

console.log('================================================================================');
console.log(' PROBLEMA 1 — NOT_FOUND vs READ_FAILED vs READ_SUCCESS (I/O & JOURNAL SEGURO)');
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

function makeFakeCapWithFs(readImpl, extraMap = new Map()) {
  return {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: {
      Filesystem: {
        async writeFile({ path: p, data }) { extraMap.set(p, data); },
        async readFile(opts) { return await readImpl(opts, extraMap); },
        async deleteFile({ path: p }) { extraMap.delete(p); },
        async rename({ from, to }) { extraMap.set(to, extraMap.get(from)); extraMap.delete(from); },
        async mkdir() {},
        async rmdir() {},
        async readdir() { return { files: [] }; }
      }
    }
  };
}

(async () => {
  // P1-01: readTextDetailed e readBinaryDetailed diferenciam READ_SUCCESS, NOT_FOUND e READ_FAILED
  await runTest('P1-01', 'createDiskTransactionAdapter diferencia explicitamente READ_SUCCESS, NOT_FOUND e READ_FAILED', async () => {
    const store = new Map();
    const cap = makeFakeCapWithFs(async ({ path: p }, map) => {
      if (p === 'restore_tx/io_error.json' || p === 'audios/perm_denied.mp3') {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      }
      if (!map.has(p)) {
        const err = new Error('File does not exist');
        err.code = 'ENOENT';
        throw err;
      }
      return { data: map.get(p) };
    }, store);

    const tx = LocalDB.createDiskTransactionAdapter({ capacitorEnv: cap });
    await tx.writeText('restore_tx/ok.json', '{"ok":true}');
    await tx.writeBinary('audios/ok.mp3', Buffer.from('AUDIO_OK'));

    // READ_SUCCESS
    const txtOk = await tx.readTextDetailed('restore_tx/ok.json');
    assert.strictEqual(txtOk.status, 'READ_SUCCESS');
    assert.strictEqual(txtOk.data, '{"ok":true}');

    const binOk = await tx.readBinaryDetailed('audios/ok.mp3');
    assert.strictEqual(binOk.status, 'READ_SUCCESS');
    assert.strictEqual(Buffer.from(binOk.data).toString('utf-8'), 'AUDIO_OK');

    // NOT_FOUND
    const txtMissing = await tx.readTextDetailed('restore_tx/nao_existe.json');
    assert.strictEqual(txtMissing.status, 'NOT_FOUND');
    assert.strictEqual(txtMissing.data, null);
    assert.strictEqual(await tx.readText('restore_tx/nao_existe.json'), null);

    const binMissing = await tx.readBinaryDetailed('audios/nao_existe.mp3');
    assert.strictEqual(binMissing.status, 'NOT_FOUND');
    assert.strictEqual(binMissing.data, null);
    assert.strictEqual(await tx.readBinary('audios/nao_existe.mp3'), null);

    // READ_FAILED (jamais confundido com null/NOT_FOUND!)
    const txtFail = await tx.readTextDetailed('restore_tx/io_error.json');
    assert.strictEqual(txtFail.status, 'READ_FAILED');
    assert.ok(txtFail.error.includes('permission denied'));
    await assert.rejects(() => tx.readText('restore_tx/io_error.json'), (e) => e.code === 'READ_FAILED');

    const binFail = await tx.readBinaryDetailed('audios/perm_denied.mp3');
    assert.strictEqual(binFail.status, 'READ_FAILED');
    await assert.rejects(() => tx.readBinary('audios/perm_denied.mp3'), (e) => e.code === 'READ_FAILED');
  });

  // P1-02: recoverInterruptedRestore interrompe em estado seguro se leitura do journal retornar READ_FAILED
  await runTest('P1-02', 'recoverInterruptedRestore não presume estado limpo quando leitura do journal falha por I/O (retorna journal_read_failed)', async () => {
    const cap = makeFakeCapWithFs(async ({ path: p }) => {
      if (p === BackupManager.RESTORE_JOURNAL_PATH) {
        const err = new Error('EIO: input/output error reading journal');
        err.code = 'EIO';
        throw err;
      }
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    });
    const tx = LocalDB.createDiskTransactionAdapter({ capacitorEnv: cap });

    const rec = await BackupManager.recoverInterruptedRestore({ txFs: tx });
    assert.strictEqual(rec.ok, false, 'Não pode retornar ok: true quando leitura do journal falhou por I/O');
    assert.strictEqual(rec.status, 'journal_read_failed');
    assert.strictEqual(rec.readStatus, 'READ_FAILED');
    assert.strictEqual(rec.safeAbort, true);
  });

  // P1-03: Fase BACKING_UP da restauração aborta se leitura do arquivo anterior falhar por I/O (não presume ausência!)
  await runTest('P1-03', 'executeValidatedRestore aborta na fase BACKING_UP se leitura de áudio anterior falhar por I/O em vez de sobrescrevê-lo sem backup', async () => {
    const store = new Map();
    const cap = makeFakeCapWithFs(async ({ path: p }, map) => {
      if (p === 'audios/aud_orig.mp3') {
        const err = new Error('EIO: falha temporária ao ler áudio original');
        err.code = 'EIO';
        throw err;
      }
      if (!map.has(p)) {
        const err = new Error('File does not exist');
        err.code = 'ENOENT';
        throw err;
      }
      return { data: map.get(p) };
    }, store);

    const tx = LocalDB.createDiskTransactionAdapter({ capacitorEnv: cap });
    const currentState = StudyEngine.createInitialState();
    currentState.subjects.push({ id: 's1', name: 'Original', currentCycleNumber: 1 });
    currentState.audios.push({
      id: 'aud_orig', subjectId: 's1', customName: 'Original',
      originalFileName: 'aud_orig.mp3', nativeRelativePath: 'audios/aud_orig.mp3',
      duration: 60, order: 0, status: 'in_progress', currentTime: 10, listenedIntervals: []
    });

    const newState = StudyEngine.createInitialState();
    newState.subjects.push({ id: 's2', name: 'Novo', currentCycleNumber: 1 });
    newState.audios.push({
      id: 'aud_orig', subjectId: 's2', customName: 'Novo',
      originalFileName: 'aud_orig.mp3', nativeRelativePath: 'audios/aud_orig.mp3',
      duration: 60, order: 0, status: 'not_started', currentTime: 0, listenedIntervals: []
    });

    const pkg = await BackupManager.createFullBackupPackage(newState, async () => Buffer.from('NOVO_CONTEUDO'));
    const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

    let stateOverwritten = false;
    const res = await BackupManager.executeValidatedRestore({
      validatedBackup: validated,
      currentState,
      confirmedByUser: true,
      txFs: tx,
      saveStateFn: async (st) => {
        if (st.subjects[0].id === 's2') stateOverwritten = true;
        return { ok: true };
      }
    });

    assert.strictEqual(res.ok, false, 'Restauração deve abortar quando arquivo anterior falha na leitura por I/O');
    assert.strictEqual(stateOverwritten, false, 'Estado novo não pode ser commitado após erro de I/O no backup do arquivo anterior');
    assert.ok(/READ_FAILED|EIO/i.test(res.error), 'Mensagem de erro deve sinalizar READ_FAILED/EIO');
  });

  // P1-04: reconcileOrphanAudioFiles pula limpeza por segurança quando journal falha por I/O
  await runTest('P1-04', 'reconcileOrphanAudioFiles aborta limpeza com segurança quando leitura do journal retorna READ_FAILED', async () => {
    const cap = makeFakeCapWithFs(async ({ path: p }) => {
      if (p === BackupManager.RESTORE_JOURNAL_PATH) {
        const err = new Error('EACCES: cannot read journal');
        err.code = 'EACCES';
        throw err;
      }
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    });
    const st = StudyEngine.createInitialState();
    const out = await LocalDB.reconcileOrphanAudioFiles(st, { capacitorEnv: cap });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.skipped, true);
    assert.strictEqual(out.reason, 'RESTORE_JOURNAL_READ_FAILED');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO PROBLEMA 1 (LEITURA I/O SEGURA): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();