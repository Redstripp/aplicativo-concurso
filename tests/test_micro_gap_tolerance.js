/**
 * tests/test_micro_gap_tolerance.js
 * ============================================================================
 * TESTES DE REGRESSÃO — MICRO-JITTER (<= 0.22s) VS LACUNA REAL (>= 0.5s / 1s)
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

console.log('=== Suíte de Regressão: Tolerância de Micro-Jitter (0.35s) e Slider Fluido ===');

runTest('MG-01', 'Micro-jitter de 0.17s em aula de 28:07 (99.99%) cola em 1 bloco contínuo e conclui naturalmente', () => {
  const res = StudyEngine.evaluateAudioCompletion({
    duration: 1687,
    currentTime: 1687,
    listenedIntervals: [[0, 1048.0], [1048.17, 1687.0]],
    reachedNaturalEnd: true
  });
  assert.strictEqual(StudyEngine.mergeIntervals([[0, 1048.0], [1048.17, 1687.0]]).length, 1, 'Micro-jitter de 0.17s deve colar em 1 único bloco');
  assert.strictEqual(res.isCompleted, true, 'Aula ouvida integralmente deve concluir naturalmente');
  assert.strictEqual(res.status, 'completed');
});

runTest('MG-02', 'Lacuna real de 1.0s ou 0.5s no meio do áudio permanece separada e impede conclusão falsa', () => {
  const res1s = StudyEngine.evaluateAudioCompletion({
    duration: 1687,
    currentTime: 1687,
    listenedIntervals: [[0, 1048.0], [1049.0, 1687.0]],
    reachedNaturalEnd: true
  });
  assert.strictEqual(StudyEngine.mergeIntervals([[0, 1048.0], [1049.0, 1687.0]]).length, 2, 'Salto real de 1s deve permanecer como lacuna');
  assert.strictEqual(res1s.isCompleted, false, 'Salto real de 1s deve impedir conclusão');

  const resHalf = StudyEngine.evaluateAudioCompletion({
    duration: 1687,
    currentTime: 1687,
    listenedIntervals: [[0, 1048.0], [1048.5, 1687.0]],
    reachedNaturalEnd: true
  });
  assert.strictEqual(StudyEngine.mergeIntervals([[0, 1048.0], [1048.5, 1687.0]]).length, 2, 'Salto de 0.5s (> 0.35s) deve permanecer como lacuna');
  assert.strictEqual(resHalf.isCompleted, false);
});

runTest('MG-03', 'src/ui/app.js usa fullPlayerSeekSlider dentro do loop visual de 250ms', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  assert.ok(!appSrc.includes("getElementById('fullPlayerSeekBar')"), 'Referência antiga fullPlayerSeekBar deve ser substituída');
  assert.ok(appSrc.includes("sliderEl.value = String(visualCur);"), 'Loop visual deve atualizar fullPlayerSeekSlider');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
