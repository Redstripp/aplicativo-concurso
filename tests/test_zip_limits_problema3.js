/**
 * tests/test_zip_limits_problema3.js
 * ============================================================================
 * PROBLEMA 3 — LIMITES EXPLÍCITOS NO PARSER ZIP, DUPLICATAS, CABEÇALHOS E ZERO-COPY
 * ============================================================================
 */

const assert = require('assert');
const ZipArchive = require('../src/storage/zipArchive.js');
const BackupManager = require('../src/storage/backupManager.js');

console.log('================================================================================');
console.log(' PROBLEMA 3 — PARSER ZIP (LIMITES, DUPLICATAS, CABEÇALHOS E ZERO-COPY)');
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

(async () => {
  // P3-01: Limites configuráveis (maxZipBytes, maxEntries, maxEntryBytes, maxTotalExtractedBytes)
  await runTest('P3-01', 'parseZipBytes impõe limites configuráveis de tamanho total, qtd de arquivos, arquivo individual e bytes extraídos', async () => {
    const zip = ZipArchive.createZipBytes([
      { name: 'audios/a1.mp3', data: Buffer.alloc(100, 0x41) },
      { name: 'audios/a2.mp3', data: Buffer.alloc(100, 0x42) },
      { name: 'audios/a3.mp3', data: Buffer.alloc(100, 0x43) }
    ]);

    // Excede maxZipBytes
    assert.throws(
      () => ZipArchive.parseZipBytes(zip, { limits: { maxZipBytes: 150 } }),
      (err) => err && err.code === 'ZIP_LIMIT_EXCEEDED'
    );

    // Excede maxEntries
    assert.throws(
      () => ZipArchive.parseZipBytes(zip, { limits: { maxEntries: 2 } }),
      (err) => err && err.code === 'ZIP_LIMIT_EXCEEDED'
    );

    // Excede maxEntryBytes
    assert.throws(
      () => ZipArchive.parseZipBytes(zip, { limits: { maxEntryBytes: 50 } }),
      (err) => err && err.code === 'ZIP_LIMIT_EXCEEDED'
    );

    // Excede maxTotalExtractedBytes
    assert.throws(
      () => ZipArchive.parseZipBytes(zip, { limits: { maxTotalExtractedBytes: 250 } }),
      (err) => err && err.code === 'ZIP_LIMIT_EXCEEDED'
    );

    // Dentro dos limites -> sucesso com zero-copy view (subarray no mesmo ArrayBuffer)
    const parsed = ZipArchive.parseZipBytes(zip, { limits: { maxZipBytes: 10000, maxEntries: 10, maxEntryBytes: 500, maxTotalExtractedBytes: 1000 } });
    assert.strictEqual(parsed.entriesCount, 3);
    assert.strictEqual(parsed.totalExtractedBytes, 300);
    assert.strictEqual(parsed.getBytes('audios/a1.mp3').buffer, zip.buffer, 'Deve usar view zero-copy (subarray) sem duplicar RAM');
  });

  // P3-02: Rejeita entradas duplicadas no ZIP
  await runTest('P3-02', 'parseZipBytes rejeita explicitamente nomes de entrada duplicados no ZIP', async () => {
    const dupZip = ZipArchive.createZipBytes([
      { name: 'audios/dup.mp3', data: Buffer.from('VERSAO_1') },
      { name: 'audios/dup.mp3', data: Buffer.from('VERSAO_2') }
    ]);
    assert.throws(
      () => ZipArchive.parseZipBytes(dupZip),
      (err) => err && err.code === 'ZIP_DUPLICATE_ENTRY'
    );
  });

  // P3-03: Validação cruzada de cabeçalho local vs central (nome divergente / tamanho divergente)
  await runTest('P3-03', 'parseZipBytes rejeita divergência entre cabeçalho local e central (nome ou tamanho adulterado)', async () => {
    const validZip = ZipArchive.createZipBytes([
      { name: 'audios/a1.mp3', data: Buffer.from('AUDIO_VALIDO') }
    ]);
    // Adultera 1 caractere do nome apenas no cabeçalho local (offset 30..42)
    const tamperedName = new Uint8Array(validZip);
    tamperedName[30 + 7] = 'X'.charCodeAt(0); // audios/X1.mp3 no local vs audios/a1.mp3 no central
    assert.throws(
      () => ZipArchive.parseZipBytes(tamperedName),
      (err) => err && err.code === 'ZIP_HEADER_MISMATCH'
    );
  });

  // P3-04: validateBackupFile rejeita File/Blob acima de maxZipBytes ANTES de carregar na memória
  await runTest('P3-04', 'BackupManager.validateBackupFile bloqueia backup acima do limite antes de ler para RAM', async () => {
    let arrayBufferCalled = false;
    const hugeFakeFile = {
      size: 600 * 1024 * 1024, // 600 MB
      async arrayBuffer() {
        arrayBufferCalled = true;
        return new ArrayBuffer(0);
      }
    };
    await assert.rejects(
      () => BackupManager.validateBackupFile(hugeFakeFile, 'enorme.zip', { zipLimits: { maxZipBytes: 100 * 1024 * 1024 } }),
      (err) => err && err.code === 'ZIP_LIMIT_EXCEEDED'
    );
    assert.strictEqual(arrayBufferCalled, false, 'Não pode carregar arquivo gigante na RAM antes de checar o limite');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO PROBLEMA 3 (LIMITES ZIP & ZERO-COPY): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();