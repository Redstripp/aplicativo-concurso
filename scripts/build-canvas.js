/**
 * scripts/build-canvas.js
 * Empacotador (Bundler) determinístico que gera o arquivo autocontido `foco_audio_concursos.html`
 * para prévia em Canvas diretamente a partir de `index.html` e dos módulos oficiais em `src/`.
 * Garante 100% de identidade entre o código modular (APK/Android) e a prévia autocontida.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const indexPath = path.join(root, 'index.html');
const outputCanvasPath = '/working_dir/c_08b2da7dd8e77a47/artifacts/file_generation/ttl=63d/output/foco_audio_concursos.html';

let html = fs.readFileSync(indexPath, 'utf-8');

const scriptRegex = /<script\s+src="(src\/[^"]+)"><\/script>/g;
let inlinedCount = 0;

html = html.replace(scriptRegex, (_, relPath) => {
  const fullPath = path.join(root, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Módulo referenciado em index.html não encontrado: ${relPath}`);
  }
  let code = fs.readFileSync(fullPath, 'utf-8');
  code = code.replace("const ZipArchive = require('./zipArchive.js');", "const ZipArchive = root.ZipArchive;");
  code = code.replace("const StudyEngine = require('../core/studyEngine.js');", "const StudyEngine = root.StudyEngine;");
  inlinedCount++;
  return `<script>\n/* === BUNDLED FROM ${relPath} === */\n${code}\n</script>`;
});

fs.writeFileSync(outputCanvasPath, html, 'utf-8');
console.log(`Bundle autocontido gerado a partir de ${inlinedCount} módulos oficiais de src/ -> ${outputCanvasPath}`);
