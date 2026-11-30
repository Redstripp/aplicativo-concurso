/**
 * tests/test_import_security_etapa2.js
 * ============================================================================
 * ETAPA 2 — SEGURANÇA DA IMPORTAÇÃO, VALIDAÇÃO DE ESQUEMA, IDS/CAMINHOS E ANTI-XSS
 * ============================================================================
 * Critério de aprovação:
 * Backups adulterados (esquema inválido, prototype pollution, IDs maliciosos,
 * path traversal, extensões perigosas, XSS em coverImage/color) devem ser
 * rejeitados ANTES de qualquer alteração de dados ou arquivos.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const ZipArchive = require('../src/storage/zipArchive.js');
const BackupManager = require('../src/storage/backupManager.js');
const LocalDB = require('../src/storage/localDb.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' ETAPA 2 — SEGURANÇA DA IMPORTAÇÃO (ESQUEMA, IDS, CAMINHOS E ANTI-XSS)');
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

function makeBaseState() {
  const st = StudyEngine.createInitialState();
  st.subjects.push({
    id: 'sub_01',
    name: 'Direito Constitucional',
    color: '#1e3a8a',
    currentCycleNumber: 1,
    completedCyclesCount: 0,
    cycleHistory: []
  });
  st.audios.push({
    id: 'aud_01',
    subjectId: 'sub_01',
    customName: 'Aula 01',
    originalFileName: 'aula01.mp3',
    nativeRelativePath: 'audios/aud_01.mp3',
    mimeType: 'audio/mpeg',
    duration: 120,
    order: 0,
    status: 'not_started',
    currentTime: 0,
    listenedIntervals: [],
    bookmarks: []
  });
  return st;
}

function makeZipFromState(stateObj, audioBytes = Buffer.from('AUDIO_OK'), relPath = 'audios/aud_01.mp3', audioId = 'aud_01') {
  const manifest = {
    backupFormat: 'AudioConcursosBackup_v2',
    exportedAt: new Date().toISOString(),
    state: stateObj,
    audioFilesManifest: stateObj.audios.length > 0 ? [{
      audioId,
      zipPath: relPath,
      relativePath: relPath,
      originalFileName: 'aula01.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: audioBytes.length,
      crc32: ZipArchive.crc32(audioBytes)
    }] : []
  };
  const entries = [{ name: 'backup_manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf-8') }];
  if (stateObj.audios.length > 0) {
    entries.push({ name: relPath, data: audioBytes });
  }
  return ZipArchive.createZipBytes(entries);
}

(async () => {
  // SEC-01: Backups adulterados rejeitados ANTES de tocar qualquer dado atual
  await runTest('SEC-01', 'Backups adulterados (XSS em coverImage/color, IDs maliciosos, extensão executável, esquema inválido) são rejeitados sem alterar dados', async () => {
    const originalData = { saved: false, deleted: false, stateChanged: false };
    const tamperedCases = [];

    // 1. XSS em coverImage da matéria
    const stXssCover = makeBaseState();
    stXssCover.subjects[0].coverImage = '" onerror="alert(1)';
    tamperedCases.push({ name: 'xss_cover_subject', zip: makeZipFromState(stXssCover) });

    // 2. SVG malicioso em coverImage do áudio
    const stSvgCover = makeBaseState();
    stSvgCover.audios[0].coverImage = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+';
    tamperedCases.push({ name: 'svg_cover_audio', zip: makeZipFromState(stSvgCover) });

    // 3. Injeção CSS/HTML em color da matéria
    const stCssColor = makeBaseState();
    stCssColor.subjects[0].color = '#000; background:url(javascript:alert(1))';
    tamperedCases.push({ name: 'css_injection_color', zip: makeZipFromState(stCssColor) });

    // 4. ID de matéria com payload HTML
    const stBadSubId = makeBaseState();
    stBadSubId.subjects[0].id = 'sub" onclick="alert(1)';
    stBadSubId.audios[0].subjectId = stBadSubId.subjects[0].id;
    tamperedCases.push({ name: 'xss_subject_id', zip: makeZipFromState(stBadSubId) });

    // 5. ID de áudio com path traversal
    const stBadAudId = makeBaseState();
    stBadAudId.audios[0].id = '../evil';
    tamperedCases.push({ name: 'traversal_audio_id', zip: makeZipFromState(stBadAudId, Buffer.from('OK'), 'audios/aud_01.mp3', '../evil') });

    // 6. Caminho com extensão não permitida (.html / .js)
    const stBadExt = makeBaseState();
    stBadExt.audios[0].nativeRelativePath = 'audios/evil.html';
    tamperedCases.push({ name: 'bad_extension_html', zip: makeZipFromState(stBadExt, Buffer.from('<script>'), 'audios/evil.html', 'aud_01') });

    // 7. Prototype pollution (__proto__) no JSON do backup
    const rawProtoJson = JSON.stringify({
      backupFormat: 'AudioConcursosBackup_v2',
      state: makeBaseState(),
      audioFilesManifest: [{
        audioId: 'aud_01', zipPath: 'audios/aud_01.mp3', relativePath: 'audios/aud_01.mp3',
        sizeBytes: 8, crc32: ZipArchive.crc32(Buffer.from('AUDIO_OK'))
      }]
    }).replace('"subjects":', '"__proto__":{"polluted":true},"subjects":');
    const zipProto = ZipArchive.createZipBytes([
      { name: 'backup_manifest.json', data: Buffer.from(rawProtoJson, 'utf-8') },
      { name: 'audios/aud_01.mp3', data: Buffer.from('AUDIO_OK') }
    ]);
    tamperedCases.push({ name: 'prototype_pollution', zip: zipProto });

    // 8. Esquema inválido (duração negativa e dia inválido em weeklySchedule)
    const stBadSchema = makeBaseState();
    stBadSchema.audios[0].duration = -50;
    tamperedCases.push({ name: 'negative_duration', zip: makeZipFromState(stBadSchema) });

    const stBadDay = makeBaseState();
    stBadDay.weeklySchedule = { '99': ['sub_01'] };
    tamperedCases.push({ name: 'invalid_weekday', zip: makeZipFromState(stBadDay) });

    for (const tc of tamperedCases) {
      await assert.rejects(
        () => BackupManager.restoreFromBackupPayload({
          payload: tc.zip,
          fileName: `${tc.name}.zip`,
          confirmedByUser: true,
          hasExistingData: true,
          currentState: makeBaseState(),
          saveAudioBlobFn: async () => { originalData.saved = true; },
          deleteAudioBlobFn: async () => { originalData.deleted = true; },
          saveStateFn: async () => { originalData.stateChanged = true; return { ok: true }; }
        }),
        `Caso adulterado "${tc.name}" deveria ter sido rejeitado`
      );
    }

    assert.strictEqual(originalData.saved, false, 'Nenhum binário pode ser gravado ao rejeitar backup adulterado');
    assert.strictEqual(originalData.deleted, false, 'Nenhum binário pode ser excluído ao rejeitar backup adulterado');
    assert.strictEqual(originalData.stateChanged, false, 'Estado atual não pode ser alterado ao rejeitar backup adulterado');
  });

  // SEC-02: LocalDB restringe IDs e caminhos contra path traversal
  await runTest('SEC-02', 'LocalDB bloqueia audioId inseguro e path traversal em saveAudioBlob, getAudioBlob, deleteAudioBlob e txAdapter', async () => {
    assert.throws(() => LocalDB.buildRelativeAudioPath('../hack', 'a.mp3', 'audio/mpeg'), /inseguro|inválido/i);
    assert.throws(() => LocalDB.buildRelativeAudioPath('sub/hack', 'a.mp3', 'audio/mpeg'), /inseguro|inválido/i);
    await assert.rejects(() => LocalDB.saveAudioBlob('aud_ok', Buffer.from('X'), { relativePath: 'audios/../secret.txt' }), /inseguro|traversal/i);
    await assert.rejects(() => LocalDB.getAudioBlob('aud_ok', { relativePath: '/etc/passwd' }), /inseguro|traversal/i);
    await assert.rejects(() => LocalDB.deleteAudioBlob('aud_ok', { relativePath: 'other/file.mp3' }), /fora dos diretórios/i);

    const fakeCap = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Filesystem: {
          async writeFile() {},
          async readFile() { return { data: '' }; },
          async deleteFile() {},
          async rename() {}
        }
      }
    };
    const tx = LocalDB.createDiskTransactionAdapter({ capacitorEnv: fakeCap });
    await assert.rejects(() => tx.writeBinary('audios/../../evil.mp3', Buffer.from('X')), /inseguro|traversal/i);
    await assert.rejects(() => tx.renameFileAtomic('audios/a.mp3', 'outside/a.mp3'), /fora dos diretórios/i);
  });

  // SEC-03: Auditoria de segurança em StudyAudioPlugin.java (confinamento canônico + sanitização de filename)
  await runTest('SEC-03', 'StudyAudioPlugin.java usa resolveSafeAudioFile (getCanonicalFile) e sanitizeExportFilename em todos os pontos nativos', async () => {
    const javaSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'),
      'utf-8'
    );
    assert.ok(javaSrc.includes('private static File resolveSafeAudioFile('), 'Deve definir resolveSafeAudioFile');
    assert.ok(javaSrc.includes('getCanonicalFile()'), 'Deve validar caminho canônico dentro de files/audios/');
    assert.ok(javaSrc.includes('private static String sanitizeExportFilename('), 'Deve sanitizar nome do arquivo exportado');
    assert.strictEqual((javaSrc.match(/resolveSafeAudioFile\(filesDir,/g) || []).length >= 3, true, 'loadQueueAndPlay, restoreSessionAndPlay e createStreamingBackupZip devem usar resolveSafeAudioFile');
    assert.strictEqual((javaSrc.match(/sanitizeExportFilename\(/g) || []).length >= 3, true, 'saveToDownloads e createStreamingBackupZip devem sanitizar filename');
  });

  // SEC-04: Auditoria anti-XSS em src/ui/app.js
  await runTest('SEC-04', 'src/ui/app.js sanitiza coverImage, color, aspas simples e atributos data-* sem injeção crua de HTML', async () => {
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/app.js'), 'utf-8');
    assert.ok(appSrc.includes('function sanitizeColor('), 'Deve definir sanitizeColor');
    assert.ok(appSrc.includes('function sanitizeCoverDataUrl('), 'Deve definir sanitizeCoverDataUrl');
    assert.ok(appSrc.includes("replace(/'/g, '&#39;')"), 'escapeHtml deve escapar aspas simples');
    assert.ok(!appSrc.includes('src="${coverImage}"'), 'Não pode interpolar coverImage cru em src');
    assert.ok(!appSrc.includes('src="${trackCover}"'), 'Não pode interpolar trackCover cru em src');
    assert.ok(!appSrc.includes('background:${sub.color'), 'Não pode interpolar sub.color cru em style');
    assert.ok(!appSrc.includes('<option value="${s.id}">'), 'Não pode interpolar s.id cru em option');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO ETAPA 2 (SEGURANÇA DA IMPORTAÇÃO): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();