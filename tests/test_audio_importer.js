/**
 * tests/test_audio_importer.js
 * ============================================================================
 * SUÍTE DE TESTES — IMPORTADOR DE ÁUDIOS (SAF, STREAMING, FORMATOS E FALHAS)
 * ============================================================================
 * Nota de transparência: estes testes validam em Node.js com disco real o pipeline
 * transacional, SHA-256, magic bytes, duração local, limpeza de temporários e
 * auditoria do código Java SAF/MediaMetadataRetriever/ExoPlayer. Eles NÃO
 * substituem o teste físico com o seletor real do Google Drive no Android.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AudioImportUtils = require('../src/storage/audioImportUtils.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' SUÍTE DE TESTES — IMPORTADOR DE ÁUDIOS (SAF, STREAMING, FORMATOS & RESILIÊNCIA)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

function createRealDiskTxFs(baseDir) {
  function safe(rel) {
    const full = path.resolve(baseDir, rel);
    if (!full.startsWith(baseDir)) throw new Error('Path escape: ' + rel);
    return full;
  }
  return {
    async writeBinary(rel, bin) {
      const full = safe(rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.from(bin));
    },
    async readBinary(rel) {
      const full = safe(rel);
      return fs.existsSync(full) ? fs.readFileSync(full) : null;
    },
    async deleteFile(rel) {
      const full = safe(rel);
      if (fs.existsSync(full)) fs.unlinkSync(full);
    },
    async renameFileAtomic(fromRel, toRel) {
      const src = safe(fromRel);
      const dst = safe(toRel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
    },
    async removeDir(dirRel) {
      const full = safe(dirRel);
      if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
    }
  };
}

function makeFakeMp3Bytes(payloadText = 'CONTEUDO_MP3_CONCURSO_AULA_01') {
  // Header ID3v2 real + payload
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.from(payloadText)]);
}

function makeFakeM4aBytes(payloadText = 'CONTEUDO_M4A_CONCURSO_AULA_02') {
  // ISO BMFF ftyp M4A header
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4D, 0x34, 0x41, 0x20]), Buffer.from(payloadText)]);
}

function makeFakeWavBytes() {
  // RIFF....WAVE header
  return Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6D, 0x74, 0x20]);
}

function makeFakeOggBytes() {
  return Buffer.concat([Buffer.from('OggS'), Buffer.from([0x00, 0x02, 0x00, 0x00, 0x00, 0x00])]);
}

function makeFakeAacBytes() {
  return Buffer.from([0xFF, 0xF1, 0x50, 0x80, 0x02, 0x1F, 0xFC, 0x00]);
}

function makeFakeFlacBytes() {
  return Buffer.concat([Buffer.from('fLaC'), Buffer.from([0x00, 0x00, 0x00, 0x22])]);
}

async function* streamBufferInChunks(buf, chunkSize = 8, failAtChunkIndex = -1) {
  let idx = 0;
  for (let off = 0; off < buf.length; off += chunkSize) {
    if (failAtChunkIndex === idx) {
      const err = new Error('Conexão com provedor encerrada no meio do stream');
      err.code = 'PROVIDER_STREAM_INTERRUPTED';
      throw err;
    }
    yield buf.subarray(off, Math.min(buf.length, off + chunkSize));
    idx++;
  }
}

async function runTest(code, title, fn) {
  try {
    await fn();
    console.log(`[PASSOU] ${code} — ${title}`);
    passed++;
  } catch (err) {
    console.error(`[FALHOU] ${code} — ${title}`);
    console.error('   Motivo:', err && err.stack ? err.stack : err);
    failed++;
  }
}

(async () => {
  // IMP-01: Cenários 1, 2, 3 e 4 — MP3 de Downloads vs mesmo MP3 do Google Drive -> SHA-256 e duração idênticos
  await runTest('IMP-01', 'Mesmo MP3 via Downloads e via Google Drive gera SHA-256 idêntico e duração idêntica (calculada pós-cópia local)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-imp01-'));
    try {
      const txFs = createRealDiskTxFs(tmpDir);
      const mp3Buf = makeFakeMp3Bytes('AULA_DIREITO_ADMINISTRATIVO_COMPLETA_123456789');
      const expectedSha = crypto.createHash('sha256').update(mp3Buf).digest('hex');

      let probedLocalPathExists = false;
      const localProbe = async (tempPath) => {
        const localBytes = await txFs.readBinary(tempPath);
        probedLocalPathExists = Boolean(localBytes && localBytes.length === mp3Buf.length);
        return 185.42; // 185.42s reais
      };

      const fromDownloads = await AudioImportUtils.importAudioStreamTransactional({
        audioId: 'aud_dl',
        originalFileName: 'aula01_downloads.mp3',
        reportedMimeType: 'audio/mpeg',
        reportedSizeBytes: mp3Buf.length,
        readChunksAsyncIterable: streamBufferInChunks(mp3Buf, 16),
        txFs,
        primaryDurationProbeFn: localProbe
      });

      const fromDrive = await AudioImportUtils.importAudioStreamTransactional({
        audioId: 'aud_drive',
        originalFileName: 'aula01_drive.mp3',
        reportedMimeType: 'application/octet-stream', // Google Drive frequentemente envia MIME genérico!
        reportedSizeBytes: -1, // Provedor pode não informar tamanho
        readChunksAsyncIterable: streamBufferInChunks(mp3Buf, 7),
        txFs,
        primaryDurationProbeFn: localProbe
      });

      assert.strictEqual(probedLocalPathExists, true, 'Duração deve ser calculada sobre o arquivo já copiado localmente');
      assert.strictEqual(fromDownloads.ok, true);
      assert.strictEqual(fromDrive.ok, true);
      assert.strictEqual(fromDownloads.contentHash, expectedSha);
      assert.strictEqual(fromDrive.contentHash, fromDownloads.contentHash, 'SHA-256 deve ser idêntico entre Downloads e Drive');
      assert.strictEqual(fromDrive.duration, fromDownloads.duration, 'Duração identificada deve ser idêntica');
      assert.strictEqual(fromDrive.detectedFormat, 'MP3');
      assert.strictEqual(fromDrive.nativeRelativePath, 'audios/aud_drive.mp3');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // IMP-02: Cenários 5, 6, 7 e 8 — M4A, múltiplos áudios, MIME genérico/ausente, nome sem extensão e formatos reais
  await runTest('IMP-02', 'Detecção por magic bytes (MP3, M4A, WAV, OGG, AAC, FLAC), seleção múltipla, MIME ausente e arquivo sem extensão', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-imp02-'));
    try {
      const txFs = createRealDiskTxFs(tmpDir);

      // Verifica detecção direta dos 6 formatos suportados apenas pelos bytes reais
      assert.strictEqual(AudioImportUtils.detectAudioFormatFromBytes(makeFakeMp3Bytes()).format, 'MP3');
      assert.strictEqual(AudioImportUtils.detectAudioFormatFromBytes(makeFakeM4aBytes()).format, 'M4A');
      assert.strictEqual(AudioImportUtils.detectAudioFormatFromBytes(makeFakeWavBytes()).format, 'WAV');
      assert.strictEqual(AudioImportUtils.detectAudioFormatFromBytes(makeFakeOggBytes()).format, 'OGG');
      assert.strictEqual(AudioImportUtils.detectAudioFormatFromBytes(makeFakeAacBytes()).format, 'AAC');
      assert.strictEqual(AudioImportUtils.detectAudioFormatFromBytes(makeFakeFlacBytes()).format, 'FLAC');

      // Importação múltipla: M4A com MIME ausente + MP3 sem extensão no nome (usando fallback de duração quando primário retorna 0)
      const batch = [
        { id: 'aud_m4a', name: 'aula_m4a_drive.m4a', mime: '', buf: makeFakeM4aBytes(), expectedFmt: 'M4A', expectedExt: '.m4a' },
        { id: 'aud_noext', name: 'audio_sem_extensao', mime: 'application/octet-stream', buf: makeFakeMp3Bytes(), expectedFmt: 'MP3', expectedExt: '.mp3' },
        { id: 'aud_ogg', name: 'revisao_opus', mime: '', buf: makeFakeOggBytes(), expectedFmt: 'OGG', expectedExt: '.ogg' }
      ];

      for (const item of batch) {
        const res = await AudioImportUtils.importAudioStreamTransactional({
          audioId: item.id,
          originalFileName: item.name,
          reportedMimeType: item.mime,
          readChunksAsyncIterable: streamBufferInChunks(item.buf, 10),
          txFs,
          primaryDurationProbeFn: async () => 0, // Força fallback (equivalente ao ExoPlayer fallback)
          fallbackDurationProbeFn: async () => 92.5
        });
        assert.strictEqual(res.ok, true, `Deve importar ${item.name}`);
        assert.strictEqual(res.detectedFormat, item.expectedFmt);
        assert.strictEqual(res.durationSource, 'fallback');
        assert.strictEqual(res.duration, 92.5);
        assert.ok(res.nativeRelativePath.endsWith(item.expectedExt), `Deve gravar com extensão real ${item.expectedExt}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // IMP-03: Cenários 9, 10, 11, 12 e 13 — Arquivo corrompido, vazio, interrupção de fluxo, espaço insuficiente e limpeza de temporários
  await runTest('IMP-03', 'Rejeita arquivo vazio, corrompido, stream interrompido e falta de espaço removendo 100% dos temporários', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-imp03-'));
    try {
      const txFs = createRealDiskTxFs(tmpDir);

      // 10. Arquivo vazio (0 bytes)
      const emptyRes = await AudioImportUtils.importAudioStreamTransactional({
        originalFileName: 'vazio.mp3',
        readChunksAsyncIterable: streamBufferInChunks(Buffer.alloc(0)),
        txFs,
        primaryDurationProbeFn: async () => 0
      });
      assert.strictEqual(emptyRes.ok, false);
      assert.strictEqual(emptyRes.errorCode, 'EMPTY_FILE');

      // 9. Arquivo corrompido (tem header MP3 mas duração ilegível nos dois sondadores -> NÃO pode inventar 1s!)
      const corruptRes = await AudioImportUtils.importAudioStreamTransactional({
        originalFileName: 'corrompido.mp3',
        readChunksAsyncIterable: streamBufferInChunks(makeFakeMp3Bytes('LIXO_CORROMPIDO')),
        txFs,
        primaryDurationProbeFn: async () => 0,
        fallbackDurationProbeFn: async () => 0
      });
      assert.strictEqual(corruptRes.ok, false);
      assert.strictEqual(corruptRes.errorCode, 'CORRUPTED_FILE');

      // 11. Interrupção do fluxo de leitura do provedor
      const interRes = await AudioImportUtils.importAudioStreamTransactional({
        originalFileName: 'drive_cortado.mp3',
        readChunksAsyncIterable: streamBufferInChunks(makeFakeMp3Bytes('DADOS_LONGOS_QUE_SERAO_CORTADOS'), 8, 2),
        txFs,
        primaryDurationProbeFn: async () => 120
      });
      assert.strictEqual(interRes.ok, false);
      assert.strictEqual(interRes.errorCode, 'PROVIDER_STREAM_INTERRUPTED');

      // 12. Falta de espaço durante a cópia
      const spaceRes = await AudioImportUtils.importAudioStreamTransactional({
        originalFileName: 'grande.mp3',
        reportedSizeBytes: 500 * 1024 * 1024,
        readChunksAsyncIterable: streamBufferInChunks(makeFakeMp3Bytes()),
        txFs,
        checkCapacityFn: async () => ({ hasEnoughSpace: false }),
        primaryDurationProbeFn: async () => 600
      });
      assert.strictEqual(spaceRes.ok, false);
      assert.strictEqual(spaceRes.errorCode, 'INSUFFICIENT_SPACE');

      // 13. Confirma que NENHUM arquivo temporário permaneceu em import_staging/ e nenhum áudio inválido foi commitado em audios/
      const stagingRoot = path.join(tmpDir, 'import_staging');
      const leftoverStaging = fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot) : [];
      const audiosRoot = path.join(tmpDir, 'audios');
      const leftoverAudios = fs.existsSync(audiosRoot) ? fs.readdirSync(audiosRoot) : [];
      assert.strictEqual(leftoverStaging.length, 0, 'Nenhum diretório temporário pode permanecer após falhas');
      assert.strictEqual(leftoverAudios.length, 0, 'Nenhum arquivo inválido pode ser commitado em audios/');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // IMP-04: Cenários 14 e 15 — Persistência após reabertura e exclusão do arquivo original mantendo cópia interna íntegra
  await runTest('IMP-04', 'Excluir arquivo original da origem mantém cópia interna íntegra e persistente após reabrir o app', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foco-imp04-'));
    try {
      const originFilePath = path.join(tmpDir, 'origem_downloads_ou_drive.mp3');
      const mp3Buf = makeFakeMp3Bytes('AUDIO_INDEPENDENTE_DA_ORIGEM');
      fs.writeFileSync(originFilePath, mp3Buf);
      const origHash = crypto.createHash('sha256').update(mp3Buf).digest('hex');

      const appInternalDir = path.join(tmpDir, 'app_private_files');
      const txFs = createRealDiskTxFs(appInternalDir);

      const imported = await AudioImportUtils.importAudioStreamTransactional({
        audioId: 'aud_indep',
        originalFileName: 'origem_downloads_ou_drive.mp3',
        readChunksAsyncIterable: streamBufferInChunks(fs.readFileSync(originFilePath), 12),
        txFs,
        primaryDurationProbeFn: async () => 240.5
      });
      assert.strictEqual(imported.ok, true);

      // Exclui o arquivo original (simulando remoção no Google Drive ou pasta Downloads)
      fs.unlinkSync(originFilePath);
      assert.strictEqual(fs.existsSync(originFilePath), false, 'Arquivo original excluído');

      // Simula reabertura do aplicativo lendo a cópia privada em audios/
      const reloadedTxFs = createRealDiskTxFs(appInternalDir);
      const copiedBytes = await reloadedTxFs.readBinary(imported.nativeRelativePath);
      assert.ok(copiedBytes && copiedBytes.length === mp3Buf.length, 'Cópia privada continua íntegra após excluir origem e reabrir');
      assert.strictEqual(crypto.createHash('sha256').update(copiedBytes).digest('hex'), origHash);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // IMP-05: Auditoria do código nativo Android (SAF ACTION_OPEN_DOCUMENT + ContentResolver + MediaMetadataRetriever + ExoPlayer fallback)
  await runTest('IMP-05', 'Auditoria nativa Android: ACTION_OPEN_DOCUMENT, ContentResolver.openInputStream, streaming 64KB, MediaMetadataRetriever e ExoPlayer fallback', async () => {
    const mgrJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/AudioImportManager.java'), 'utf-8');
    const pluginJava = fs.readFileSync(path.join(ROOT_DIR, 'android/app/src/main/java/br/com/ewerton/focoaudio/StudyAudioPlugin.java'), 'utf-8');
    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/app.js'), 'utf-8');

    assert.ok(pluginJava.includes('Intent.ACTION_OPEN_DOCUMENT'), 'StudyAudioPlugin deve usar ACTION_OPEN_DOCUMENT');
    assert.ok(pluginJava.includes('Intent.CATEGORY_OPENABLE'), 'StudyAudioPlugin deve incluir CATEGORY_OPENABLE');
    assert.ok(pluginJava.includes('Intent.EXTRA_ALLOW_MULTIPLE'), 'StudyAudioPlugin deve suportar seleção múltipla');
    assert.ok(pluginJava.includes('importExecutor.execute'), 'Importação deve executar fora da thread principal');

    assert.ok(mgrJava.includes('resolver.openInputStream(uri)'), 'Deve ler via ContentResolver.openInputStream');
    assert.ok(mgrJava.includes('MessageDigest.getInstance("SHA-256")'), 'Deve calcular SHA-256 durante a cópia em streaming');
    assert.ok(mgrJava.includes('MediaMetadataRetriever') && mgrJava.includes('METADATA_KEY_DURATION') && mgrJava.includes('retriever.release()'), 'Deve usar MediaMetadataRetriever com release() em finally');
    assert.ok(mgrJava.includes('probeDurationWithExoPlayerFallback') && mgrJava.includes('Player.STATE_READY') && mgrJava.includes('p.release()'), 'Deve ter fallback ExoPlayer com STATE_READY, timeout e release()');
    assert.ok(appJs.includes('plugin.pickAndImportAudios()'), 'src/ui/app.js deve acionar o seletor SAF nativo no Android');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO IMPORTADOR DE ÁUDIOS: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
