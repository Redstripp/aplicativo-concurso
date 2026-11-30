/**
 * tests/test_regression_suite_etapa5.js
 * ============================================================================
 * ETAPA 5 — SUÍTE DE REGRESSÃO CONSOLIDADA (BLOB, CORRUPÇÃO, AUSÊNCIA, ROLLBACK E UI)
 * ============================================================================
 * Critério de aprovação:
 * Execução completa sem falhas inesperadas cobrindo asserção correta de Blob/Buffer,
 * corrupção de backup, ausência de arquivos, rollback integral e regressão de layout.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const ZipArchive = require('../src/storage/zipArchive.js');
const BackupManager = require('../src/storage/backupManager.js');
const LocalDB = require('../src/storage/localDb.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' ETAPA 5 — REGRESSÃO CONSOLIDADA (BLOB, CORRUPÇÃO, AUSÊNCIA, ROLLBACK E UI)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

function sha256(buf) {
  return crypto.createHash('sha256').update(Buffer.from(buf)).digest('hex');
}

async function readBinaryToBuffer(bin) {
  if (!bin) return Buffer.alloc(0);
  if (Buffer.isBuffer(bin)) return bin;
  if (bin instanceof Uint8Array) return Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength);
  if (typeof bin.arrayBuffer === 'function') return Buffer.from(await bin.arrayBuffer());
  throw new Error('Formato binário inesperado na asserção: ' + typeof bin);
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

function makeState(subjectName, audioIds) {
  const st = StudyEngine.createInitialState();
  st.subjects.push({ id: 'sub_reg', name: subjectName, color: '#1e3a8a', currentCycleNumber: 1 });
  audioIds.forEach((id, idx) => {
    st.audios.push({
      id,
      subjectId: 'sub_reg',
      customName: `Áudio ${id}`,
      originalFileName: `${id}.mp3`,
      nativeRelativePath: `audios/${id}.mp3`,
      mimeType: 'audio/mpeg',
      duration: 90,
      order: idx,
      status: 'in_progress',
      currentTime: 20,
      listenedIntervals: [[0, 20]]
    });
  });
  return st;
}

(async () => {
  // REG5-01: Asserção correta com Blob nativo (Node 18+) e Buffer/Uint8Array
  await runTest('REG5-01', 'BackupManager e LocalDB preservam integridade bit-a-bit usando Blob nativo e Buffer (asserção via arrayBuffer/SHA-256)', async () => {
    const rawBytes = Buffer.from('CONTEUDO_BINARIO_BLOB_REAL_ETAPA5_1234567890');
    const expectedHash = sha256(rawBytes);
    const inputBinary = typeof Blob !== 'undefined' ? new Blob([rawBytes], { type: 'audio/mpeg' }) : rawBytes;

    const st = makeState('Português Blob', ['aud_blob_1']);
    const pkg = await BackupManager.createFullBackupPackage(st, async () => inputBinary);
    const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

    assert.strictEqual(validated.ok, true);
    assert.strictEqual(validated.validatedBinaries.length, 1);

    const restoredBuf = await readBinaryToBuffer(validated.validatedBinaries[0].binary);
    assert.strictEqual(sha256(restoredBuf), expectedHash, 'SHA-256 do binário extraído do Blob deve ser idêntico ao original');
  });

  // REG5-02: Cenários de corrupção (bit corrompido no ZIP, CRC divergente no manifesto, JSON truncado)
  await runTest('REG5-02', 'Cenários de corrupção (bit alterado no ZIP, CRC adulterado e JSON truncado) são rejeitados sem tocar dados atuais', async () => {
    const st = makeState('Direito Penal', ['aud_c1']);
    const payload = Buffer.from('BYTES_INTEGROS_PARA_CORRUPCAO_001');
    const pkg = await BackupManager.createFullBackupPackage(st, async () => payload);

    // 1. 1 byte alterado no ZIP
    const flipped = new Uint8Array(pkg.zipBytes);
    flipped[flipped.length - 40] ^= 0xFF;
    await assert.rejects(() => BackupManager.validateBackupFile(flipped, 'corrupt.zip'), /CRC-32|corrompido|inválido/i);

    // 2. CRC-32 divergente no manifesto
    const badCrcZip = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          backupFormat: 'AudioConcursosBackup_v2',
          state: st,
          audioFilesManifest: [{
            audioId: 'aud_c1', zipPath: 'audios/aud_c1.mp3', relativePath: 'audios/aud_c1.mp3',
            sizeBytes: payload.length, crc32: 123456789
          }]
        }))
      },
      { name: 'audios/aud_c1.mp3', data: payload }
    ]);
    await assert.rejects(() => BackupManager.validateBackupFile(badCrcZip, 'badcrc.zip'), /CRC-32/i);

    // 3. JSON truncado
    await assert.rejects(() => BackupManager.validateBackupFile('{"state":{"subjects":[', 'trunc.json'), /JSON|Unexpected/i);
  });

  // REG5-03: Cenários de ausência de arquivos (na exportação e dentro do pacote ZIP)
  await runTest('REG5-03', 'Ausência de arquivo na exportação e arquivo listado no manifesto porém ausente no ZIP são bloqueados', async () => {
    const st = makeState('Informática', ['aud_m1', 'aud_m2']);

    // Ausente na exportação
    await assert.rejects(
      () => BackupManager.createFullBackupPackage(st, async (id) => (id === 'aud_m1' ? Buffer.from('OK') : null)),
      (err) => err && err.code === 'BACKUP_MISSING_BINARIES' && err.missingFiles.length === 1
    );

    // Arquivo listado no manifesto mas ausente no ZIP
    const b1 = Buffer.from('OK_1');
    const missingInZip = ZipArchive.createZipBytes([
      {
        name: 'backup_manifest.json',
        data: Buffer.from(JSON.stringify({
          backupFormat: 'AudioConcursosBackup_v2',
          state: st,
          audioFilesManifest: [
            { audioId: 'aud_m1', zipPath: 'audios/aud_m1.mp3', relativePath: 'audios/aud_m1.mp3', sizeBytes: b1.length, crc32: ZipArchive.crc32(b1) },
            { audioId: 'aud_m2', zipPath: 'audios/aud_m2.mp3', relativePath: 'audios/aud_m2.mp3', sizeBytes: 4, crc32: ZipArchive.crc32(b1) }
          ]
        }))
      },
      { name: 'audios/aud_m1.mp3', data: b1 }
    ]);
    await assert.rejects(() => BackupManager.validateBackupFile(missingInZip, 'missing.zip'), /ausente\(s\)/i);
  });

  // REG5-04: Rollback integral ponta-a-ponta preservando binários e estado originais
  await runTest('REG5-04', 'Rollback integral em falha durante restauração preserva 100% dos binários e estado originais', async () => {
    const origBytes1 = Buffer.from('ORIG_BIN_1_INTACTO');
    const origBytes2 = Buffer.from('ORIG_BIN_2_INTACTO');
    const store = new Map([['aud_1', origBytes1], ['aud_2', origBytes2]]);
    const origState = makeState('Estado Original', ['aud_1', 'aud_2']);
    let currentState = JSON.parse(JSON.stringify(origState));

    const newState = makeState('Estado Backup Novo', ['aud_1', 'aud_3']);
    const newBins = new Map([['aud_1', Buffer.from('NEW_1')], ['aud_3', Buffer.from('NEW_3')]]);
    const pkg = await BackupManager.createFullBackupPackage(newState, async (id) => newBins.get(id));

    let writes = 0;
    const res = await BackupManager.restoreFromBackupPayload({
      payload: pkg.zipBytes,
      fileName: pkg.filename,
      confirmedByUser: true,
      hasExistingData: true,
      currentState: origState,
      getAudioBlobFn: async (id) => store.get(id) || null,
      saveAudioBlobFn: async (id, bin, meta) => {
        writes++;
        if (writes === 2) throw new Error('Falha simulada na gravação do 2º binário');
        store.set(id, await readBinaryToBuffer(bin));
        return { ok: true, relativePath: meta.relativePath };
      },
      deleteAudioBlobFn: async (id) => { store.delete(id); return { ok: true }; },
      saveStateFn: async (st) => { currentState = JSON.parse(JSON.stringify(st)); return { ok: true }; }
    });

    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.rolledBack, true);
    assert.deepStrictEqual(Array.from(store.keys()).sort(), ['aud_1', 'aud_2']);
    assert.strictEqual(sha256(store.get('aud_1')), sha256(origBytes1));
    assert.strictEqual(sha256(store.get('aud_2')), sha256(origBytes2));
    assert.deepStrictEqual(currentState, origState);
  });

  // REG5-05: Regressão visual da grade de matérias (capas sem corte horizontal)
  await runTest('REG5-05', 'Regressão de layout: index.html e app.js mantêm grade 2 colunas minmax(0, 1fr) e classe album-cover-img nas capas', async () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8');
    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/app.js'), 'utf-8');
    assert.ok(html.includes('grid-template-columns: repeat(2, minmax(0, 1fr));'), 'Grade mobile deve usar minmax(0, 1fr) para não cortar cards');
    assert.ok(html.includes('.album-cover-wrap img,'), 'CSS deve restringir largura de imagens dentro de .album-cover-wrap');
    assert.ok(appJs.includes('class="album-cover-img"'), 'getCoverHtml deve aplicar classe album-cover-img na capa');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO ETAPA 5 (REGRESSÃO CONSOLIDADA): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();