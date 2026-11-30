/**
 * tests/test_integration_ui_modules.js
 * ============================================================================
 * TESTES DE INTEGRAÇÃO ENTRE INTERFACE (index.html + src/ui/app.js) E MÓDULOS
 * ============================================================================
 * Valida:
 * 1. Eliminação total de duplicidade: index.html carrega exclusivamente os módulos
 *    oficiais de src/ e não possui nenhuma dependência CDN (zero https://cdn).
 * 2. ZipArchive 100% offline: cria arquivo .ZIP real, valida CRC-32 e detecta
 *    corrupção de 1 único byte no payload.
 * 3. BackupManager (7 passos rigorosos):
 *    - Backup corrompido é rejeitado sem tocar nos dados atuais.
 *    - Backup válido com espaço insuficiente é bloqueado no Passo 4 sem apagar dados atuais.
 *    - Backup válido com espaço suficiente restaura estado e binários integralmente.
 * 4. Integração real de src/ui/app.js com AudioPlayerController (2PC ACK),
 *    LocalDB (Filesystem.writeFile), BackupManager e HardwareTestProtocol.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const ZipArchive = require('../src/storage/zipArchive.js');
const LocalDB = require('../src/storage/localDb.js');
const BackupManager = require('../src/storage/backupManager.js');

const ROOT_DIR = path.resolve(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8');
const APP_JS = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/app.js'), 'utf-8');
const PLUGIN_JAVA = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf-8');

console.log('================================================================================');
console.log(' TESTES DE INTEGRAÇÃO — INTERFACE + MÓDULOS OFICIAIS + ZIP OFFLINE (SEM CDN)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

async function runIntTest(code, title, fn) {
  try {
    await fn();
    console.log(`[PASSOU] ${code} — ${title}`);
    passed++;
  } catch (err) {
    console.error(`[FALHOU] ${code} — ${title}`);
    console.error('   Motivo:', err.message);
    failed++;
  }
}

(async () => {
  await runIntTest('INT-01', 'Single Source of Truth: index.html carrega os 7 módulos oficiais de src/ com ZERO duplicação e ZERO CDN', async () => {
    const requiredScripts = [
      'src/core/studyEngine.js',
      'src/storage/zipArchive.js',
      'src/storage/localDb.js',
      'src/storage/backupManager.js',
      'src/audio/audioPlayerController.js',
      'src/audio/hardwareTestProtocol.js',
      'src/ui/app.js'
    ];
    for (const sc of requiredScripts) {
      assert.ok(INDEX_HTML.includes(`<script src="${sc}"></script>`), `index.html deve carregar ${sc}`);
    }
    assert.ok(!INDEX_HTML.includes('https://cdn.'), 'index.html não pode depender de nenhum CDN externo');
    assert.ok(!INDEX_HTML.includes('const StudyEngine ='), 'index.html não pode duplicar StudyEngine inline');
    assert.ok(!INDEX_HTML.includes('const LocalDB ='), 'index.html não pode duplicar LocalDB inline');
    assert.ok(!APP_JS.includes('const StudyEngine ='), 'app.js não pode duplicar StudyEngine');
    assert.ok(!APP_JS.includes('const LocalDB ='), 'app.js não pode duplicar LocalDB');
  });

  await runIntTest('INT-02', 'ZipArchive 100% offline: empacota, lê e detecta corrupção de 1 byte via CRC-32', async () => {
    const zipBytes = ZipArchive.createZipBytes([
      { name: 'backup_manifest.json', data: JSON.stringify({ ok: true }) },
      { name: 'audios/aud_1.mp3', data: Buffer.from('AUDIO_STREAM_BYTES_TEST_001', 'utf-8') }
    ]);

    const parsed = ZipArchive.parseZipBytes(zipBytes);
    assert.strictEqual(JSON.parse(parsed.getText('backup_manifest.json')).ok, true);
    assert.strictEqual(Buffer.from(parsed.getBytes('audios/aud_1.mp3')).toString('utf-8'), 'AUDIO_STREAM_BYTES_TEST_001');

    // Corrompe 1 único byte dentro dos dados do áudio e verifica rejeição pelo CRC-32
    const corrupted = new Uint8Array(zipBytes);
    corrupted[corrupted.length - 120] ^= 0xFF;
    let crcRejected = false;
    try {
      ZipArchive.parseZipBytes(corrupted);
    } catch (e) {
      crcRejected = true;
    }
    assert.strictEqual(crcRejected, true, 'Arquivo ZIP com 1 byte corrompido deve ser rejeitado pelo CRC-32');
  });

  await runIntTest('INT-03', 'BackupManager (7 Passos): rejeita arquivo corrompido e rejeita falta de espaço SEM apagar dados atuais', async () => {
    await LocalDB.clearAllData();
    const stateOriginal = StudyEngine.createInitialState();
    stateOriginal.subjects.push({ id: 's_orig', name: 'Português Atual', currentCycleNumber: 1 });
    stateOriginal.audios.push({
      id: 'a_orig', subjectId: 's_orig', customName: 'Aula Preservada', originalFileName: 'preservada.mp3',
      nativeRelativePath: 'audios/a_orig.mp3', duration: 60, order: 0, status: 'completed', listenedIntervals: [[0, 60]]
    });
    await LocalDB.saveAudioBlob('a_orig', Buffer.from('DADOS_ORIGINAIS_INTACTOS'), { relativePath: 'audios/a_orig.mp3' });
    await LocalDB.saveState(stateOriginal);

    // 1. Tenta validar backup corrompido -> deve lançar erro e preservar dados atuais
    let corruptError = false;
    try {
      await BackupManager.validateBackupFile(new Uint8Array([1, 2, 3, 4, 5]), 'corrompido.zip');
    } catch (e) { corruptError = true; }
    assert.strictEqual(corruptError, true);
    assert.strictEqual((await LocalDB.loadState()).subjects[0].name, 'Português Atual', 'Dados atuais devem continuar intactos após backup corrompido');

    // 2. Gera backup válido de outro estado e tenta restaurar com espaço insuficiente (Passo 4)
    const stateNovo = StudyEngine.createInitialState();
    stateNovo.subjects.push({ id: 's_novo', name: 'Direito Penal', currentCycleNumber: 1 });
    stateNovo.audios.push({
      id: 'a_novo', subjectId: 's_novo', customName: 'Crimes Militares', originalFileName: 'penal.m4a',
      nativeRelativePath: 'audios/a_novo.m4a', duration: 120, order: 0, status: 'pending', listenedIntervals: []
    });
    const fakeBinMap = new Map([['a_novo', Buffer.alloc(64 * 1024, 7)]]);
    const pkg = await BackupManager.createFullBackupPackage(stateNovo, async (id) => fakeBinMap.get(id));
    const validated = await BackupManager.validateBackupFile(pkg.zipBytes, pkg.filename);

    const quotaBlockedRes = await BackupManager.executeValidatedRestore({
      validatedBackup: validated,
      currentState: stateOriginal,
      confirmedByUser: true,
      checkCapacityFn: async () => ({ hasEnoughSpace: false, reason: 'Disco cheio simulado' }),
      saveAudioBlobFn: (id, bin, meta) => LocalDB.saveAudioBlob(id, bin, meta),
      deleteAudioBlobFn: (id, meta) => LocalDB.deleteAudioBlob(id, meta),
      saveStateFn: (st) => LocalDB.saveState(st)
    });

    assert.strictEqual(quotaBlockedRes.ok, false);
    assert.strictEqual(quotaBlockedRes.errorType, 'QuotaExceededError');
    assert.strictEqual((await LocalDB.loadState()).subjects[0].name, 'Português Atual', 'Falta de espaço no Passo 4 não pode apagar dados atuais');

    // 3. Restaura com espaço suficiente -> substitui com sucesso e limpa antigos
    const okRestore = await BackupManager.executeValidatedRestore({
      validatedBackup: validated,
      currentState: stateOriginal,
      confirmedByUser: true,
      checkCapacityFn: async () => ({ hasEnoughSpace: true }),
      saveAudioBlobFn: (id, bin, meta) => LocalDB.saveAudioBlob(id, bin, meta),
      deleteAudioBlobFn: (id, meta) => LocalDB.deleteAudioBlob(id, meta),
      saveStateFn: (st) => LocalDB.saveState(st)
    });

    assert.strictEqual(okRestore.ok, true);
    assert.strictEqual(okRestore.restoredBinariesCount, 1);
    assert.strictEqual((await LocalDB.loadState()).subjects[0].name, 'Direito Penal');
    assert.strictEqual(await LocalDB.getAudioBlob('a_orig'), null, 'Áudio antigo substituído foi limpo após commit');
    assert.ok((await LocalDB.getAudioBlob('a_novo')) !== null, 'Novo áudio restaurado está acessível');
  });

  await runIntTest('INT-04', 'Conexão real de src/ui/app.js com AudioPlayerController, BackupManager, LocalDB e StudyAudioPlugin', async () => {
    assert.ok(APP_JS.includes('AudioPlayerController.createPlaybackSessionController'), 'app.js deve instanciar o AudioPlayerController oficial');
    assert.ok(APP_JS.includes('ctrl.syncWithTransactionalAck'), 'app.js deve usar syncWithTransactionalAck do AudioPlayerController');
    assert.ok(APP_JS.includes('BackupManager.createFullBackupPackage'), 'app.js deve usar BackupManager oficial na exportação');
    assert.ok(APP_JS.includes('BackupManager.validateBackupFile'), 'app.js deve validar via BackupManager antes de restaurar');
    assert.ok(APP_JS.includes('BackupManager.executeValidatedRestore'), 'app.js deve executar restauração via BackupManager');
    assert.ok(APP_JS.includes('HardwareTestProtocol.MANDATORY_HARDWARE_TESTS'), 'app.js deve usar HardwareTestProtocol oficial');
    assert.ok(!APP_JS.includes('catch (e) {}'), 'app.js não pode conter catch vazio silencioso em operações críticas');
    assert.ok(PLUGIN_JAVA.includes('fetchPendingBackgroundTelemetry') && PLUGIN_JAVA.includes('acknowledgeBackgroundTelemetry'));
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO DA INTEGRAÇÃO: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
