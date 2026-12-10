const assert = require('assert');
const fs = require('fs');
const path = require('path');

const serviceSrc = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
const pluginSrc = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src/ui/app.js'), 'utf8');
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

runTest('V108-01', 'Ciclo #2+, exclusão e reset limpam intervalos nativos no Java e no app.js', () => {
  assert.ok(serviceSrc.includes('clearNativeIntervalsForAudios('), 'StudyAudioMediaService deve ter clearNativeIntervalsForAudios');
  assert.ok(serviceSrc.includes('clearAllNativeIntervals('), 'StudyAudioMediaService deve ter clearAllNativeIntervals');
  assert.ok(pluginSrc.includes('public void clearNativeIntervals(PluginCall call)'), 'StudyAudioPlugin deve expor clearNativeIntervals');
  assert.ok(appSrc.includes('np.clearNativeIntervals({ audioIds: cycleAudioIds })'), 'promptStartNewCycle deve limpar intervalos nativos');
  assert.ok(appSrc.includes('np.clearNativeIntervals({ clearAll: true })'), 'btnResetAllAppData deve limpar todos os intervalos nativos');
});

runTest('V108-02', 'Fila playerExecutor separada de importExecutor + handleOnDestroy no StudyAudioPlugin', () => {
  assert.ok(pluginSrc.includes('private final ExecutorService playerExecutor = Executors.newSingleThreadExecutor();'));
  assert.ok(pluginSrc.includes('protected void handleOnDestroy()'));
  assert.ok(/public void play\(PluginCall call\)\s*\{\s*playerExecutor\.execute\(/.test(pluginSrc));
  assert.ok(/public void pause\(PluginCall call\)\s*\{\s*playerExecutor\.execute\(/.test(pluginSrc));
});

runTest('V108-03', 'Economia de bateria no tick (throttle 5s + renderPlayerUI) e Active Recall suprimido no Modo Direção', () => {
  assert.ok(appSrc.includes('TICK_PERSIST_INTERVAL_MS = 5000'));
  assert.ok(/if \(isTickOnly\)\s*\{\s*renderPlayerUI\(\);/.test(appSrc));
  assert.ok(appSrc.includes("const isDrivingOpen = Boolean(drivingEl && !drivingEl.classList.contains('hidden'));"));
});

runTest('V108-04', 'Botão Voltar fecha Modo Direção e descrição dos testes de hardware usa test.objective', () => {
  assert.ok(appSrc.includes("'drivingModeOverlay',"));
  assert.ok(appSrc.includes('test.description || test.objective || test.expectedOutcome'));
});

runTest('V108-05', 'sleepTimerTriggered usa emitTimerEvent offline-safe e versão atualizada para 1.0.8', () => {
  assert.ok(serviceSrc.includes('emitTimerEvent("sleepTimerTriggered"'));
  assert.ok(!serviceSrc.includes('telemetryListener.onNativeTimerEvent("sleepTimerTriggered"'));
  const vcMatch = gradleSrc.match(/versionCode\s+(\d+)/); assert.ok(vcMatch && Number(vcMatch[1]) >= 8);
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
