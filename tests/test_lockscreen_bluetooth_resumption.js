/**
 * tests/test_lockscreen_bluetooth_resumption.js
 * ============================================================================
 * TESTES DE REGRESSÃO — TELA DE BLOQUEIO, FONES BLUETOOTH E PLAYBACK RESUMPTION
 * ============================================================================
 * Verifica a implementação oficial do AndroidX Media3 1.11.1:
 * - Declaração do MediaButtonReceiver no AndroidManifest.xml
 * - Preservação de stopSelf() em onTaskRemoved() quando pausado
 * - Callback onPlaybackResumption(MediaSession, ControllerInfo, boolean)
 * - Persistência segura da fila de áudios com validação de caminho
 * - Proteção contra chamadas indevidas a stop() em fluxos de pausa
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android/app/src/main/AndroidManifest.xml');
const SERVICE_PATH = path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java');
const PLUGIN_PATH = path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java');
const CONTROLLER_PATH = path.join(ROOT, 'src/audio/audioPlayerController.js');

let passed = 0;
let failed = 0;

async function runTest(code, title, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${code} — ${title}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${code} — ${title}`);
    console.error('       ', err && err.message ? err.message : err);
  }
}

(async function main() {
  console.log('=== Suíte de Regressão: Tela de Bloqueio, Bluetooth e Playback Resumption ===');

  const manifestSrc = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const serviceSrc = fs.readFileSync(SERVICE_PATH, 'utf8');
  const pluginSrc = fs.readFileSync(PLUGIN_PATH, 'utf8');
  const controllerSrc = fs.readFileSync(CONTROLLER_PATH, 'utf8');

  await runTest('RES-BT-01', 'AndroidManifest.xml declara MediaButtonReceiver oficial do Media3 e mantém MediaSessionService', () => {
    assert.ok(
      manifestSrc.includes('android:name="androidx.media3.session.MediaButtonReceiver"'),
      'MediaButtonReceiver ausente no AndroidManifest.xml'
    );
    assert.ok(
      manifestSrc.includes('android.intent.action.MEDIA_BUTTON'),
      'Intent filter ACTION_MEDIA_BUTTON ausente no AndroidManifest.xml'
    );
    assert.ok(
      manifestSrc.includes('android:foregroundServiceType="mediaPlayback"'),
      'foregroundServiceType="mediaPlayback" deve ser preservado'
    );
    assert.ok(
      manifestSrc.includes('androidx.media3.session.MediaSessionService'),
      'Action MediaSessionService deve ser preservada'
    );
  });

  await runTest('RES-BT-02', 'StudyAudioMediaService mantém stopSelf() em onTaskRemoved e implementa onPlaybackResumption (Media3 1.11.1)', () => {
    assert.ok(
      serviceSrc.includes('public void onTaskRemoved(') && serviceSrc.includes('!player.getPlayWhenReady()') && serviceSrc.includes('stopSelf();'),
      'Comportamento padrão de stopSelf() em onTaskRemoved() quando pausado deve ser preservado'
    );
    assert.ok(
      serviceSrc.includes('.setCallback(new StudyMediaSessionCallback())'),
      'MediaSession.Builder deve registrar StudyMediaSessionCallback'
    );
    assert.ok(
      serviceSrc.includes('ListenableFuture<MediaSession.MediaItemsWithStartPosition> onPlaybackResumption(') &&
      serviceSrc.includes('boolean isForPlayback'),
      'Assinatura onPlaybackResumption(MediaSession, ControllerInfo, boolean) compatível com Media3 1.11.1 ausente'
    );
    assert.ok(
      serviceSrc.includes('new MediaSession.MediaItemsWithStartPosition(items, resolvedIndex, startPosMs)'),
      'Retorno MediaItemsWithStartPosition ausente em onPlaybackResumption'
    );
  });

  await runTest('RES-BT-03', 'Retomada valida caminhos seguros, restaura metadados, velocidade, repeatMode e autoPlayNext sem concluir áudio', () => {
    assert.ok(
      serviceSrc.includes('public static void persistQueueSnapshot('),
      'Método persistQueueSnapshot ausente em StudyAudioMediaService'
    );
    assert.ok(
      serviceSrc.includes('resolveSafeAudioFile(filesDir, relativePath)'),
      'Validação de caminho seguro resolveSafeAudioFile ausente na retomada'
    );
    assert.ok(
      serviceSrc.includes('.setTitle(customName)') && serviceSrc.includes('.setArtist(subjectName)'),
      'Reconstrução de MediaMetadata (título e matéria) ausente na retomada'
    );
    assert.ok(
      serviceSrc.includes('player.setPlaybackParameters(new PlaybackParameters(savedRate))'),
      'Restauração de velocidade (PlaybackParameters) ausente na retomada'
    );
    assert.ok(
      serviceSrc.includes('player.setRepeatMode(mapRepeatModeFromStr(savedRepeatMode))'),
      'Restauração de repeatMode ausente na retomada'
    );
    assert.ok(
      serviceSrc.includes('player.setPauseAtEndOfMediaItems(!savedAutoPlayNext)'),
      'Restauração de autoPlayNext ausente na retomada'
    );

    const resumptionBlock = serviceSrc.slice(
      serviceSrc.indexOf('private class StudyMediaSessionCallback'),
      serviceSrc.indexOf('public MediaSession onGetSession(')
    );
    assert.ok(
      !resumptionBlock.includes('emitNaturalEnded'),
      'onPlaybackResumption nunca pode marcar áudio como concluído'
    );
  });

  await runTest('RES-BT-04', 'StudyAudioPlugin persiste fila em loadQueueAndPlay e restoreSessionAndPlay e pause() não limpa fila', () => {
    const persistCalls = (pluginSrc.split(`StudyAudioMediaService.persistQueueSnapshot(`).length - 1);
    assert.strictEqual(
      persistCalls,
      2,
      'StudyAudioPlugin deve chamar persistQueueSnapshot em loadQueueAndPlay e restoreSessionAndPlay'
    );

    const pauseStart = pluginSrc.indexOf('public void pause(PluginCall call)');
    const stopStart = pluginSrc.indexOf('public void stop(PluginCall call)');
    assert.ok(pauseStart > 0 && stopStart > pauseStart, 'Métodos pause() e stop() não localizados em StudyAudioPlugin');
    const pauseBlock = pluginSrc.slice(pauseStart, stopStart);
    assert.ok(pauseBlock.includes('controller.pause();'), 'pause() deve chamar controller.pause()');
    assert.ok(!pauseBlock.includes('controller.stop()'), 'pause() não pode chamar controller.stop()');
    assert.ok(!pauseBlock.includes('clearMediaItems()'), 'pause() não pode chamar clearMediaItems()');
  });

  await runTest('RES-BT-05', 'audioPlayerController.js não chama stop() em fluxos de pausa ou segundo plano', () => {
    assert.ok(
      !controllerSrc.includes('nativePlugin.stop(') && !controllerSrc.includes('plugin.stop('),
      'audioPlayerController.js não deve chamar stop() no plugin nativo em fluxos de pausa/recuperação'
    );
  });

  console.log(`\nResumo: ${passed} aprovado(s), ${failed} falha(s).`);
  if (failed > 0) process.exit(1);
})();
