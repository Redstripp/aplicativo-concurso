/**
 * scripts/prepare-www.js
 * Script multiplataforma (Windows, macOS e Linux) para sincronizar os arquivos web para www/
 * sem depender de comandos Unix (cp, mkdir -p).
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const wwwDir = path.join(root, 'www');

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

fs.mkdirSync(wwwDir, { recursive: true });
['index.html', 'manifest.json', 'sw.js'].forEach(file => {
  const srcPath = path.join(root, file);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(wwwDir, file));
  }
});
copyRecursive(path.join(root, 'src'), path.join(wwwDir, 'src'));
console.log('Diretório www/ sincronizado com sucesso (multiplataforma).');
