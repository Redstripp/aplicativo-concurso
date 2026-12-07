/**
 * tests/test_bloco2_filtro_interrompidas.js
 * ============================================================================
 * TESTES DE REGRESSÃO — BLOCO 2 (FILTRO RÁPIDO INTERROMPIDAS / COM LACUNAS)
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

console.log('=== Suíte de Regressão: Bloco 2 (Filtro Rápido Interrompidas / com Lacunas) ===');

runTest('B2-01', 'getInterruptedOrGappedAudios lista apenas aulas não concluídas com interrupção ou lacuna interna', () => {
  const state = {
    subjects: [{ id: 's1', name: 'Português' }, { id: 's2', name: 'Matemática' }],
    audios: [
      { id: 'a_ok', subjectId: 's1', customName: 'Concluída', duration: 100, status: 'completed', currentTime: 0, listenedIntervals: [[0, 100]] },
      { id: 'a_pend', subjectId: 's1', customName: 'Nunca ouvida', duration: 100, status: 'pending', currentTime: 0, listenedIntervals: [] },
      { id: 'a_intr', subjectId: 's1', customName: 'Interrompida', duration: 100, status: 'in_progress', currentTime: 45, listenedIntervals: [[0, 45]], lastInterruption: { stoppedAtSec: 45, continuousUntilSec: 45, reason: 'manual_skip_app' } },
      { id: 'a_gap', subjectId: 's2', customName: 'Com Lacuna', duration: 100, status: 'in_progress', currentTime: 80, listenedIntervals: [[0, 30], [50, 80]] }
    ]
  };
  const found = StudyEngine.getInterruptedOrGappedAudios(state);
  assert.strictEqual(found.length, 2, 'Deve listar exatamente as 2 aulas (interrompida e com lacuna)');
  assert.strictEqual(found[0].audio.id, 'a_intr');
  assert.strictEqual(found[0].hasInterruption, true);
  assert.strictEqual(found[0].subjectName, 'Português');
  assert.strictEqual(found[1].audio.id, 'a_gap');
  assert.strictEqual(found[1].hasGaps, true);
  assert.strictEqual(found[1].subjectName, 'Matemática');
});

runTest('B2-02', 'app.js renderiza painel expansível libraryInterruptedPanel com botão Retomar', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  assert.ok(appSrc.includes('libraryInterruptedPanel'), 'Painel libraryInterruptedPanel deve existir em app.js');
  assert.ok(appSrc.includes('StudyEngine.getInterruptedOrGappedAudios(appState)'), 'Deve consultar StudyEngine.getInterruptedOrGappedAudios');
  assert.ok(appSrc.includes('data-resume-interrupted-id'), 'Botão Retomar em 1 toque deve existir');
});

runTest('B2-03', 'Compatibilidade com backups antigos sem lastInterruption', () => {
  const legacyState = {
    subjects: [{ id: 's1', name: 'Direito' }],
    audios: [{ id: 'a_leg', subjectId: 's1', customName: 'Legado', duration: 120, status: 'in_progress', currentTime: 40, listenedIntervals: [[0, 40]] }]
  };
  const found = StudyEngine.getInterruptedOrGappedAudios(legacyState);
  assert.strictEqual(found.length, 0, 'Aula normal em andamento sem lacuna nem lastInterruption não gera alerta');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
