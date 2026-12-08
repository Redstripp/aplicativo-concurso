/**
 * tests/test_pause_flush_and_gap_locator.js
 * ============================================================================
 * TESTES DE REGRESSÃO — FLUSH NA PAUSA (SEM BURACO DE 0.37s) E LOCALIZADOR DE LACUNA
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StudyEngine = require('../src/core/studyEngine.js');
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function runTest(code, title, fn) {
  try {
    fn();
    passed++;
    console.log('[PASS] ' + code + ' — ' + title);
  } catch (err) {
    failed++;
    console.error('[FAIL] ' + code + ' — ' + title);
    console.error('       ', err && err.message ? err.message : err);
  }
}

console.log('=== Suíte de Regressão: Flush na Pausa e Localizador de Lacuna ===');

runTest('PF-01', 'StudyAudioMediaService faz flush da fração final em onIsPlayingChanged(false) antes de pausar', () => {
  const svc = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioMediaService.java'), 'utf8');
  assert.ok(svc.includes('Flush obrigatório da fração final'), 'Flush na pausa ausente em StudyAudioMediaService.java');
  assert.ok(svc.includes('emitTick(audioId, lastRecordedPositionSec, posSec, rate, flushWall);'), 'Chamada emitTick de flush ausente');
});

runTest('PF-02', 'StudyEngine.getFirstGapInfo localiza lacuna no início, meio e retorna null quando completo ou sem lacuna', () => {
  const gapStart = StudyEngine.getFirstGapInfo({ duration: 100, status: 'in_progress', currentTime: 50, listenedIntervals: [[2.5, 50]] });
  assert.deepStrictEqual(gapStart, { startSec: 0, endSec: 2.5, type: 'start' });

  const gapMid = StudyEngine.getFirstGapInfo({ duration: 1564, status: 'in_progress', currentTime: 1564, listenedIntervals: [[0, 730], [828, 1564]] });
  assert.deepStrictEqual(gapMid, { startSec: 730, endSec: 828, type: 'internal' });

  const noGap = StudyEngine.getFirstGapInfo({ duration: 100, status: 'in_progress', currentTime: 50, listenedIntervals: [[0, 50]] });
  assert.strictEqual(noGap, null);

  const done = StudyEngine.getFirstGapInfo({ duration: 100, status: 'completed', currentTime: 0, listenedIntervals: [[0, 100]] });
  assert.strictEqual(done, null);
});

runTest('PF-03', 'src/ui/app.js exibe exatamente onde está a lacuna com salto em 1 toque', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  assert.ok(appSrc.includes('StudyEngine.getFirstGapInfo(audioObj)'), 'app.js deve consultar getFirstGapInfo');
  assert.ok(appSrc.includes("Lacuna em ' + gStart + ' → ' + gEnd"), 'Aviso visual de coordenadas da lacuna ausente');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
