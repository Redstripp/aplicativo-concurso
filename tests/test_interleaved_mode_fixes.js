/**
 * tests/test_interleaved_mode_fixes.js
 * ============================================================================
 * TESTES DE REGRESSÃO — MODO INTERCALADO (LOOP DE LACUNAS, BUFFERING E UI)
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');

const ROOT = path.resolve(__dirname, '..');
const SERVICE_PATH = path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java');
const APP_PATH = path.join(ROOT, 'src/ui/app.js');

let passed = 0;
let failed = 0;

async function runTest(code, title, fn) {
  try {
    await fn();
    passed++;
    console.log('[PASS] ' + code + ' — ' + title);
  } catch (err) {
    failed++;
    console.error('[FAIL] ' + code + ' — ' + title);
    console.error('       ', err && err.message ? err.message : err);
  }
}

(async function main() {
  console.log('=== Suíte de Regressão: Modo Intercalado, Loop de Lacunas e Buffering ===');

  const serviceSrc = fs.readFileSync(SERVICE_PATH, 'utf8');
  const appSrc = fs.readFileSync(APP_PATH, 'utf8');

  await runTest('INTL-01', 'Áudio terminado no final exato com lacunas não fica preso no fim ao retornar', () => {
    // Caso A: lacuna no início (ex.: perdeu os primeiros 2.3s -> 97.92% em 110s)
    const audioStartGap = {
      id: 'a1',
      duration: 110,
      status: 'in_progress',
      currentTime: 110,
      listenedIntervals: [[2.3, 110]]
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(audioStartGap), 0, 'Deve voltar para 00:00 quando a lacuna está no início');

    // Caso B: lacuna interna (ex.: ouviu 0..40 e 45..110)
    const audioMidGap = {
      id: 'a2',
      duration: 110,
      status: 'in_progress',
      currentTime: 110,
      listenedIntervals: [[0, 40], [45, 110]]
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(audioMidGap), 38.5, 'Deve voltar para logo antes da primeira lacuna interna');

    // Caso C: pausa normal em 108.5s (não colado no fim) continua preservada sem recuo
    const audioNormalPause = {
      id: 'a3',
      duration: 110,
      status: 'in_progress',
      currentTime: 108.5,
      listenedIntervals: [[0, 108.5]]
    };
    assert.strictEqual(StudyEngine.resolveAudioResumePosition(audioNormalPause), 108.5);
  });

  await runTest('INTL-02', 'StudyAudioMediaService usa fallback seguro 1.05 no primeiro tick após buffering/transição', () => {
    assert.ok(serviceSrc.includes(': 1.05;'), 'Primeiro tick após buffering deve usar fallback 1.05 em vez de 0.5');
    assert.ok(serviceSrc.includes('lastTickWallClockMs = 0L;'), 'Transição de faixa deve reiniciar relógio para primeiro tick seguro');
  });

  await runTest('INTL-03', 'app.js exige prevPos >= 1.5s para evitar aviso falso Interrompido em 00:00', () => {
    assert.ok(appSrc.includes('prevPos >= 1.5'), 'Deve exigir pelo menos 1.5s antes de gravar lastInterruption');
  });

  await runTest('INTL-04', 'app.js diferencia Início da fila intercalada de Fim da fila intercalada', () => {
    assert.ok(
      appSrc.includes("dir > 0 ? 'Fim da fila intercalada.' : 'Início da fila intercalada.'"),
      'skipTrack deve diferenciar início e fim da fila intercalada'
    );
  });

  console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
  if (failed > 0) process.exit(1);
})();
