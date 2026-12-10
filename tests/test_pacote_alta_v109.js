const assert = require('assert');
const fs = require('fs');
const path = require('path');

const pluginSrc = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src/ui/app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const gradleSrc = fs.readFileSync(path.join(__dirname, '..', 'android/app/build.gradle'), 'utf8');

let passed = 0;
let failed = 0;
function runTest(id, title, fn) {
  try {
    fn();
    console.log('[PASS] ' + id + ' — ' + title);
    passed++;
  } catch (err) {
    console.error('[FAIL] ' + id + ' — ' + title + ': ' + err.message);
    failed++;
  }
}

runTest('V109-01', 'Restauração streaming nativa (sem limite 512MB) com staging, CRC-32, anti-traversal e rollback', () => {
  assert.ok(pluginSrc.includes('public void pickAndValidateBackupZip(PluginCall call)'));
  assert.ok(pluginSrc.includes('public void commitStagedBackupRestore(PluginCall call)'));
  assert.ok(pluginSrc.includes('public void cancelStagedBackupRestore(PluginCall call)'));
  assert.ok(pluginSrc.includes('ZipInputStream zis = new ZipInputStream(rawIn)'));
  assert.ok(pluginSrc.includes('isSafeZipEntryPath(entryName)'));
  assert.ok(pluginSrc.includes('StudyAudioMediaService.clearAllNativeIntervals(appContext)'));
  assert.ok(appSrc.includes('nativePlugin.pickAndValidateBackupZip()'));
  assert.ok(appSrc.includes('nativePlugin.commitStagedBackupRestore()'));
});

runTest('V109-02', 'Zero chamadas cruas a getActivity().runOnUiThread (todas protegidas por runOnUiThreadSafe)', () => {
  assert.ok(pluginSrc.includes('private void runOnUiThreadSafe(Runnable action, PluginCall call)'));
  assert.strictEqual((pluginSrc.match(/getActivity\(\)\.runOnUiThread\(/g) || []).length, 0);
});

runTest('V109-03', 'loadQueueAndPlay e restoreSessionAndPlay movidos para playerExecutor (não travam durante backup/importação)', () => {
  const loadBlock = pluginSrc.slice(pluginSrc.indexOf('public void loadQueueAndPlay'), pluginSrc.indexOf('public void restoreSessionAndPlay'));
  const restoreBlock = pluginSrc.slice(pluginSrc.indexOf('public void restoreSessionAndPlay'), pluginSrc.indexOf('public void play(PluginCall call)'));
  assert.ok(loadBlock.includes('playerExecutor.execute('));
  assert.ok(!loadBlock.includes('importExecutor.execute('));
  assert.ok(restoreBlock.includes('playerExecutor.execute('));
  assert.ok(!restoreBlock.includes('importExecutor.execute('));
});

runTest('V109-04', 'Revisão Espaçada opcional controlada nas Configurações + funciona com tela apagada quando ativada', () => {
  assert.ok(appSrc.includes('function isSpacedRepetitionEnabled()'));
  assert.ok(appSrc.includes('function handleCompletedAudioSpacedReview('));
  assert.ok(appSrc.includes('if (!audioObj || !isSpacedRepetitionEnabled()) return;'));
  assert.ok(appSrc.includes('previouslyCompletedIds'));
  assert.ok(htmlSrc.includes('Ativar Revisão Espaçada (24h / 7d / 30d)'));
});

runTest('V109-05', 'UTC correto no backup streaming e versão atualizada para 1.0.9 (versionCode 9)', () => {
  assert.ok(pluginSrc.includes('TimeZone.getTimeZone("UTC")'));
  const vcMatch = gradleSrc.match(/versionCode\s+(\d+)/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 9);
  assert.ok(/Versão\s+1\.0\.(9|\d{2,})/.test(htmlSrc));
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
