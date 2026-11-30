/**
 * tests/test_audit_fixes.js
 * ============================================================================
 * SUÍTE DE AUDITORIA — COMPROVAÇÃO AUTOMATIZADA DAS CORREÇÕES CRÍTICAS (ARQUITETURA MODULAR)
 * ============================================================================
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const LocalDB = require('../src/storage/localDb.js');
const StudyEngine = require('../src/core/studyEngine.js');

const ROOT_DIR = path.resolve(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8');
const APP_JS = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/app.js'), 'utf-8');
const LOCAL_DB_JS = fs.readFileSync(path.join(ROOT_DIR, 'src/storage/localDb.js'), 'utf-8');
const BACKUP_MGR_JS = fs.readFileSync(path.join(ROOT_DIR, 'src/storage/backupManager.js'), 'utf-8');
const PLUGIN_JAVA = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf-8');

console.log('================================================================================');
console.log(' AUDITORIA AUTOMATIZADA — VERIFICAÇÃO DOS PROBLEMAS CRÍTICOS (ARQUITETURA SRC/)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

async function runCheck(code, title, fn) {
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
  await runCheck('AUD-01', 'Armazenamento nativo real em Directory.Data via Filesystem.writeFile/readFile', async () => {
    const fakeNativeDisk = new Map();
    const mockCapacitorAndroid = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Filesystem: {
          writeFile: async ({ path: p, data, directory }) => {
            fakeNativeDisk.set(`${directory}::${p}`, data);
            return { uri: `file:///data/user/0/br.com.ewerton.focoaudio/files/${p}` };
          },
          readFile: async ({ path: p, directory }) => {
            const val = fakeNativeDisk.get(`${directory}::${p}`);
            if (!val) throw new Error('File not found');
            return { data: val };
          },
          deleteFile: async ({ path: p, directory }) => {
            fakeNativeDisk.delete(`${directory}::${p}`);
          },
          rmdir: async () => { fakeNativeDisk.clear(); }
        }
      }
    };

    const payload = Buffer.from('REAL_M4A_BINARY_DATA_12345', 'utf-8');
    const saveRes = await LocalDB.saveAudioBlob('aud_bio_01', payload, {
      originalFileName: 'biologia_celular.m4a',
      mimeType: 'audio/mp4',
      capacitorEnv: mockCapacitorAndroid
    });

    assert.strictEqual(saveRes.backend, 'capacitor_filesystem', 'Deve gravar via capacitor_filesystem no Android');
    assert.strictEqual(saveRes.relativePath, 'audios/aud_bio_01.m4a', 'Deve preservar a extensão real .m4a');
    assert.ok(fakeNativeDisk.has('DATA::audios/aud_bio_01.m4a'), 'Arquivo deve existir fisicamente em Directory.Data/audios/aud_bio_01.m4a');

    assert.ok(LOCAL_DB_JS.includes('Plugins.Filesystem.writeFile'), 'src/storage/localDb.js deve gravar via Filesystem.writeFile');
    assert.ok(APP_JS.includes('nativeRelativePath: saveInfo.relativePath'), 'src/ui/app.js deve salvar nativeRelativePath no estado');
    assert.ok(PLUGIN_JAVA.includes('if (!targetFile.exists() || targetFile.length() == 0)'), 'StudyAudioPlugin.java deve validar existência física do arquivo');
  });

  await runCheck('AUD-02', 'Zero reprodução dupla no Android (somente ExoPlayer) e sem catch vazio silencioso', async () => {
    const startIdx = APP_JS.indexOf('async function startPlayingAudio(');
    const endIdx = APP_JS.indexOf('function playNextPendingInSubject(');
    assert.ok(startIdx !== -1 && endIdx > startIdx, 'startPlayingAudio deve existir em src/ui/app.js');
    const fnBody = APP_JS.slice(startIdx, endIdx);

    assert.ok(fnBody.includes('if (isNativeAudioActive())'), 'Deve verificar modo nativo antes de acionar player');
    assert.ok(fnBody.includes("showToast('Erro no player nativo Media3:"), 'Deve exibir erro visível se a chamada nativa falhar');
    assert.ok(!fnBody.includes('catch (e) {}') && !fnBody.includes('.catch(() => {})'), 'Não pode existir catch vazio silenciando falhas nativas');

    const nativeBlockEnd = fnBody.indexOf('// FALLBACK EXCLUSIVO PARA NAVEGADOR WEB');
    assert.ok(nativeBlockEnd > 0 && fnBody.slice(0, nativeBlockEnd).includes('return;'), 'Bloco nativo deve retornar antes do fallback HTML5');

    [
      'public void play(', 'public void pause(', 'public void stop(',
      'public void seekTo(', 'public void seekRelative(', 'public void skipNext(',
      'public void skipPrevious(', 'public void setRepeatMode(', 'public void setAutoPlayNext(',
      'public void getPlaybackSnapshot('
    ].forEach(sig => {
      assert.ok(PLUGIN_JAVA.includes(sig), `StudyAudioPlugin.java deve expor ${sig}`);
    });
  });

  await runCheck('AUD-03', 'Sincronização transacional nativa + snapshot conectados em src/ui/app.js sem catch silencioso no ACK', async () => {
    assert.ok(APP_JS.includes('plugin.fetchPendingBackgroundTelemetry()'), 'app.js deve chamar fetchPendingBackgroundTelemetry');
    assert.ok(APP_JS.includes('plugin.acknowledgeBackgroundTelemetry({ upToSeqId })'), 'app.js deve enviar ACK somente após persistência');
    assert.ok(APP_JS.includes('plugin.getPlaybackSnapshot()'), 'app.js deve consultar snapshot nativo ao sincronizar');
    assert.ok(APP_JS.includes("nativePlugin.addListener('nativeAudioEvent'"), 'app.js deve escutar eventos nativos em tempo real');
    assert.ok(APP_JS.includes("addListener('appStateChange'"), 'app.js deve sincronizar ao voltar do segundo plano');
    assert.ok(APP_JS.includes("addEventListener('visibilitychange'"), 'app.js deve sincronizar ao retomar visibilidade');
    assert.ok(!APP_JS.includes('acknowledgeBackgroundTelemetry({ upToSeqId: ev.seqId }).catch(() => {})'), 'ACK em tempo real não pode ter catch silencioso vazio');
  });

  await runCheck('AUD-04', 'Restauração Validate-First com Rollback físico integral via BackupManager', async () => {
    const restoreStart = APP_JS.indexOf("document.getElementById('inputRestoreBackupFile').addEventListener");
    const restoreEnd = APP_JS.indexOf("document.getElementById('btnResetAllAppData').addEventListener");
    assert.ok(restoreStart !== -1 && restoreEnd > restoreStart, 'Handler de restauração deve existir em src/ui/app.js');
    const restoreBody = APP_JS.slice(restoreStart, restoreEnd);

    assert.ok(!restoreBody.includes('await LocalDB.clearAllData()'), 'Restauração NUNCA pode chamar clearAllData() antes de validar o backup!');
    assert.ok(restoreBody.includes('BackupManager.validateBackupFile('), 'Deve validar integralmente o arquivo antes de alterar dados');
    assert.ok(restoreBody.includes('BackupManager.executeValidatedRestore('), 'Deve delegar a execução transacional ao BackupManager');
    assert.ok(restoreBody.includes('getAudioBlobFn:'), 'Deve passar getAudioBlobFn para permitir rollback físico de binários anteriores');
    assert.ok(BACKUP_MGR_JS.includes('previousBinariesSnapshot') && BACKUP_MGR_JS.includes('BACKUP_MISSING_BINARIES'), 'BackupManager deve proteger contra binários ausentes e fazer rollback físico');
  });

  await runCheck('AUD-05', 'Melhorias científicas e técnicas: SHA-256, sem duração fictícia, data local, notificações nativas e SDK 36', async () => {
    const mergedWithSmallGap = StudyEngine.mergeIntervals([[0, 30], [30.25, 60]]);
    assert.strictEqual(mergedWithSmallGap.length, 2, 'Salto interno de 0.25s deve manter 2 intervalos separados (epsilon=0.12s)');
    const evalSmallGap = StudyEngine.evaluateAudioCompletion({ duration: 60, currentTime: 60, listenedIntervals: mergedWithSmallGap, reachedNaturalEnd: true });
    assert.strictEqual(evalSmallGap.isCompleted, false, 'Salto interno de 0.25s deve impedir a conclusão');

    assert.ok(APP_JS.includes("crypto.subtle.digest('SHA-256'"), 'Deve calcular SHA-256 real do conteúdo');
    assert.ok(!APP_JS.includes('duration: dur > 0 ? dur : 1'), 'Não pode atribuir duração fictícia de 1s quando ilegível');
    assert.ok(APP_JS.includes('ALERTA CRÍTICO: Não foi possível salvar seu progresso'), 'Deve alertar imediatamente falha na persistência');
    assert.ok(APP_JS.includes('getLocalDateISO(new Date())'), 'Estatísticas devem usar data local, não UTC');
    assert.ok(APP_JS.includes('LocalNotifications') && APP_JS.includes('localNotifPlugin.schedule'), 'Deve usar @capacitor/local-notifications nativo');
    assert.ok(INDEX_HTML.includes('toggleShowExamCountdown') && INDEX_HTML.includes('toggleShowAdvancedPlayerTools'), 'Interface deve permitir desativar recursos extras');

    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf-8');
    const pkg = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8');
    assert.ok(readme.includes('compileSdkVersion = 36'), 'README.md deve informar SDK 36 alinhado com o Gradle');
    assert.ok(readme.includes('gradlew.bat assembleDebug'), 'README.md deve incluir comandos compatíveis com Windows');
    assert.ok(pkg.includes('node scripts/prepare-www.js'), 'package.json deve usar script multiplataforma');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO DA AUDITORIA: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
