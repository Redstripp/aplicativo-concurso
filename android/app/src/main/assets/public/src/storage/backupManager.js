/**
 * src/storage/backupManager.js
 * ============================================================================
 * MÓDULO 2 (PARTE B) — BACKUP ESTRITO E RESTAURAÇÃO TRANSACIONAL COM ROLLBACK FÍSICO
 * ============================================================================
 * Regras rigorosas de integridade (Etapa 1):
 * 1. Exportação: Todo áudio cadastrado em state.audios DEVE possuir matéria válida,
 *    caminho único/seguro e binário não-vazio. Se qualquer arquivo estiver ausente,
 *    vazio, ilegível ou inconsistente, a exportação é abortada listando os problemas.
 * 2. Validação 1-para-1: Verifica IDs duplicados (matérias e áudios), subjectId órfão,
 *    correspondência exata entre state.audios, audioFilesManifest e entradas do ZIP/JSON,
 *    caminhos duplicados, tamanho, bloqueio de path traversal (../, \, /) e CRC-32.
 * 3. Rollback integral de binários físicos: Captura cópia de segurança dos binários
 *    anteriores e usa staging temporário + journal em disco antes do commit final;
 *    se falhar em qualquer etapa da restauração, restaura fisicamente metadados e
 *    conteúdo binário exato anterior (sem ocultar falhas de rollback).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const ZipArchive = require('./zipArchive.js');
    module.exports = factory(ZipArchive);
  } else {
    root.BackupManager = factory(root.ZipArchive);
  }
})(typeof self !== 'undefined' ? self : this, function (ZipArchive) {
  'use strict';

  const RESTORE_JOURNAL_PATH = 'restore_tx/restore_journal.json';
  const RESTORE_STAGING_ROOT = 'restore_staging';
  const RESTORE_BACKUP_ROOT = 'restore_backup';

  const SAFE_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
  const SAFE_AUDIO_PATH_REGEX = /^audios\/[A-Za-z0-9._-]{1,160}\.(mp3|m4a|aac|wav|ogg|flac|webm|opus)$/i;
  const SAFE_HEX_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  const SAFE_IMAGE_DATA_URL_REGEX = /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const ALLOWED_DIFFICULTIES = new Set(['', 'normal', 'critico', 'atencao', 'dominado']);
  const ALLOWED_THEMES = new Set(['dark', 'light']);

  function validateSafeId(id, label = 'ID') {
    if (typeof id !== 'string') {
      return { valid: false, reason: `${label} deve ser texto válido.` };
    }
    const trimmed = id.trim();
    if (!SAFE_ID_REGEX.test(trimmed) || trimmed === '.' || trimmed === '..' || FORBIDDEN_KEYS.has(trimmed)) {
      return { valid: false, reason: `${label} inseguro ou inválido: "${id}"` };
    }
    return { valid: true, normalized: trimmed };
  }

  function assertNoPrototypePollution(obj, depth = 0) {
    if (depth > 20 || obj === null || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) assertNoPrototypePollution(obj[i], depth + 1);
      return;
    }
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Chave proibida detectada no esquema do backup: "${key}"`);
      }
      assertNoPrototypePollution(obj[key], depth + 1);
    }
  }

  function validateSafeAudioRelativePath(relPath) {
    const p = String(relPath || '').trim();
    if (!p) return { valid: false, reason: 'Caminho de arquivo vazio.' };
    if (p.includes('..') || p.includes('\\') || p.startsWith('/') || p.includes('\0')) {
      return { valid: false, reason: `Caminho inseguro (path traversal detectado): "${p}"` };
    }
    if (!p.startsWith('audios/') || p.length <= 'audios/'.length) {
      return { valid: false, reason: `Caminho fora da pasta permitida audios/: "${p}"` };
    }
    if (!SAFE_AUDIO_PATH_REGEX.test(p)) {
      return { valid: false, reason: `Caminho ou extensão de áudio inválida/insegura: "${p}"` };
    }
    return { valid: true, normalized: p };
  }

  function validateSafeCoverImage(coverImage, contextLabel) {
    if (coverImage === null || coverImage === undefined || coverImage === '') return;
    if (typeof coverImage !== 'string' || !SAFE_IMAGE_DATA_URL_REGEX.test(coverImage.trim())) {
      throw new Error(`Imagem de capa inválida ou insegura em ${contextLabel}.`);
    }
  }

  async function toUint8Array(blobOrBuffer) {
    if (!blobOrBuffer) return new Uint8Array(0);
    if (blobOrBuffer instanceof Uint8Array) return blobOrBuffer;
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(blobOrBuffer)) {
      return new Uint8Array(blobOrBuffer.buffer, blobOrBuffer.byteOffset, blobOrBuffer.byteLength);
    }
    if (blobOrBuffer instanceof ArrayBuffer) return new Uint8Array(blobOrBuffer);
    if (typeof blobOrBuffer.arrayBuffer === 'function') {
      return new Uint8Array(await blobOrBuffer.arrayBuffer());
    }
    throw new Error('Tipo binário não suportado para empacotamento.');
  }

  function bytesToBinaryObject(bytes, mimeType = 'audio/mpeg') {
    if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
      return Buffer.from(bytes);
    }
    if (typeof Blob !== 'undefined') {
      return new Blob([bytes], { type: mimeType });
    }
    return bytes;
  }

  function base64ToUint8Array(base64Str) {
    const clean = String(base64Str || '').includes(',') ? String(base64Str).split(',')[1] : String(base64Str || '');
    if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
      return new Uint8Array(Buffer.from(clean, 'base64'));
    }
    const bstr = atob(clean);
    const out = new Uint8Array(bstr.length);
    for (let i = 0; i < bstr.length; i++) out[i] = bstr.charCodeAt(i);
    return out;
  }

  function validateStateIntegrity(state, contextLabel = 'estado') {
    if (!state || typeof state !== 'object' || Array.isArray(state) || !Array.isArray(state.subjects) || !Array.isArray(state.audios)) {
      throw new Error(`Estrutura inválida de ${contextLabel}.`);
    }
    assertNoPrototypePollution(state);

    const seenSubjectIds = new Set();
    for (const s of state.subjects) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        throw new Error(`Registro de matéria inválido no ${contextLabel}.`);
      }
      const idCheck = validateSafeId(s.id, 'ID de matéria');
      if (!idCheck.valid) {
        throw new Error(`${idCheck.reason} (${contextLabel})`);
      }
      if (seenSubjectIds.has(s.id)) {
        throw new Error(`ID de matéria duplicado no ${contextLabel}: "${s.id}"`);
      }
      if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 200) {
        throw new Error(`Nome de matéria inválido no ${contextLabel} para "${s.id}".`);
      }
      if (s.color !== undefined && s.color !== null && s.color !== '') {
        if (typeof s.color !== 'string' || !SAFE_HEX_COLOR_REGEX.test(s.color.trim())) {
          throw new Error(`Cor inválida para matéria "${s.id}" no ${contextLabel}: "${s.color}"`);
        }
      }
      validateSafeCoverImage(s.coverImage, `matéria "${s.id}" (${contextLabel})`);
      if (s.currentCycleNumber !== undefined && (!Number.isFinite(Number(s.currentCycleNumber)) || Number(s.currentCycleNumber) < 1)) {
        throw new Error(`Número de ciclo inválido para matéria "${s.id}" no ${contextLabel}.`);
      }
      seenSubjectIds.add(s.id);
    }

    const seenAudioIds = new Set();
    for (const a of state.audios) {
      if (!a || typeof a !== 'object' || Array.isArray(a)) {
        throw new Error(`Registro de áudio inválido no ${contextLabel}.`);
      }
      const idCheck = validateSafeId(a.id, 'ID de áudio');
      if (!idCheck.valid) {
        throw new Error(`${idCheck.reason} (${contextLabel})`);
      }
      if (seenAudioIds.has(a.id)) {
        throw new Error(`ID de áudio duplicado no ${contextLabel}: "${a.id}"`);
      }
      if (a.subjectId !== undefined && a.subjectId !== null && a.subjectId !== '') {
        const subIdCheck = validateSafeId(a.subjectId, 'subjectId do áudio');
        if (!subIdCheck.valid) {
          throw new Error(`${subIdCheck.reason} (${contextLabel})`);
        }
        if (!seenSubjectIds.has(a.subjectId)) {
          throw new Error(`Áudio "${a.id}" referencia matéria inexistente ("${a.subjectId}") no ${contextLabel}.`);
        }
      }
      if (a.nativeRelativePath !== undefined && a.nativeRelativePath !== null && a.nativeRelativePath !== '') {
        const pCheck = validateSafeAudioRelativePath(a.nativeRelativePath);
        if (!pCheck.valid) {
          throw new Error(`Caminho inválido no áudio "${a.id}" (${contextLabel}): ${pCheck.reason}`);
        }
      }
      validateSafeCoverImage(a.coverImage, `áudio "${a.id}" (${contextLabel})`);
      if (a.duration !== undefined && (!Number.isFinite(Number(a.duration)) || Number(a.duration) < 0)) {
        throw new Error(`Duração inválida no áudio "${a.id}" (${contextLabel}).`);
      }
      if (a.currentTime !== undefined && (!Number.isFinite(Number(a.currentTime)) || Number(a.currentTime) < 0)) {
        throw new Error(`Posição atual inválida no áudio "${a.id}" (${contextLabel}).`);
      }
      if (a.difficulty !== undefined && a.difficulty !== null && !ALLOWED_DIFFICULTIES.has(String(a.difficulty))) {
        throw new Error(`Prioridade/dificuldade inválida no áudio "${a.id}" (${contextLabel}): "${a.difficulty}"`);
      }
      if (a.listenedIntervals !== undefined) {
        if (!Array.isArray(a.listenedIntervals)) {
          throw new Error(`listenedIntervals inválido no áudio "${a.id}" (${contextLabel}).`);
        }
        for (const iv of a.listenedIntervals) {
          if (!Array.isArray(iv) || iv.length !== 2 || !Number.isFinite(Number(iv[0])) || !Number.isFinite(Number(iv[1])) || Number(iv[0]) < 0 || Number(iv[1]) < Number(iv[0])) {
            throw new Error(`Intervalo escutado inválido no áudio "${a.id}" (${contextLabel}).`);
          }
        }
      }
      if (a.bookmarks !== undefined) {
        if (!Array.isArray(a.bookmarks)) {
          throw new Error(`bookmarks inválido no áudio "${a.id}" (${contextLabel}).`);
        }
        for (const bm of a.bookmarks) {
          if (!bm || typeof bm !== 'object' || Array.isArray(bm)) {
            throw new Error(`Marcador inválido no áudio "${a.id}" (${contextLabel}).`);
          }
          if (bm.id !== undefined) {
            const bmIdCheck = validateSafeId(String(bm.id), 'ID de marcador');
            if (!bmIdCheck.valid) throw new Error(`${bmIdCheck.reason} (${contextLabel})`);
          }
          if (!Number.isFinite(Number(bm.timeSec)) || Number(bm.timeSec) < 0) {
            throw new Error(`Tempo de marcador inválido no áudio "${a.id}" (${contextLabel}).`);
          }
        }
      }
      seenAudioIds.add(a.id);
    }

    if (state.weeklySchedule !== undefined && state.weeklySchedule !== null) {
      if (typeof state.weeklySchedule !== 'object' || Array.isArray(state.weeklySchedule)) {
        throw new Error(`weeklySchedule inválido no ${contextLabel}.`);
      }
      for (const dayKey of Object.keys(state.weeklySchedule)) {
        if (!/^[0-6]$/.test(dayKey)) {
          throw new Error(`Dia da semana inválido em weeklySchedule ("${dayKey}") no ${contextLabel}.`);
        }
        const dayArr = state.weeklySchedule[dayKey];
        if (!Array.isArray(dayArr)) {
          throw new Error(`Lista de matérias inválida no dia "${dayKey}" de weeklySchedule (${contextLabel}).`);
        }
        for (const sid of dayArr) {
          const sidCheck = validateSafeId(sid, 'ID de matéria em weeklySchedule');
          if (!sidCheck.valid) throw new Error(`${sidCheck.reason} (${contextLabel})`);
        }
      }
    }

    if (state.settings !== undefined && state.settings !== null) {
      if (typeof state.settings !== 'object' || Array.isArray(state.settings)) {
        throw new Error(`settings inválido no ${contextLabel}.`);
      }
      if (state.settings.theme !== undefined && !ALLOWED_THEMES.has(String(state.settings.theme))) {
        throw new Error(`Tema inválido em settings ("${state.settings.theme}") no ${contextLabel}.`);
      }
      if (state.settings.playbackRate !== undefined) {
        const r = Number(state.settings.playbackRate);
        if (!Number.isFinite(r) || r < 0.5 || r > 3) {
          throw new Error(`Velocidade de reprodução inválida em settings no ${contextLabel}.`);
        }
      }
    }

    if (state.cycleHistory !== undefined && !Array.isArray(state.cycleHistory)) {
      throw new Error(`cycleHistory inválido no ${contextLabel}.`);
    }
    if (state.studyLogs !== undefined && !Array.isArray(state.studyLogs)) {
      throw new Error(`studyLogs inválido no ${contextLabel}.`);
    }
    if (state.playbackState !== undefined && (typeof state.playbackState !== 'object' || state.playbackState === null || Array.isArray(state.playbackState))) {
      throw new Error(`playbackState inválido no ${contextLabel}.`);
    }

    return { seenSubjectIds, seenAudioIds };
  }

  async function invokeStageHook(onStageHook, stage, ctx) {
    if (typeof onStageHook === 'function') {
      await onStageHook(stage, ctx || {});
    }
  }

  async function readTxTextSafe(txFs, relPath) {
    if (typeof txFs.readTextDetailed === 'function') {
      return await txFs.readTextDetailed(relPath);
    }
    try {
      const data = await txFs.readText(relPath);
      if (data === null || data === undefined) return { status: 'NOT_FOUND', data: null };
      return { status: 'READ_SUCCESS', data };
    } catch (e) {
      return { status: 'READ_FAILED', data: null, error: e && e.message ? e.message : String(e), cause: e };
    }
  }

  async function readTxBinarySafe(txFs, relPath, mimeType = 'audio/mpeg') {
    if (typeof txFs.readBinaryDetailed === 'function') {
      return await txFs.readBinaryDetailed(relPath, mimeType);
    }
    try {
      const data = await txFs.readBinary(relPath, mimeType);
      if (data === null || data === undefined) return { status: 'NOT_FOUND', data: null };
      return { status: 'READ_SUCCESS', data };
    } catch (e) {
      return { status: 'READ_FAILED', data: null, error: e && e.message ? e.message : String(e), cause: e };
    }
  }

  function safeInvalidateCache(txFs, onCacheInvalidateFn) {
    try {
      if (txFs && typeof txFs.invalidateCache === 'function') txFs.invalidateCache();
    } catch (e) {}
    try {
      if (typeof onCacheInvalidateFn === 'function') onCacheInvalidateFn();
    } catch (e) {}
  }

  /**
   * Exporta um pacote .ZIP 100% offline garantindo que TODOS os áudios do estado
   * possuam registros válidos, caminhos únicos e arquivos binários presentes e não-vazios.
   */
  async function createFullBackupPackage(state, getAudioBlobFn, platformSpec = null) {
    if (!state || !Array.isArray(state.subjects) || !Array.isArray(state.audios)) {
      throw new Error('Estado inválido para exportação de backup.');
    }
    if (typeof getAudioBlobFn !== 'function') {
      throw new Error('Função de leitura de binários (getAudioBlobFn) é obrigatória para gerar backup.');
    }

    validateStateIntegrity(state, 'estado para exportação');

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const manifest = {
      backupFormat: 'AudioConcursosBackup_v2',
      exportedAt: new Date().toISOString(),
      storageArchitectureNotes: platformSpec || {
        android: 'Directory.Data (/files/audios/)',
        ios: 'Directory.LibraryNoCloud (Library/NoCloud/audios/)',
        web: 'IndexedDB (audio_files)'
      },
      state: JSON.parse(JSON.stringify(state)),
      audioFilesManifest: []
    };

    const zipEntries = [];
    const missingFiles = [];
    const seenZipPaths = new Set();

    for (const audio of state.audios) {
      const rawRel = audio.nativeRelativePath || `audios/${audio.id}.mp3`;
      const pathCheck = validateSafeAudioRelativePath(rawRel);
      if (!pathCheck.valid) {
        throw new Error(`Exportação abortada — ${pathCheck.reason}`);
      }
      if (seenZipPaths.has(pathCheck.normalized)) {
        const dupErr = new Error(`Exportação abortada — caminho de arquivo duplicado entre áudios: "${pathCheck.normalized}"`);
        dupErr.code = 'BACKUP_DUPLICATE_PATH';
        throw dupErr;
      }
      seenZipPaths.add(pathCheck.normalized);

      let bin = null;
      let readError = '';
      try {
        bin = await getAudioBlobFn(audio.id, { relativePath: pathCheck.normalized, mimeType: audio.mimeType });
      } catch (e) {
        bin = null;
        readError = e && e.message ? e.message : String(e);
      }

      if (!bin) {
        missingFiles.push(`${audio.customName || audio.id} (${pathCheck.normalized}${readError ? ' — ' + readError : ''})`);
        continue;
      }

      const bytes = await toUint8Array(bin);
      if (!bytes || bytes.length === 0) {
        missingFiles.push(`${audio.customName || audio.id} (${pathCheck.normalized} - arquivo vazio)`);
        continue;
      }

      zipEntries.push({ name: pathCheck.normalized, data: bytes });
      manifest.audioFilesManifest.push({
        audioId: audio.id,
        zipPath: pathCheck.normalized,
        relativePath: pathCheck.normalized,
        originalFileName: audio.originalFileName,
        mimeType: (bin && bin.type) || audio.mimeType || 'audio/mpeg',
        sizeBytes: bytes.length,
        crc32: ZipArchive.crc32(bytes)
      });
    }

    // REGRA OBRIGATÓRIA: Não permite gerar backup incompleto se houver qualquer áudio sem binário!
    if (missingFiles.length > 0) {
      const err = new Error(
        `Exportação abortada: ${missingFiles.length} arquivo(s) de áudio ausente(s) ou vazio(s): ${missingFiles.join('; ')}`
      );
      err.code = 'BACKUP_MISSING_BINARIES';
      err.missingFiles = missingFiles;
      throw err;
    }

    const manifestJson = JSON.stringify(manifest, null, 2);
    zipEntries.unshift({ name: 'backup_manifest.json', data: manifestJson });

    const zipBytes = ZipArchive.createZipBytes(zipEntries);
    const zipBlob = bytesToBinaryObject(zipBytes, 'application/zip');

    return {
      blob: zipBlob,
      zipBytes,
      rawJson: manifestJson,
      filename: `backup_foco_audio_concursos_${timestamp}.zip`,
      format: 'zip',
      manifestSummary: {
        subjectsCount: state.subjects.length,
        audiosCount: state.audios.length,
        cyclesCount: (state.cycleHistory || []).length,
        binariesCount: manifest.audioFilesManifest.length,
        totalBytes: zipBytes.length
      }
    };
  }

  /**
   * PASSOS 1, 2 e 3: Abre, valida o arquivo (.ZIP com CRC-32 ou .JSON), valida o manifesto,
   * verifica correspondência 1-para-1 entre state.audios, audioFilesManifest e arquivos do pacote,
   * bloqueia path traversal (../) e verifica integridade de todos os binários.
   */
  async function validateBackupFile(fileOrBytes, fileName = 'backup.zip', options = {}) {
    const zipLimits = typeof ZipArchive.resolveZipLimits === 'function'
      ? ZipArchive.resolveZipLimits(options && (options.zipLimits || options.limits))
      : null;

    // Verifica tamanho máximo ANTES de carregar um File/Blob inteiro na RAM
    if (zipLimits && fileOrBytes && typeof fileOrBytes.size === 'number' && fileOrBytes.size > zipLimits.maxZipBytes) {
      const limErr = new Error(`Tamanho do backup (${fileOrBytes.size} bytes) excede o limite máximo permitido (${zipLimits.maxZipBytes} bytes).`);
      limErr.code = 'ZIP_LIMIT_EXCEEDED';
      throw limErr;
    }

    const isZip = String(fileName || '').toLowerCase().endsWith('.zip') ||
      (fileOrBytes instanceof Uint8Array && fileOrBytes[0] === 0x50 && fileOrBytes[1] === 0x4B);

    let manifest = null;
    const validatedBinaries = [];

    if (isZip) {
      const bytes = await toUint8Array(fileOrBytes);
      const parsedZip = ZipArchive.parseZipBytes(bytes, zipLimits ? { limits: zipLimits } : undefined); // Valida limites, cabeçalhos e CRC-32!
      const manifestText = parsedZip.getText('backup_manifest.json');
      if (!manifestText) {
        throw new Error('Pacote ZIP inválido: backup_manifest.json não encontrado.');
      }
      manifest = JSON.parse(manifestText);
      assertNoPrototypePollution(manifest);
      if (!manifest || !manifest.state || !Array.isArray(manifest.state.subjects) || !Array.isArray(manifest.state.audios)) {
        throw new Error('Manifesto do backup inválido ou corrompido.');
      }
      if (!Array.isArray(manifest.audioFilesManifest)) {
        throw new Error('Manifesto incompleto: audioFilesManifest ausente.');
      }

      const { seenAudioIds: stateAudioIds } = validateStateIntegrity(manifest.state, 'estado do backup');

      const manifestAudioIds = new Set();
      const manifestPaths = new Set();
      const missingInZip = [];
      for (const item of manifest.audioFilesManifest) {
        if (!item || !item.audioId || manifestAudioIds.has(item.audioId)) {
          throw new Error(`ID de áudio duplicado ou inválido no manifesto: "${item && item.audioId}"`);
        }
        if (!stateAudioIds.has(item.audioId)) {
          throw new Error(`Entrada órfã no manifesto (não existe em state.audios): "${item.audioId}"`);
        }
        manifestAudioIds.add(item.audioId);

        const safeCheck = validateSafeAudioRelativePath(item.zipPath || item.relativePath);
        if (!safeCheck.valid) {
          throw new Error(`Backup rejeitado — ${safeCheck.reason}`);
        }
        if (manifestPaths.has(safeCheck.normalized)) {
          throw new Error(`Caminho duplicado no manifesto do backup: "${safeCheck.normalized}"`);
        }
        manifestPaths.add(safeCheck.normalized);

        const entryBytes = parsedZip.getBytes(safeCheck.normalized);
        if (!entryBytes || entryBytes.length === 0) {
          missingInZip.push(safeCheck.normalized);
          continue;
        }
        if (typeof item.sizeBytes === 'number' && entryBytes.length !== item.sizeBytes) {
          throw new Error(`Tamanho divergente para o áudio ${safeCheck.normalized} (esperado ${item.sizeBytes} bytes, encontrado ${entryBytes.length} bytes).`);
        }
        if (typeof item.crc32 === 'number' && ZipArchive.crc32(entryBytes) !== item.crc32) {
          throw new Error(`Integridade CRC-32 divergente para o áudio ${safeCheck.normalized}`);
        }
        validatedBinaries.push({
          audioId: item.audioId,
          binary: bytesToBinaryObject(entryBytes, item.mimeType || 'audio/mpeg'),
          rawBytes: entryBytes,
          sizeBytes: entryBytes.length,
          relativePath: safeCheck.normalized,
          originalFileName: item.originalFileName,
          mimeType: item.mimeType || 'audio/mpeg'
        });
      }

      const missingFromManifest = [];
      for (const a of manifest.state.audios) {
        if (!manifestAudioIds.has(a.id)) {
          missingFromManifest.push(`${a.customName || a.id} (${a.id})`);
        }
      }
      if (missingFromManifest.length > 0) {
        throw new Error(`Manifesto incompleto: áudio(s) do estado sem entrada binária correspondente: ${missingFromManifest.join('; ')}`);
      }
      if (missingInZip.length > 0) {
        throw new Error(`Arquivo(s) de áudio ausente(s) ou vazio(s) no pacote ZIP: ${missingInZip.join('; ')}`);
      }

      // Correspondência estrita ZIP -> Manifesto: bloqueia arquivos extras não declarados no manifesto
      if (parsedZip.files && typeof parsedZip.files.keys === 'function') {
        const extraZipEntries = [];
        for (const entryName of parsedZip.files.keys()) {
          if (entryName === 'backup_manifest.json') continue;
          if (!manifestPaths.has(entryName)) {
            extraZipEntries.push(entryName);
          }
        }
        if (extraZipEntries.length > 0) {
          throw new Error(`Arquivo(s) extra(s) no pacote ZIP sem registro correspondente no manifesto: ${extraZipEntries.join('; ')}`);
        }
      }
    } else {
      let text = '';
      if (typeof fileOrBytes === 'string') text = fileOrBytes;
      else if (typeof fileOrBytes.text === 'function') text = await fileOrBytes.text();
      else text = Buffer.from(await toUint8Array(fileOrBytes)).toString('utf-8');

      manifest = JSON.parse(text);
      assertNoPrototypePollution(manifest);
      if (!manifest || !manifest.state || !Array.isArray(manifest.state.subjects) || !Array.isArray(manifest.state.audios)) {
        throw new Error('Backup JSON inválido ou corrompido.');
      }
      const { seenAudioIds: stateAudioIds } = validateStateIntegrity(manifest.state, 'backup JSON');
      const embedded = manifest.embeddedBinaries || {};

      for (const key of Object.keys(embedded)) {
        if (!stateAudioIds.has(key)) {
          throw new Error(`Binário órfão no backup JSON (não existe em state.audios): "${key}"`);
        }
      }

      const seenJsonPaths = new Set();
      const missingJsonBins = [];
      for (const a of manifest.state.audios) {
        const entry = embedded[a.id];
        if (!entry || !entry.base64) {
          missingJsonBins.push(`${a.customName || a.id} (${a.id})`);
          continue;
        }
        const safeCheck = validateSafeAudioRelativePath(entry.relativePath || a.nativeRelativePath || `audios/${a.id}.mp3`);
        if (!safeCheck.valid) throw new Error(`Backup JSON rejeitado — ${safeCheck.reason}`);
        if (seenJsonPaths.has(safeCheck.normalized)) {
          throw new Error(`Caminho duplicado no backup JSON: "${safeCheck.normalized}"`);
        }
        seenJsonPaths.add(safeCheck.normalized);

        const bytes = base64ToUint8Array(entry.base64);
        if (bytes.length === 0) {
          missingJsonBins.push(`${a.customName || a.id} (vazio)`);
          continue;
        }
        validatedBinaries.push({
          audioId: a.id,
          binary: bytesToBinaryObject(bytes, entry.mimeType || 'audio/mpeg'),
          rawBytes: bytes,
          sizeBytes: bytes.length,
          relativePath: safeCheck.normalized,
          originalFileName: entry.originalFileName || a.originalFileName,
          mimeType: entry.mimeType || a.mimeType || 'audio/mpeg'
        });
      }
      if (missingJsonBins.length > 0) {
        throw new Error(`Backup JSON incompleto: binário(s) ausente(s) para: ${missingJsonBins.join('; ')}`);
      }
    }

    const totalRestoreBytes = validatedBinaries.reduce((acc, b) => acc + b.sizeBytes, 0);
    return {
      ok: true,
      manifest,
      validatedState: manifest.state,
      validatedBinaries,
      totalRestoreBytes,
      summary: {
        subjectsCount: manifest.state.subjects.length,
        audiosCount: manifest.state.audios.length,
        binariesCount: validatedBinaries.length,
        totalRestoreBytes
      }
    };
  }

  /**
   * Recuperação automática de transação de restauração interrompida por fechamento forçado,
   * kill do Android ou falta de energia, baseada no journal persistente em disco.
   */
  async function recoverInterruptedRestore({ txFs, saveStateFn, onCacheInvalidateFn = null }) {
    if (!txFs || typeof txFs.readText !== 'function') {
      return { ok: true, recovered: false, status: 'no_disk_adapter' };
    }
    const journalRead = await readTxTextSafe(txFs, RESTORE_JOURNAL_PATH);
    if (journalRead.status === 'READ_FAILED') {
      return {
        ok: false,
        recovered: false,
        status: 'journal_read_failed',
        readStatus: 'READ_FAILED',
        safeAbort: true,
        error: 'Não foi possível verificar se há restauração pendente devido a erro de leitura no armazenamento: ' + (journalRead.error || 'erro de I/O')
      };
    }
    if (journalRead.status === 'NOT_FOUND' || !journalRead.data) {
      return { ok: true, recovered: false, status: 'clean', readStatus: 'NOT_FOUND' };
    }
    const rawJournal = journalRead.data;

    let journal;
    try {
      journal = JSON.parse(rawJournal);
    } catch (parseErr) {
      return { ok: false, recovered: false, status: 'corrupted_journal', error: 'Journal de restauração ilegível: ' + parseErr.message };
    }

    if (journal.phase === 'COMMITTED') {
      // Conclui eventual remoção pendente de arquivos obsoletos que não pertencem ao novo estado
      const newPathsSet = new Set((journal.stagedFiles || []).map(s => s.targetPath));
      for (const oldBacked of (journal.backedUpFiles || [])) {
        if (oldBacked && oldBacked.originalPath && !newPathsSet.has(oldBacked.originalPath)) {
          await txFs.deleteFile(oldBacked.originalPath);
        }
      }
      if (journal.stagingDir) await txFs.removeDir(journal.stagingDir);
      if (journal.backupDir) await txFs.removeDir(journal.backupDir);
      await txFs.deleteFile(RESTORE_JOURNAL_PATH);
      safeInvalidateCache(txFs, onCacheInvalidateFn);
      return {
        ok: true,
        recovered: true,
        status: 'cleaned_committed',
        txId: journal.txId,
        restoredState: journal.targetState || null
      };
    }

    if (!journal.commitFilesStarted && (journal.phase === 'COMMITTING_FILES' || journal.phase === 'COMMITTING_STATE')) {
      journal.commitFilesStarted = true;
    }
    journal.phase = 'ROLLING_BACK';
    await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

    const backedUpMap = new Map();
    for (const b of (journal.backedUpFiles || [])) {
      backedUpMap.set(b.originalPath, b);
    }

    let restoredFilesCount = 0;
    let verifiedCrcCount = 0;
    let removedPartialFilesCount = 0;

    for (const b of (journal.backedUpFiles || [])) {
      const backupRead = await readTxBinarySafe(txFs, b.backupPath, b.mimeType || 'audio/mpeg');
      if (backupRead.status === 'READ_FAILED') {
        throw new Error('Erro de leitura (READ_FAILED) na cópia de segurança durante recuperação (' + b.backupPath + '): ' + backupRead.error);
      }
      if (backupRead.status === 'READ_SUCCESS' && backupRead.data) {
        await txFs.renameFileAtomic(b.backupPath, b.originalPath);
        const restoredRead = await readTxBinarySafe(txFs, b.originalPath, b.mimeType || 'audio/mpeg');
        if (restoredRead.status !== 'READ_SUCCESS' || !restoredRead.data) {
          throw new Error('Falha ao verificar arquivo restaurado durante recuperação (' + restoredRead.status + '): ' + b.originalPath);
        }
        const restoredBytes = await toUint8Array(restoredRead.data);
        if (typeof b.crc32 === 'number' && ZipArchive.crc32(restoredBytes) !== b.crc32) {
          throw new Error('Divergência de integridade CRC-32 ao restaurar arquivo original: ' + b.originalPath);
        }
        restoredFilesCount++;
        verifiedCrcCount++;
      } else {
        const existingRead = await readTxBinarySafe(txFs, b.originalPath, b.mimeType || 'audio/mpeg');
        if (existingRead.status === 'READ_FAILED') {
          throw new Error('Erro de leitura (READ_FAILED) no arquivo original durante recuperação (' + b.originalPath + '): ' + existingRead.error);
        }
        if (existingRead.status !== 'READ_SUCCESS' || !existingRead.data) {
          throw new Error('Arquivo original ausente no destino e no diretório de segurança durante recuperação: ' + b.originalPath);
        }
        const existingBytes = await toUint8Array(existingRead.data);
        if (typeof b.crc32 === 'number' && ZipArchive.crc32(existingBytes) !== b.crc32) {
          throw new Error('Arquivo original corrompido durante recuperação pós-queda: ' + b.originalPath);
        }
        verifiedCrcCount++;
      }
    }

    const originalStatePaths = new Set(
      ((journal.previousStateSnapshot && journal.previousStateSnapshot.audios) || []).map(
        a => a.nativeRelativePath || ('audios/' + a.id + '.mp3')
      )
    );
    const hadStartedCommittingFiles = Boolean(
      journal.commitFilesStarted ||
      (journal.movedToTarget && journal.movedToTarget.length > 0) ||
      journal.phase === 'COMMITTING_FILES' ||
      journal.phase === 'COMMITTING_STATE'
    );
    if (hadStartedCommittingFiles) {
      const newTargets = new Set([
        ...(journal.movedToTarget || []),
        ...((journal.stagedFiles || []).map(s => s.targetPath))
      ]);
      for (const targetPath of newTargets) {
        if (!backedUpMap.has(targetPath) && !originalStatePaths.has(targetPath)) {
          const delRes = await txFs.deleteFile(targetPath);
          if (delRes && delRes.ok) removedPartialFilesCount++;
        }
      }
    }

    if (typeof saveStateFn === 'function' && journal.previousStateSnapshot && Array.isArray(journal.previousStateSnapshot.subjects)) {
      const stRes = await saveStateFn(journal.previousStateSnapshot);
      if (stRes && stRes.ok === false) {
        throw new Error(stRes.error || 'Falha ao restaurar metadados anteriores durante recuperação.');
      }
    }

    if (journal.stagingDir) await txFs.removeDir(journal.stagingDir);
    if (journal.backupDir) await txFs.removeDir(journal.backupDir);
    await txFs.deleteFile(RESTORE_JOURNAL_PATH);
    safeInvalidateCache(txFs, onCacheInvalidateFn);

    return {
      ok: true,
      recovered: true,
      status: 'rolled_back',
      txId: journal.txId,
      restoredState: journal.previousStateSnapshot,
      restoredFilesCount,
      verifiedCrcCount,
      removedPartialFilesCount
    };
  }

  /**
   * PASSOS 4, 5, 6 e 7: Restauração transacional.
   * Quando txFs (adaptador de disco persistente) é fornecido, executa protocolo com:
   * staging temporário + validação CRC-32 + diretório de segurança + journal persistente em disco +
   * renomeação atômica por arquivo (quando suportada) + recuperação automática pós-queda.
   */
  async function executeValidatedRestore({
    validatedBackup,
    currentState,
    confirmedByUser = false,
    checkCapacityFn,
    getAudioBlobFn,
    saveAudioBlobFn,
    deleteAudioBlobFn,
    saveStateFn,
    txFs = null,
    onCacheInvalidateFn = null,
    onStageHook = null,
    onAfterPartialMoveHook = null,
    onBeforeCommitStateHook = null
  }) {
    if (!confirmedByUser) {
      return { ok: false, requiresConfirmation: true, error: 'Confirmação explícita obrigatória.' };
    }

    if (typeof checkCapacityFn === 'function') {
      const cap = await checkCapacityFn(validatedBackup.totalRestoreBytes);
      if (!cap.hasEnoughSpace) {
        return { ok: false, errorType: 'QuotaExceededError', error: cap.reason || 'Espaço livre insuficiente para restaurar o backup.' };
      }
    }

    const rollbackState = JSON.parse(JSON.stringify(currentState || { subjects: [], audios: [] }));
    const nextState = JSON.parse(JSON.stringify(validatedBackup.validatedState));

    if (txFs && typeof txFs.writeText === 'function' && typeof txFs.renameFileAtomic === 'function') {
      const txId = 'tx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const stagingDir = RESTORE_STAGING_ROOT + '/' + txId;
      const backupDir = RESTORE_BACKUP_ROOT + '/' + txId;
      const journal = {
        txId,
        phase: 'STAGING',
        startedAt: new Date().toISOString(),
        stagingDir,
        backupDir,
        previousStateSnapshot: rollbackState,
        targetState: nextState,
        commitFilesStarted: false,
        stagedFiles: [],
        backedUpFiles: [],
        movedToTarget: []
      };

      try {
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));
        await invokeStageHook(onStageHook, 'before_staging', { journal });

        for (let idx = 0; idx < validatedBackup.validatedBinaries.length; idx++) {
          const binItem = validatedBackup.validatedBinaries[idx];
          const safeCheck = validateSafeAudioRelativePath(binItem.relativePath);
          if (!safeCheck.valid) throw new Error('Caminho inseguro no backup: ' + safeCheck.reason);
          const fileName = safeCheck.normalized.split('/').pop();
          const stagingPath = `${stagingDir}/${idx}_${fileName}`;
          const expectedBytes = binItem.rawBytes || await toUint8Array(binItem.binary);
          const expectedCrc = ZipArchive.crc32(expectedBytes);

          await txFs.writeBinary(stagingPath, binItem.binary);

          const readBack = await txFs.readBinary(stagingPath, binItem.mimeType || 'audio/mpeg');
          if (!readBack) throw new Error('Falha ao validar arquivo em staging: ' + stagingPath);
          const readBackBytes = await toUint8Array(readBack);
          if (ZipArchive.crc32(readBackBytes) !== expectedCrc) {
            throw new Error('Corrupção detectada na escrita em staging (CRC-32 divergente): ' + stagingPath);
          }

          journal.stagedFiles.push({
            audioId: binItem.audioId,
            targetPath: safeCheck.normalized,
            stagingPath,
            crc32: expectedCrc,
            sizeBytes: expectedBytes.length,
            mimeType: binItem.mimeType || 'audio/mpeg',
            originalFileName: binItem.originalFileName || fileName
          });
          const meta = nextState.audios.find(a => a.id === binItem.audioId);
          if (meta) meta.nativeRelativePath = safeCheck.normalized;

          await invokeStageHook(onStageHook, 'after_staging_file', { index: idx, totalCount: validatedBackup.validatedBinaries.length, stagingPath, targetPath: safeCheck.normalized, journal });
        }

        journal.phase = 'BACKING_UP';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        const oldAudios = rollbackState.audios || [];
        for (let idx = 0; idx < oldAudios.length; idx++) {
          const oldAudio = oldAudios[idx];
          const origPath = oldAudio.nativeRelativePath || ('audios/' + oldAudio.id + '.mp3');
          await invokeStageHook(onStageHook, 'before_backup_file', { index: idx, totalCount: oldAudios.length, originalPath: origPath, journal });

          const oldRead = await readTxBinarySafe(txFs, origPath, oldAudio.mimeType || 'audio/mpeg');
          if (oldRead.status === 'READ_FAILED') {
            throw new Error('Erro de leitura (READ_FAILED) ao preservar arquivo anterior "' + origPath + '": ' + (oldRead.error || 'erro de I/O'));
          }
          const oldBin = oldRead.status === 'READ_SUCCESS' ? oldRead.data : null;
          if (oldBin) {
            const oldBytes = await toUint8Array(oldBin);
            const oldCrc = ZipArchive.crc32(oldBytes);
            const oldFileName = origPath.split('/').pop();
            const backupPath = `${backupDir}/${idx}_${oldFileName}`;
            await txFs.writeBinary(backupPath, oldBin);

            const verifyBackup = await txFs.readBinary(backupPath, oldAudio.mimeType || 'audio/mpeg');
            if (!verifyBackup || ZipArchive.crc32(await toUint8Array(verifyBackup)) !== oldCrc) {
              throw new Error('Falha ao preservar cópia de segurança do arquivo anterior: ' + origPath);
            }

            journal.backedUpFiles.push({
              audioId: oldAudio.id,
              originalPath: origPath,
              backupPath,
              crc32: oldCrc,
              sizeBytes: oldBytes.length,
              mimeType: oldAudio.mimeType || 'audio/mpeg',
              originalFileName: oldAudio.originalFileName || oldFileName
            });
            await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));
            await invokeStageHook(onStageHook, 'after_backup_file', { index: idx, totalCount: oldAudios.length, originalPath: origPath, backupPath, journal });
          }
        }

        journal.phase = 'COMMITTING_FILES';
        journal.commitFilesStarted = true;
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        for (let idx = 0; idx < journal.stagedFiles.length; idx++) {
          const sf = journal.stagedFiles[idx];
          await invokeStageHook(onStageHook, 'before_commit_file', { index: idx, totalCount: journal.stagedFiles.length, targetPath: sf.targetPath, journal });
          await txFs.renameFileAtomic(sf.stagingPath, sf.targetPath);
          journal.movedToTarget.push(sf.targetPath);
          await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

          await invokeStageHook(onStageHook, 'after_commit_file', { index: idx, totalCount: journal.stagedFiles.length, targetPath: sf.targetPath, journal });
          if (typeof onAfterPartialMoveHook === 'function') {
            await onAfterPartialMoveHook({ movedIndex: idx, totalCount: journal.stagedFiles.length, targetPath: sf.targetPath, journal });
          }
        }

        journal.phase = 'COMMITTING_STATE';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        await invokeStageHook(onStageHook, 'before_commit_state', { journal });
        if (typeof onBeforeCommitStateHook === 'function') {
          await onBeforeCommitStateHook({ journal });
        }

        const saveStateRes = await saveStateFn(nextState);
        if (saveStateRes && saveStateRes.ok === false) {
          throw new Error(saveStateRes.error || 'Falha ao gravar estado restaurado no banco local.');
        }

        journal.phase = 'COMMITTED';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));
        await invokeStageHook(onStageHook, 'after_commit_state', { journal });

        // Fase pós-commit: o novo estado JÁ está aplicado e persistido.
        // Qualquer erro aqui jamais deve reportar falha de restauração nem reverter o commit!
        const cleanupWarnings = [];
        try {
          await invokeStageHook(onStageHook, 'before_cleanup_old_files', { journal });
          const newPathsSet = new Set(journal.stagedFiles.map(s => s.targetPath));
          for (const oldBacked of journal.backedUpFiles) {
            if (!newPathsSet.has(oldBacked.originalPath)) {
              const delOld = await txFs.deleteFile(oldBacked.originalPath);
              if (delOld && delOld.ok === false) {
                cleanupWarnings.push(`Falha ao remover arquivo antigo ${oldBacked.originalPath}: ${delOld.error || 'erro'}`);
              }
            }
          }

          const rmStage = await txFs.removeDir(stagingDir);
          if (rmStage && rmStage.ok === false) {
            cleanupWarnings.push(`Falha ao remover staging (${stagingDir}): ${rmStage.error || 'erro'}`);
          }
          const rmBak = await txFs.removeDir(backupDir);
          if (rmBak && rmBak.ok === false) {
            cleanupWarnings.push(`Falha ao remover backup temporário (${backupDir}): ${rmBak.error || 'erro'}`);
          }
          const delJournal = await txFs.deleteFile(RESTORE_JOURNAL_PATH);
          if (delJournal && delJournal.ok === false) {
            cleanupWarnings.push(`Falha ao remover journal: ${delJournal.error || 'erro'}`);
          }
        } catch (cleanupErr) {
          if (cleanupErr && cleanupErr.code === 'SIMULATED_ABRUPT_PROCESS_EXIT') {
            throw cleanupErr;
          }
          cleanupWarnings.push(cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr));
        }

        safeInvalidateCache(txFs, onCacheInvalidateFn);

        if (cleanupWarnings.length > 0) {
          return {
            ok: true,
            outcome: 'committed_cleanup_pending',
            cleanupPending: true,
            cleanupWarnings,
            cleanupWarning: 'Backup restaurado com sucesso, mas a limpeza de arquivos temporários ficou pendente: ' + cleanupWarnings.join('; '),
            mode: 'disk_journaled',
            txId,
            restoredState: nextState,
            restoredBinariesCount: journal.stagedFiles.length,
            exportedAt: validatedBackup.manifest.exportedAt
          };
        }

        return {
          ok: true,
          outcome: 'committed',
          cleanupPending: false,
          mode: 'disk_journaled',
          txId,
          restoredState: nextState,
          restoredBinariesCount: journal.stagedFiles.length,
          exportedAt: validatedBackup.manifest.exportedAt
        };
      } catch (err) {
        if (err && err.code === 'SIMULATED_ABRUPT_PROCESS_EXIT') {
          throw err;
        }
        let recRes = null;
        let recErr = null;
        try {
          recRes = await recoverInterruptedRestore({ txFs, saveStateFn, onCacheInvalidateFn });
        } catch (e) {
          recErr = e;
        }

        // Caso 1: A transação já havia atingido COMMITTED no journal
        if (recRes && recRes.status === 'cleaned_committed') {
          return {
            ok: true,
            outcome: 'committed_cleanup_pending',
            cleanupPending: false,
            cleanupWarning: 'Backup restaurado e confirmado; limpeza finalizada na recuperação: ' + err.message,
            mode: 'disk_journaled',
            txId,
            restoredState: recRes.restoredState || nextState,
            restoredBinariesCount: journal.stagedFiles.length,
            recoveryDetails: recRes,
            exportedAt: validatedBackup.manifest.exportedAt
          };
        }

        // Caso 2: Rollback confirmado com sucesso
        if (recRes && recRes.ok === true && recRes.status === 'rolled_back') {
          return {
            ok: false,
            outcome: 'rolled_back',
            rolledBack: true,
            recoveryDetails: recRes,
            error: 'Falha durante a restauração (rollback persistente executado via journal): ' + err.message
          };
        }

        // Caso 3: Resultado sem confirmação segura (falha na recuperação ou journal ilegível)
        return {
          ok: false,
          outcome: 'uncertain',
          rolledBack: false,
          recoveryDetails: recRes,
          error: 'Falha durante a restauração sem confirmação segura do resultado: ' + err.message + (recErr ? ' | Erro na recuperação: ' + recErr.message : (recRes && recRes.error ? ' | ' + recRes.error : ''))
        };
      }
    }

    // Modo web_fallback (IndexedDB / memória) com snapshot estrito e rollback integral real
    const previousBinariesSnapshot = new Map();
    const previousByPathSnapshot = new Map();
    if (typeof getAudioBlobFn === 'function' && Array.isArray(rollbackState.audios)) {
      for (const oldAudio of rollbackState.audios) {
        const rel = oldAudio.nativeRelativePath || ('audios/' + oldAudio.id + '.mp3');
        let oldBin;
        try {
          oldBin = await getAudioBlobFn(oldAudio.id, { relativePath: rel, mimeType: oldAudio.mimeType });
        } catch (snapErr) {
          return {
            ok: false,
            mode: 'web_fallback',
            rolledBack: true,
            error: `Falha ao capturar snapshot de segurança do áudio "${oldAudio.id}" antes da restauração: ${snapErr && snapErr.message ? snapErr.message : String(snapErr)}`
          };
        }
        if (oldBin) {
          const entry = {
            audioId: oldAudio.id,
            binary: oldBin,
            meta: { relativePath: rel, originalFileName: oldAudio.originalFileName, mimeType: oldAudio.mimeType }
          };
          previousBinariesSnapshot.set(oldAudio.id, entry);
          previousByPathSnapshot.set(rel, entry);
        }
      }
    }

    const attemptedWrites = [];
    const deletedOldAudios = [];
    try {
      for (let idx = 0; idx < validatedBackup.validatedBinaries.length; idx++) {
        const binItem = validatedBackup.validatedBinaries[idx];
        await invokeStageHook(onStageHook, 'before_commit_file', { index: idx, totalCount: validatedBackup.validatedBinaries.length, targetPath: binItem.relativePath });
        const record = { audioId: binItem.audioId, relativePath: binItem.relativePath };
        attemptedWrites.push(record);
        const saved = await saveAudioBlobFn(binItem.audioId, binItem.binary, {
          relativePath: binItem.relativePath,
          originalFileName: binItem.originalFileName,
          mimeType: binItem.mimeType
        });
        const actualRelPath = (saved && saved.relativePath) || binItem.relativePath;
        record.relativePath = actualRelPath;
        const meta = nextState.audios.find(a => a.id === binItem.audioId);
        if (meta) meta.nativeRelativePath = actualRelPath;
        await invokeStageHook(onStageHook, 'after_commit_file', { index: idx, totalCount: validatedBackup.validatedBinaries.length, targetPath: actualRelPath });
      }

      await invokeStageHook(onStageHook, 'before_commit_state', {});
      const saveStateRes = await saveStateFn(nextState);
      if (saveStateRes && saveStateRes.ok === false) {
        throw new Error(saveStateRes.error || 'Falha ao gravar estado restaurado no banco local.');
      }

      await invokeStageHook(onStageHook, 'before_cleanup_old_files', {});
      if (typeof deleteAudioBlobFn === 'function' && Array.isArray(rollbackState.audios)) {
        const newIds = new Set(nextState.audios.map(a => a.id));
        for (const oldAudio of rollbackState.audios) {
          if (!newIds.has(oldAudio.id)) {
            deletedOldAudios.push(oldAudio.id);
            const delRes = await deleteAudioBlobFn(oldAudio.id, { relativePath: oldAudio.nativeRelativePath });
            if (delRes && delRes.ok === false) {
              throw new Error(delRes.error || `Falha ao remover áudio obsoleto "${oldAudio.id}".`);
            }
          }
        }
      }

      safeInvalidateCache(null, onCacheInvalidateFn);
      return {
        ok: true,
        outcome: 'committed',
        cleanupPending: false,
        mode: 'web_fallback',
        restoredState: nextState,
        restoredBinariesCount: attemptedWrites.length,
        exportedAt: validatedBackup.manifest.exportedAt
      };
    } catch (err) {
      const rollbackErrors = [];
      const restoredIds = new Set();

      // 1. Reverte cada gravação tentada (inclusive a que falhou no meio)
      for (const written of attemptedWrites) {
        const prev = previousBinariesSnapshot.get(written.audioId) || previousByPathSnapshot.get(written.relativePath);
        if (prev) {
          try {
            await saveAudioBlobFn(prev.audioId, prev.binary, prev.meta);
            restoredIds.add(prev.audioId);
          } catch (rbErr) {
            rollbackErrors.push(`Falha ao restaurar binário anterior "${prev.audioId}": ${rbErr.message}`);
          }
        } else if (typeof deleteAudioBlobFn === 'function') {
          try {
            await deleteAudioBlobFn(written.audioId, { relativePath: written.relativePath });
          } catch (rbErr) {
            rollbackErrors.push(`Falha ao remover binário parcial "${written.audioId}": ${rbErr.message}`);
          }
        }
      }

      // 2. Restaura quaisquer áudios antigos que já tinham sido excluídos na fase de limpeza
      for (const deletedId of deletedOldAudios) {
        if (restoredIds.has(deletedId)) continue;
        const prev = previousBinariesSnapshot.get(deletedId);
        if (prev) {
          try {
            await saveAudioBlobFn(prev.audioId, prev.binary, prev.meta);
            restoredIds.add(prev.audioId);
          } catch (rbErr) {
            rollbackErrors.push(`Falha ao restaurar binário excluído "${deletedId}": ${rbErr.message}`);
          }
        }
      }

      // 3. Restaura metadados anteriores
      if (typeof saveStateFn === 'function' && rollbackState && Array.isArray(rollbackState.subjects)) {
        try {
          const rbStateRes = await saveStateFn(rollbackState);
          if (rbStateRes && rbStateRes.ok === false) {
            rollbackErrors.push(`Falha ao restaurar estado anterior: ${rbStateRes.error || 'erro desconhecido'}`);
          }
        } catch (rbStateErr) {
          rollbackErrors.push(`Exceção ao restaurar estado anterior: ${rbStateErr.message}`);
        }
      }

      safeInvalidateCache(null, onCacheInvalidateFn);
      return {
        ok: false,
        outcome: rollbackErrors.length === 0 ? 'rolled_back' : 'uncertain',
        mode: 'web_fallback',
        rolledBack: rollbackErrors.length === 0,
        rollbackErrors,
        error: 'Falha durante a restauração (rollback integral de metadados e arquivos físicos executado): ' + err.message
      };
    }
  }

  async function restoreFromBackupPayload({
    payload,
    fileName = 'backup.zip',
    confirmedByUser = false,
    hasExistingData = false,
    currentState = null,
    checkCapacityFn = null,
    getAudioBlobFn = null,
    saveAudioBlobFn = null,
    deleteAudioBlobFn = null,
    saveStateFn = async () => ({ ok: true }),
    txFs = null,
    onCacheInvalidateFn = null,
    onStageHook = null
  }) {
    if (hasExistingData && !confirmedByUser) {
      return { ok: false, requiresConfirmation: true, error: 'Confirmação explícita obrigatória.' };
    }
    const validated = await validateBackupFile(payload, fileName);
    return executeValidatedRestore({
      validatedBackup: validated,
      currentState,
      confirmedByUser: true,
      checkCapacityFn,
      getAudioBlobFn,
      saveAudioBlobFn,
      deleteAudioBlobFn,
      saveStateFn,
      txFs,
      onCacheInvalidateFn,
      onStageHook
    });
  }

  return {
    validateSafeId,
    validateSafeAudioRelativePath,
    validateStateIntegrity,
    createFullBackupPackage,
    validateBackupFile,
    RESTORE_JOURNAL_PATH,
    RESTORE_STAGING_ROOT,
    RESTORE_BACKUP_ROOT,
    recoverInterruptedRestore,
    executeValidatedRestore,
    restoreFromBackupPayload
  };
});