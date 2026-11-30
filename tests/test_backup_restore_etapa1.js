/**
 * tests/test_backup_restore_etapa1.js
 * ============================================================================
 * ETAPA 1 — BACKUP ESTRITO, CORRESPONDÊNCIA 1-PARA-1 E ROLLBACK REAL EM TODAS AS ETAPAS
 * ============================================================================
 * Critério de aprovação:
 * 1. Bloquear geração de backups incompletos ou inconsistentes.
 * 2. Conferir correspondência rigorosa entre arquivos e registros (ZIP e JSON).
 * 3. Simular falha em CADA etapa da restauração (disk_journaled e web_fallback)
 *    e comprovar via SHA-256 + deepStrictEqual + árvore de arquivos que estado e
 *    binários permanecem 100% idênticos aos anteriores.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const StudyEngine = require('../src/core/studyEngine.js');
const ZipArchive = require('../src/storage/zipArchive.js');
const BackupManager = require('../src/storage/backupManager.js');
const LocalDB = require('../src/storage/localDb.js');

console.log('================================================================================');
console.log(' ETAPA 1 — BACKUP ESTRITO, CORRESPONDÊNCIA 1-PARA-1 E ROLLBACK REAL EM CADA ETAPA');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

function sha256(buf) {
  return crypto.createHash('sha256').update(Buffer.from(buf)).digest('hex');
}

function listFilesRecursive(rootDir, baseDir = rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, baseDir));
    } else {
      out.push(path.relative(baseDir, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

function snapshotDiskState(rootDir) {
  const files = listFilesRecursive(rootDir);
  const hashes = {};
  for (const rel of files) {
    hashes[rel] = sha256(fs.readFileSync(path.join(rootDir, rel)));
  }
  return { files, hashes };
}

function createRealDiskAdapter(rootDir) {
  function resolveSafe(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const full = path.resolve(rootDir, clean);
    if (!full.startsWith(path.resolve(rootDir))) {
      throw new Error('Path traversal bloqueado no adaptador de disco: ' + relPath);
    }
    return full;
  }

  return {
    backend: 'real_os_disk',
    supportsPerFileAtomicRename: true,
    invalidateCacheCalled: 0,
    invalidateCache() {
      this.invalidateCacheCalled++;
    },
    async writeBinary(relPath, binary) {
      const full = resolveSafe(relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const buf = Buffer.isBuffer(binary)
        ? binary
        : (binary instanceof Uint8Array
          ? Buffer.from(binary.buffer, binary.byteOffset, binary.byteLength)
          : Buffer.from(await binary.arrayBuffer()));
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
      const fromFull = resolveSafe(fromPath);
      const toFull = resolveSafe(toPath);
      fs.mkdirSync(path.dirname(toFull), { recursive: true });
      fs.renameSync(fromFull, toFull);
      return { ok: true, atomicPerFile: true };
    },
    async removeDir(dirPath) {
      const full = resolveSafe(dirPath);
      if (fs.existsSync(full)) {
        fs.rmSync(full, { recursive: true, force: true });
      }
      return { ok: true };
    }
  };
}

function buildState(subjectId, subjectName, audiosSpec) {
  const st = StudyEngine.createInitialState();
  st.subjects.push({
    id: subjectId,
    name: subjectName,
    color: '#1e3a8a',
    currentCycleNumber: 1,
    completedCyclesCount: 0,
    cycleHistory: []
  });
  audiosSpec.forEach((a, idx) => {
    st.audios.push({
      id: a.id,
      subjectId: a.subjectId !== undefined ? a.subjectId : subjectId,
      customName: a.name,
      originalFileName: a.fileName,
      nativeRelativePath: a.relPath || ('audios/' + a.fileName),
      mimeType: 'audio/mpeg',
      duration: a.duration || 120,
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
  // B1-01: Bloqueio de geração de backups incompletos ou inconsistentes
  await runTest('B1-01', 'Bloqueia exportação incompleta (ausente, vazio, erro de leitura, caminho duplicado e subjectId órfão)', async () => {
    const st = buildState('sub_dir', 'Direito', [
      { id: 'a1', name: 'Aula 1', fileName: 'a1.mp3' },
      { id: 'a2', name: 'Aula 2', fileName: 'a2.mp3' }
    ]);

    // 1. Ausente
    await assert.rejects(
      () => BackupManager.createFullBackupPackage(st, async (id) => (id === 'a1' ? Buffer.from('AAA') : null)),
      (err) => err.code === 'BACKUP_MISSING_BINARIES' && err.missingFiles.length === 1
    );

    // 2. Vazio (0 bytes)
    await assert.rejects(
      () => BackupManager.createFullBackupPackage(st, async (id) => (id === 'a1' ? Buffer.from('AAA') : Buffer.alloc(0))),
      (err) => err.code === 'BACKUP_MISSING_BINARIES' && /vazio/i.test(err.message)
    );

    // 3. Erro de leitura no disco
    await assert.rejects(
      () => BackupManager.createFullBackupPackage(st, async (id) => {
        if (id === 'a2') throw new Error('EIO: erro de leitura simulado');
        return Buffer.from('AAA');
      }),
      (err) => err.code === 'BACKUP_MISSING_BINARIES' && /EIO/.test(err.message)
    );

    // 4. Caminho duplicado entre dois áudios
    const stDupPath = buildState('sub_dir', 'Direito', [
      { id: 'a1', name: 'Aula 1', fileName: 'mesmo.mp3', relPath: 'audios/mesmo.mp3' },
      { id: 'a2', name: 'Aula 2', fileName: 'mesmo.mp3', relPath: 'audios/mesmo.mp3' }
    ]);
    await assert.rejects(
      () => BackupManager.createFullBackupPackage(stDupPath, async () => Buffer.from('AAA')),
      (err) => err.code === 'BACKUP_DUPLICATE_PATH'
    );

    // 5. Áudio referenciando subjectId inexistente
    const stOrphanSub = buildState('sub_dir', 'Direito', [
      { id: 'a1', name: 'Aula 1', fileName: 'a1.mp3', subjectId: 'sub_inexistente' }
    ]);
    await assert.rejects(
      () => BackupManager.createFullBackupPackage(stOrphanSub, async () => Buffer.from('AAA')),
      /matéria inexistente/i
    );
  });

  // B1-02: Correspondência estrita 1-para-1 entre arquivos e registros (ZIP e JSON)
  await runTest('B1-02', 'Validação rejeita arquivos extras no ZIP, tamanho divergente, caminho duplicado, subjectId órfão e órfãos no JSON', async () => {
    const st = buildState('sub_1', 'Português', [
      { id: 'a1', name: 'Aula 1', fileName: 'a1.mp3' }
    ]);
    const data1 = Buffer.from('CONTEUDO_VALIDO_A1');

    // 1. Arquivo extra no ZIP sem registro no manifesto
    const zipExtra = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          state: st,
          audioFilesManifest: [{
            audioId: 'a1', zipPath: 'audios/a1.mp3', relativePath: 'audios/a1.mp3',
            sizeBytes: data1.length, crc32: ZipArchive.crc32(data1), mimeType: 'audio/mpeg'
          }]
        }))
      },
      { name: 'audios/a1.mp3', data: data1 },
      { name: 'audios/intruso.mp3', data: Buffer.from('INTRUSO') }
    ]);
    await assert.rejects(
      () => BackupManager.validateBackupFile(zipExtra, 'extra.zip'),
      /extra\(s\) no pacote ZIP/i
    );

    // 2. Tamanho divergente declarado no manifesto
    const zipWrongSize = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          state: st,
          audioFilesManifest: [{
            audioId: 'a1', zipPath: 'audios/a1.mp3', relativePath: 'audios/a1.mp3',
            sizeBytes: data1.length + 10, crc32: ZipArchive.crc32(data1), mimeType: 'audio/mpeg'
          }]
        }))
      },
      { name: 'audios/a1.mp3', data: data1 }
    ]);
    await assert.rejects(
      () => BackupManager.validateBackupFile(zipWrongSize, 'wrong_size.zip'),
      /Tamanho divergente/i
    );

    // 3. Dois registros no manifesto apontando para o mesmo caminho
    const st2 = buildState('sub_1', 'Português', [
      { id: 'a1', name: 'Aula 1', fileName: 'a1.mp3' },
      { id: 'a2', name: 'Aula 2', fileName: 'a2.mp3' }
    ]);
    const zipDupPath = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          state: st2,
          audioFilesManifest: [
            { audioId: 'a1', zipPath: 'audios/a1.mp3', relativePath: 'audios/a1.mp3', sizeBytes: data1.length, crc32: ZipArchive.crc32(data1) },
            { audioId: 'a2', zipPath: 'audios/a1.mp3', relativePath: 'audios/a1.mp3', sizeBytes: data1.length, crc32: ZipArchive.crc32(data1) }
          ]
        }))
      },
      { name: 'audios/a1.mp3', data: data1 }
    ]);
    await assert.rejects(
      () => BackupManager.validateBackupFile(zipDupPath, 'dup_path.zip'),
      /Caminho duplicado no manifesto/i
    );

    // 4. Backup JSON com binário órfão em embeddedBinaries
    const jsonOrphan = JSON.stringify({
      state: st,
      embeddedBinaries: {
        a1: { base64: data1.toString('base64'), relativePath: 'audios/a1.mp3', mimeType: 'audio/mpeg' },
        a_fantasma: { base64: data1.toString('base64'), relativePath: 'audios/fantasma.mp3', mimeType: 'audio/mpeg' }
      }
    });
    await assert.rejects(
      () => BackupManager.validateBackupFile(jsonOrphan, 'orphan.json'),
      /Binário órfão no backup JSON/i
    );
  });

  // B1-03: Simular falha em CADA etapa da restauração (disk_journaled) e provar rollback 100% idêntico
  await runTest('B1-03', 'Falha simulada em CADA etapa do disk_journaled (staging, backup, commit de arquivos, commit de estado) mantém estado e arquivos 100% idênticos', async () => {
    const failureStages = [
      { name: 'before_staging', match: (stage) => stage === 'before_staging' },
      { name: 'after_staging_file_0', match: (stage, ctx) => stage === 'after_staging_file' && ctx.index === 0 },
      { name: 'after_staging_file_1', match: (stage, ctx) => stage === 'after_staging_file' && ctx.index === 1 },
      { name: 'before_backup_file_0', match: (stage, ctx) => stage === 'before_backup_file' && ctx.index === 0 },
      { name: 'after_backup_file_0', match: (stage, ctx) => stage === 'after_backup_file' && ctx.index === 0 },
      { name: 'before_commit_file_0', match: (stage, ctx) => stage === 'before_commit_file' && ctx.index === 0 },
      { name: 'after_commit_file_0', match: (stage, ctx) => stage === 'after_commit_file' && ctx.index === 0 },
      { name: 'before_commit_file_1', match: (stage, ctx) => stage === 'before_commit_file' && ctx.index === 1 },
      { name: 'after_commit_file_1', match: (stage, ctx) => stage === 'after_commit_file' && ctx.index === 1 },
      { name: 'before_commit_state', match: (stage) => stage === 'before_commit_state' },
      { name: 'save_state_error', failSaveState: true }
    ];

    for (const scenario of failureStages) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-etapa1-disk-'));
      try {
        const txFs = createRealDiskAdapter(tmpDir);
        const origA1 = Buffer.from('ORIG_A1_CONTEUDO_EXATO_' + scenario.name);
        const origA2 = Buffer.from('ORIG_A2_CONTEUDO_EXATO_' + scenario.name);
        await txFs.writeBinary('audios/aud_01.mp3', origA1);
        await txFs.writeBinary('audios/aud_02.mp3', origA2);

        const initialState = buildState('sub_orig', 'Constitucional Original', [
          { id: 'aud_01', name: 'Aula 1 Orig', fileName: 'aud_01.mp3', currentTime: 42, listenedIntervals: [[0, 42]] },
          { id: 'aud_02', name: 'Aula 2 Orig', fileName: 'aud_02.mp3', currentTime: 95, listenedIntervals: [[0, 95]] }
        ]);
        let persistedState = JSON.parse(JSON.stringify(initialState));
        const beforeDisk = snapshotDiskState(tmpDir);

        // Backup que sobrescreve aud_01, remove aud_02 e cria aud_03
        const backupState = buildState('sub_new', 'Administrativo Novo', [
          { id: 'aud_01', name: 'Aula 1 Nova', fileName: 'aud_01.mp3', currentTime: 0 },
          { id: 'aud_03', name: 'Aula 3 Nova', fileName: 'aud_03.mp3', currentTime: 0 }
        ]);
        const newBins = new Map([
          ['aud_01', Buffer.from('NEW_A1_SOBRESCRITO_99999')],
          ['aud_03', Buffer.from('NEW_A3_ADICIONADO_88888')]
        ]);
        const pkg = await BackupManager.createFullBackupPackage(backupState, async (id) => newBins.get(id));
        const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

        let saveAttempts = 0;
        const res = await BackupManager.executeValidatedRestore({
          validatedBackup: validated,
          currentState: initialState,
          confirmedByUser: true,
          txFs,
          saveStateFn: async (st) => {
            saveAttempts++;
            if (scenario.failSaveState && saveAttempts === 1) {
              return { ok: false, error: 'Falha simulada em saveStateFn' };
            }
            persistedState = JSON.parse(JSON.stringify(st));
            return { ok: true };
          },
          onStageHook: async (stage, ctx) => {
            if (scenario.match && scenario.match(stage, ctx)) {
              throw new Error('Falha simulada na etapa: ' + scenario.name);
            }
          }
        });

        assert.strictEqual(res.ok, false, `[${scenario.name}] restauração deve falhar`);
        assert.strictEqual(res.rolledBack, true, `[${scenario.name}] rollback deve ser confirmado`);

        const afterDisk = snapshotDiskState(tmpDir);
        assert.deepStrictEqual(afterDisk.files, beforeDisk.files, `[${scenario.name}] lista de arquivos em disco deve permanecer idêntica`);
        assert.deepStrictEqual(afterDisk.hashes, beforeDisk.hashes, `[${scenario.name}] SHA-256 de todos os arquivos deve permanecer idêntico`);
        assert.deepStrictEqual(persistedState, initialState, `[${scenario.name}] estado JSON persistido deve permanecer idêntico`);
        assert.ok(txFs.invalidateCacheCalled >= 1, `[${scenario.name}] cache RAM deve ser invalidado após rollback`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  // B1-04: Queda abrupta após COMMITTED limpa arquivos obsoletos pendentes na retomada
  await runTest('B1-04', 'Queda após fase COMMITTED antes da limpeza conclui remoção de arquivos obsoletos na retomada sem perder novos binários', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-etapa1-committed-'));
    try {
      const txFs = createRealDiskAdapter(tmpDir);
      await txFs.writeBinary('audios/aud_old.mp3', Buffer.from('ARQUIVO_ANTIGO_OBSOLETO'));
      const initialState = buildState('sub_old', 'Antiga', [
        { id: 'aud_old', name: 'Antigo', fileName: 'aud_old.mp3' }
      ]);
      let persistedState = JSON.parse(JSON.stringify(initialState));

      const newBytes = Buffer.from('ARQUIVO_NOVO_COMMITADO');
      const backupState = buildState('sub_new', 'Nova', [
        { id: 'aud_new', name: 'Novo', fileName: 'aud_new.mp3' }
      ]);
      const pkg = await BackupManager.createFullBackupPackage(backupState, async () => newBytes);
      const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      let crashed = false;
      try {
        await BackupManager.executeValidatedRestore({
          validatedBackup: validated,
          currentState: initialState,
          confirmedByUser: true,
          txFs,
          saveStateFn: async (st) => { persistedState = JSON.parse(JSON.stringify(st)); return { ok: true }; },
          onStageHook: async (stage) => {
            if (stage === 'before_cleanup_old_files') {
              const e = new Error('SIGKILL após COMMITTED');
              e.code = 'SIMULATED_ABRUPT_PROCESS_EXIT';
              throw e;
            }
          }
        });
      } catch (e) {
        crashed = e && e.code === 'SIMULATED_ABRUPT_PROCESS_EXIT';
      }
      assert.strictEqual(crashed, true);

      // Reabertura do app
      const rec = await BackupManager.recoverInterruptedRestore({ txFs });
      assert.strictEqual(rec.ok, true);
      assert.strictEqual(rec.status, 'cleaned_committed');

      const finalDisk = snapshotDiskState(tmpDir);
      assert.deepStrictEqual(finalDisk.files, ['audios/aud_new.mp3'], 'Apenas o arquivo novo deve permanecer após limpeza pós-COMMITTED');
      assert.strictEqual(finalDisk.hashes['audios/aud_new.mp3'], sha256(newBytes));
      assert.strictEqual(persistedState.subjects[0].name, 'Nova');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // B1-05: Simular falha em CADA etapa do modo web_fallback (snapshot, gravação parcial, saveState, limpeza de obsoletos)
  await runTest('B1-05', 'Falha simulada em CADA etapa do web_fallback (snapshot, gravação parcial, saveState, limpeza) restaura binários e estado idênticos', async () => {
    const scenarios = [
      'fail_snapshot',
      'fail_write_file_0_after_corrupt',
      'fail_write_file_1_after_write_0',
      'fail_save_state',
      'fail_delete_old_file'
    ];

    for (const sc of scenarios) {
      const store = new Map([
        ['aud_01', Buffer.from('WEB_ORIG_01_' + sc)],
        ['aud_02', Buffer.from('WEB_ORIG_02_' + sc)]
      ]);
      const origHashes = new Map([
        ['aud_01', sha256(store.get('aud_01'))],
        ['aud_02', sha256(store.get('aud_02'))]
      ]);

      const initialState = buildState('sub_web_orig', 'Web Original', [
        { id: 'aud_01', name: 'Orig 1', fileName: 'aud_01.mp3', currentTime: 15 },
        { id: 'aud_02', name: 'Orig 2', fileName: 'aud_02.mp3', currentTime: 60 }
      ]);
      let persistedState = JSON.parse(JSON.stringify(initialState));

      const backupState = buildState('sub_web_new', 'Web Novo', [
        { id: 'aud_01', name: 'Novo 1', fileName: 'aud_01.mp3', currentTime: 0 },
        { id: 'aud_03', name: 'Novo 3', fileName: 'aud_03.mp3', currentTime: 0 }
      ]);
      const newBins = new Map([
        ['aud_01', Buffer.from('WEB_NEW_01')],
        ['aud_03', Buffer.from('WEB_NEW_03')]
      ]);
      const pkg = await BackupManager.createFullBackupPackage(backupState, async (id) => newBins.get(id));
      const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

      let writeCalls = 0;
      let saveStateCalls = 0;
      let cacheInvalidated = false;

      const res = await BackupManager.executeValidatedRestore({
        validatedBackup: validated,
        currentState: initialState,
        confirmedByUser: true,
        onCacheInvalidateFn: () => { cacheInvalidated = true; },
        getAudioBlobFn: async (id) => {
          if (sc === 'fail_snapshot' && id === 'aud_02') {
            throw new Error('Falha ao ler snapshot de aud_02');
          }
          return store.get(id) || null;
        },
        saveAudioBlobFn: async (id, bin, meta) => {
          writeCalls++;
          if (sc === 'fail_write_file_0_after_corrupt' && writeCalls === 1) {
            // Simula corrupção/sobrescrita parcial antes de lançar erro!
            store.set(id, Buffer.from('CORROMPIDO_PARCIAL'));
            throw new Error('Falha no meio da gravação do 1º arquivo');
          }
          if (sc === 'fail_write_file_1_after_write_0' && writeCalls === 2) {
            store.set(id, Buffer.from('PARCIAL_NOVO_03'));
            throw new Error('Falha no meio da gravação do 2º arquivo');
          }
          store.set(id, Buffer.from(bin));
          return { ok: true, relativePath: meta.relativePath };
        },
        deleteAudioBlobFn: async (id) => {
          if (sc === 'fail_delete_old_file' && id === 'aud_02') {
            store.delete(id); // Simula exclusão seguida de erro de retorno
            return { ok: false, error: 'Erro simulado ao limpar áudio obsoleto' };
          }
          store.delete(id);
          return { ok: true };
        },
        saveStateFn: async (st) => {
          saveStateCalls++;
          if (sc === 'fail_save_state' && saveStateCalls === 1) {
            return { ok: false, error: 'Falha simulada ao persistir estado' };
          }
          persistedState = JSON.parse(JSON.stringify(st));
          return { ok: true };
        }
      });

      assert.strictEqual(res.ok, false, `[${sc}] restauração deve falhar`);
      assert.strictEqual(res.rolledBack, true, `[${sc}] rollback deve ter sucesso`);
      assert.deepStrictEqual(Array.from(store.keys()).sort(), ['aud_01', 'aud_02'], `[${sc}] chaves de binários devem permanecer idênticas`);
      assert.strictEqual(sha256(store.get('aud_01')), origHashes.get('aud_01'), `[${sc}] SHA-256 de aud_01 deve ser idêntico ao original`);
      assert.strictEqual(sha256(store.get('aud_02')), origHashes.get('aud_02'), `[${sc}] SHA-256 de aud_02 deve ser idêntico ao original`);
      assert.deepStrictEqual(persistedState, initialState, `[${sc}] estado persistido deve ser idêntico ao original`);
      if (sc !== 'fail_snapshot') {
        assert.strictEqual(cacheInvalidated, true, `[${sc}] cache deve ser invalidado no rollback`);
      }
    }
  });

  // B1-06: Integridade do LocalDB (binaryToBase64 com subarray offset + invalidação de cache LRU)
  await runTest('B1-06', 'LocalDB.binaryToBase64 respeita byteOffset/byteLength de Uint8Array e txAdapter invalida cache LRU', async () => {
    const bigBuf = new Uint8Array([0, 1, 2, 65, 66, 67, 68, 9, 9, 9]);
    const sliceView = bigBuf.subarray(3, 7); // "ABCD"
    const b64 = await LocalDB.binaryToBase64(sliceView);
    assert.strictEqual(Buffer.from(b64, 'base64').toString('utf-8'), 'ABCD', 'binaryToBase64 deve codificar apenas a fatia (subarray), não o ArrayBuffer inteiro');

    // Simula Capacitor Filesystem em memória para testar invalidação do LRU via createDiskTransactionAdapter
    const fsMap = new Map();
    const fakeCap = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Filesystem: {
          async writeFile({ path: p, data }) { fsMap.set(p, data); },
          async readFile({ path: p }) {
            if (!fsMap.has(p)) throw new Error('ENOENT');
            return { data: fsMap.get(p) };
          },
          async deleteFile({ path: p }) { fsMap.delete(p); },
          async rename({ from, to }) {
            fsMap.set(to, fsMap.get(from));
            fsMap.delete(from);
          },
          async mkdir() {},
          async rmdir() {}
        }
      }
    };

    await LocalDB.saveAudioBlob('aud_cache_test', Buffer.from('VERSAO_ANTIGA'), {
      capacitorEnv: fakeCap,
      relativePath: 'audios/aud_cache_test.mp3'
    });
    assert.strictEqual(LocalDB.getRamCacheStats().itemsCount >= 1, true);

    const txAdapter = LocalDB.createDiskTransactionAdapter({ capacitorEnv: fakeCap });
    await txAdapter.writeBinary('audios/aud_cache_test.mp3', Buffer.from('VERSAO_NOVA_DISCO'));

    const readAfter = await LocalDB.getAudioBlob('aud_cache_test', {
      capacitorEnv: fakeCap,
      relativePath: 'audios/aud_cache_test.mp3'
    });
    assert.strictEqual(Buffer.from(readAfter).toString('utf-8'), 'VERSAO_NOVA_DISCO', 'Leitura pós-txAdapter deve refletir o disco e não cache LRU obsoleto');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO ETAPA 1 (BACKUP & RESTAURAÇÃO): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();