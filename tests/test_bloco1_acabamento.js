/**
 * tests/test_bloco1_acabamento.js
 * ============================================================================
 * TESTES DE REGRESSÃO — BLOCO 1 (ACABAMENTO, ÍCONE OFICIAL E SLIDER FLUIDO)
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

console.log('=== Suíte de Regressão: Bloco 1 (Acabamento e Limpeza) ===');

runTest('B1-01', 'capacitor.config.json sem bundledWebRuntime obsoleto e com smallIcon ic_stat_foco_audio', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(cfg, 'bundledWebRuntime'), false, 'bundledWebRuntime obsoleto deve ser removido');
  assert.strictEqual(cfg.plugins && cfg.plugins.LocalNotifications && cfg.plugins.LocalNotifications.smallIcon, 'ic_stat_foco_audio');
});

runTest('B1-02', 'Ícone vetorial oficial ic_stat_foco_audio.xml existe em res/drawable', () => {
  const iconFile = path.join(ROOT, 'android/app/src/main/res/drawable/ic_stat_foco_audio.xml');
  assert.ok(fs.existsSync(iconFile), 'ic_stat_foco_audio.xml não encontrado');
  const xml = fs.readFileSync(iconFile, 'utf8');
  assert.ok(xml.includes('<vector') && xml.includes('<path'), 'XML de ícone vetorial inválido');
});

runTest('B1-03', 'src/ui/app.js atualiza o ID real fullPlayerSeekSlider no loop visual de 250ms', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(htmlSrc.includes('id="fullPlayerSeekSlider"'), 'index.html deve conter fullPlayerSeekSlider');
  assert.ok(appSrc.includes("document.getElementById('fullPlayerSeekSlider')"), 'app.js deve atualizar fullPlayerSeekSlider');
});

runTest('B1-04', 'Arquivos de auditoria organizados na pasta docs/', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/AUDITORIA_BLOCO_1.txt')), 'docs/AUDITORIA_BLOCO_1.txt ausente');
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/AUDITORIA_BLOCO_2.txt')), 'docs/AUDITORIA_BLOCO_2.txt ausente');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
