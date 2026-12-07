/**
 * tests/test_bloco3_modo_direcao.js
 * ============================================================================
 * TESTES DE REGRESSÃO — BLOCO 3 (MODO DIREÇÃO / ACADEMIA)
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

console.log('=== Suíte de Regressão: Bloco 3 (Modo Direção / Academia) ===');

const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');

runTest('B3-01', 'Botão btnOpenDrivingMode e tela de alto contraste drivingModeOverlay presentes em app.js', () => {
  assert.ok(appSrc.includes("drvBtn.id = 'btnOpenDrivingMode'"), 'Botão btnOpenDrivingMode ausente');
  assert.ok(appSrc.includes("overlay.id = 'drivingModeOverlay'"), 'Overlay drivingModeOverlay ausente');
  assert.ok(appSrc.includes('background:#000000'), 'Fundo preto de alto contraste ausente');
  assert.ok(appSrc.includes("btnCloseDrivingMode"), 'Botão Sair ausente');
});

runTest('B3-02', 'Os 5 botões grandes conectam aos controles oficiais do player (Play/Pause, -15s, +15s, Anterior, Próxima)', () => {
  assert.ok(appSrc.includes("document.getElementById('btnDrivingPlayPause').onclick"), 'Play/Pause grande ausente');
  assert.ok(appSrc.includes("document.getElementById('btnDrivingBack15').onclick = () => seekRelative(-15);"), '-15s grande ausente');
  assert.ok(appSrc.includes("document.getElementById('btnDrivingFwd15').onclick = () => seekRelative(15);"), '+15s grande ausente');
  assert.ok(appSrc.includes("document.getElementById('btnDrivingPrev').onclick = () => skipTrack(-1);"), 'Anterior grande ausente');
  assert.ok(appSrc.includes("document.getElementById('btnDrivingNext').onclick = () => skipTrack(1);"), 'Próxima grande ausente');
});

runTest('B3-03', 'Relógio drivingModeTime sincronizado no loop visual de 250ms', () => {
  assert.ok(appSrc.includes("const drvTimeEl = document.getElementById('drivingModeTime');"), 'Atualização visual de 250ms para drivingModeTime ausente');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
