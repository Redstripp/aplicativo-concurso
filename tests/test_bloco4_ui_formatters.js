/**
 * tests/test_bloco4_ui_formatters.js
 * ============================================================================
 * TESTES UNITÁRIOS — BLOCO 4 (MÓDULO src/ui/uiFormatters.js)
 * ============================================================================
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const UIFormatters = require('../src/ui/uiFormatters.js');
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

console.log('=== Suíte de Regressão: Bloco 4 (Módulo src/ui/uiFormatters.js) ===');

runTest('B4-01', 'formatSecondsMMSS e formatDurationHuman formatam segundos, minutos e horas corretamente', () => {
  assert.strictEqual(UIFormatters.formatSecondsMMSS(0), '00:00');
  assert.strictEqual(UIFormatters.formatSecondsMMSS(65), '01:05');
  assert.strictEqual(UIFormatters.formatSecondsMMSS(3661), '1:01:01');
  assert.strictEqual(UIFormatters.formatDurationHuman(45), '45s');
  assert.strictEqual(UIFormatters.formatDurationHuman(125), '2m 05s');
  assert.strictEqual(UIFormatters.formatDurationHuman(3720), '1h 2m');
});

runTest('B4-02', 'escapeHtml protege contra injeção HTML/XSS e getLocalDateISO gera YYYY-MM-DD', () => {
  assert.strictEqual(UIFormatters.escapeHtml('<script>"x"&\'y\'</script>'), '&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');
  assert.strictEqual(UIFormatters.getLocalDateISO(new Date(2026, 11, 7)), '2026-12-07');
});

runTest('B4-03', 'index.html carrega src/ui/uiFormatters.js antes de src/ui/app.js e app.js delega ao módulo', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'src/ui/app.js'), 'utf8');
  const posFmt = html.indexOf('src/ui/uiFormatters.js');
  const posApp = html.indexOf('src/ui/app.js');
  assert.ok(posFmt > 0 && posApp > posFmt, 'uiFormatters.js deve ser carregado antes de app.js no index.html');
  assert.ok(app.includes('UIFormatters.formatSecondsMMSS'), 'app.js deve delegar para UIFormatters');
});

console.log('\nResumo: ' + passed + ' aprovado(s), ' + failed + ' falha(s).');
if (failed > 0) process.exit(1);
