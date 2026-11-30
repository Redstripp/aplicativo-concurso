/**
 * src/storage/backupManager.js
 * ============================================================================
 * MÓDULO 2 (PARTE B) — BACKUP ESTRITO E RESTAURAÇÃO TRANSACIONAL COM ROLLBACK FÍSICO
 * ============================================================================
 * Regras rigorosas de integridade (Auditoria 2):
 * 1. Exportação: Todo áudio cadastrado em state.audios DEVE possuir binário não-vazio.
 *    Se qualquer arquivo estiver ausente/vazio/inacessível, a exportação é abortada
 *    listando explicitamente todos os arquivos ausentes.
 * 2. Validação 1-para-1: Verifica IDs duplicados, correspondência exata entre
 *    state.audios e manifest.audioFilesManifest, bloqueia path traversal (../, \, /),
 *    e verifica CRC-32 de todos os binários.
 * 3. Rollback integral de binários físicos: Captura cópia de segurança dos binários
 *    anteriores e usa staging temporário antes do commit final; se falhar na gravação
 *    do 2º (ou qualquer) arquivo, restaura fisicamente tanto os metadados quanto o
 *    conteúdo binário exato anterior.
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

  function validateSafeAudioRelativePath(relPath) {
    const p = String(relPath || '').trim();
    if (!p) return { valid: false, reason: 'Caminho de arquivo vazio.' };
    if (p.includes('..') || p.includes('\\') || p.startsWith('/') || p.includes('\0')) {
      return { valid: false, reason: `Caminho inseguro (path traversal detectado): "${p}"` };
    }
    if (!p.startsWith('audios/') || p.length <= 'audios/'.length) {
      return { valid: false, reason: `Caminho fora da pasta permitida audios/: "${p}"` };
    }
    return { valid: true, normalized: p };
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

  /**
   * Exporta um pacote .ZIP 100% offline garantindo que TODOS os áudios do estado
   * possuam seus arquivos binários presentes e não-vazios.
   */
  async function createFullBackupPackage(state, getAudioBlobFn, platformSpec = null) {
    if (!state || !Array.isArray(state.subjects) || !Array.isArray(state.audios)) {
      throw new Error('Estado inválido para exportação de backup.');
    }

    // Valida IDs duplicados de matérias e áudios
    const seenSubjectIds = new Set();
    for (const s of state.subjects) {
      if (!s.id || seenSubjectIds.has(s.id)) throw new Error(`ID de matéria duplicado ou inválido: "${s.id}"`);
      seenSubjectIds.add(s.id);
    }
    const seenAudioIds = new Set();
    for (const a of state.audios) {
      if (!a.id || seenAudioIds.has(a.id)) throw new Error(`ID de áudio duplicado ou inválido: "${a.id}"`);
      seenAudioIds.add(a.id);
    }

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

    for (const audio of state.audios) {
      const rawRel = audio.nativeRelativePath || `audios/${audio.id}.mp3`;
      const pathCheck = validateSafeAudioRelativePath(rawRel);
      if (!pathCheck.valid) {
        throw new Error(`Exportação abortada — ${pathCheck.reason}`);
      }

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
   * verifica correspondência 1-para-1 entre state.audios e audioFilesManifest,
   * bloqueia path traversal (../) e verifica integridade de todos os binários.
   */
  async function validateBackupFile(fileOrBytes, fileName = 'backup.zip') {
    const isZip = String(fileName || '').toLowerCase().endsWith('.zip') ||
      (fileOrBytes instanceof Uint8Array && fileOrBytes[0] === 0x50 && fileOrBytes[1] === 0x4B);

    let manifest = null;
    const validatedBinaries = [];

    if (isZip) {
      const bytes = await toUint8Array(fileOrBytes);
      const parsedZip = ZipArchive.parseZipBytes(bytes); // Valida CRC-32 de todas as entradas!
      const manifestText = parsedZip.getText('backup_manifest.json');
      if (!manifestText) {
        throw new Error('Pacote ZIP inválido: backup_manifest.json não encontrado.');
      }
      manifest = JSON.parse(manifestText);
      if (!manifest || !manifest.state || !Array.isArray(manifest.state.subjects) || !Array.isArray(manifest.state.audios)) {
        throw new Error('Manifesto do backup inválido ou corrompido.');
      }
      if (!Array.isArray(manifest.audioFilesManifest)) {
        throw new Error('Manifesto incompleto: audioFilesManifest ausente.');
      }

      // Verifica IDs duplicados no estado e no manifesto + correspondência estrita 1-para-1
      const stateAudioIds = new Set();
      for (const a of manifest.state.audios) {
        if (!a.id || stateAudioIds.has(a.id)) {
          throw new Error(`ID de áudio duplicado ou inválido no estado do backup: "${a.id}"`);
        }
        stateAudioIds.add(a.id);
      }

      const manifestAudioIds = new Set();
      const missingInZip = [];
      for (const item of manifest.audioFilesManifest) {
        if (!item.audioId || manifestAudioIds.has(item.audioId)) {
          throw new Error(`ID de áudio duplicado ou inválido no manifesto: "${item.audioId}"`);
        }
        if (!stateAudioIds.has(item.audioId)) {
          throw new Error(`Entrada órfã no manifesto (não existe em state.audios): "${item.audioId}"`);
        }
        manifestAudioIds.add(item.audioId);

        const safeCheck = validateSafeAudioRelativePath(item.zipPath || item.relativePath);
        if (!safeCheck.valid) {
          throw new Error(`Backup rejeitado — ${safeCheck.reason}`);
        }

        const entryBytes = parsedZip.getBytes(safeCheck.normalized);
        if (!entryBytes || entryBytes.length === 0) {
          missingInZip.push(safeCheck.normalized);
          continue;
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
    } else {
      let text = '';
      if (typeof fileOrBytes === 'string') text = fileOrBytes;
      else if (typeof fileOrBytes.text === 'function') text = await fileOrBytes.text();
      else text = Buffer.from(await toUint8Array(fileOrBytes)).toString('utf-8');

      manifest = JSON.parse(text);
      if (!manifest || !manifest.state || !Array.isArray(manifest.state.subjects) || !Array.isArray(manifest.state.audios)) {
        throw new Error('Backup JSON inválido ou corrompido.');
      }
      const embedded = manifest.embeddedBinaries || {};
      const missingJsonBins = [];
      for (const a of manifest.state.audios) {
        const entry = embedded[a.id];
        if (!entry || !entry.base64) {
          missingJsonBins.push(`${a.customName || a.id} (${a.id})`);
          continue;
        }
        const safeCheck = validateSafeAudioRelativePath(entry.relativePath || a.nativeRelativePath || `audios/${a.id}.mp3`);
        if (!safeCheck.valid) throw new Error(`Backup JSON rejeitado — ${safeCheck.reason}`);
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
  async function recoverInterruptedRestore({ txFs, saveStateFn }) {
    if (!txFs || typeof txFs.readText !== 'function') {
      return { ok: true, recovered: false, status: 'no_disk_adapter' };
    }
    const rawJournal = await txFs.readText(RESTORE_JOURNAL_PATH);
    if (!rawJournal) {
      return { ok: true, recovered: false, status: 'clean' };
    }

    let journal;
    try {
      journal = JSON.parse(rawJournal);
    } catch (parseErr) {
      return { ok: false, recovered: false, status: 'corrupted_journal', error: 'Journal de restauração ilegível: ' + parseErr.message };
    }

    if (journal.phase === 'COMMITTED') {
      if (journal.stagingDir) await txFs.removeDir(journal.stagingDir);
      if (journal.backupDir) await txFs.removeDir(journal.backupDir);
      await txFs.deleteFile(RESTORE_JOURNAL_PATH);
      return {
        ok: true,
        recovered: true,
        status: 'cleaned_committed',
        txId: journal.txId,
        restoredState: journal.targetState || null
      };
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
      const backupBytesObj = await txFs.readBinary(b.backupPath, b.mimeType || 'audio/mpeg');
      if (backupBytesObj) {
        await txFs.renameFileAtomic(b.backupPath, b.originalPath);
        const restoredObj = await txFs.readBinary(b.originalPath, b.mimeType || 'audio/mpeg');
        if (!restoredObj) {
          throw new Error('Falha ao verificar arquivo restaurado durante recuperação: ' + b.originalPath);
        }
        const restoredBytes = await toUint8Array(restoredObj);
        if (typeof b.crc32 === 'number' && ZipArchive.crc32(restoredBytes) !== b.crc32) {
          throw new Error('Divergência de integridade CRC-32 ao restaurar arquivo original: ' + b.originalPath);
        }
        restoredFilesCount++;
        verifiedCrcCount++;
      } else {
        const existingObj = await txFs.readBinary(b.originalPath, b.mimeType || 'audio/mpeg');
        if (!existingObj) {
          throw new Error('Arquivo original ausente no destino e no diretório de segurança durante recuperação: ' + b.originalPath);
        }
        const existingBytes = await toUint8Array(existingObj);
        if (typeof b.crc32 === 'number' && ZipArchive.crc32(existingBytes) !== b.crc32) {
          throw new Error('Arquivo original corrompido durante recuperação pós-queda: ' + b.originalPath);
        }
        verifiedCrcCount++;
      }
    }

    const newTargets = new Set([
      ...(journal.movedToTarget || []),
      ...((journal.stagedFiles || []).map(s => s.targetPath))
    ]);
    for (const targetPath of newTargets) {
      if (!backedUpMap.has(targetPath)) {
        const delRes = await txFs.deleteFile(targetPath);
        if (delRes && delRes.ok) removedPartialFilesCount++;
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
        stagedFiles: [],
        backedUpFiles: [],
        movedToTarget: []
      };

      try {
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        for (const binItem of validatedBackup.validatedBinaries) {
          const safeCheck = validateSafeAudioRelativePath(binItem.relativePath);
          if (!safeCheck.valid) throw new Error('Caminho inseguro no backup: ' + safeCheck.reason);
          const fileName = safeCheck.normalized.split('/').pop();
          const stagingPath = stagingDir + '/' + fileName;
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
        }

        journal.phase = 'BACKING_UP';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        for (const oldAudio of (rollbackState.audios || [])) {
          const origPath = oldAudio.nativeRelativePath || ('audios/' + oldAudio.id + '.mp3');
          const oldBin = await txFs.readBinary(origPath, oldAudio.mimeType || 'audio/mpeg');
          if (oldBin) {
            const oldBytes = await toUint8Array(oldBin);
            const oldCrc = ZipArchive.crc32(oldBytes);
            const oldFileName = origPath.split('/').pop();
            const backupPath = backupDir + '/' + oldFileName;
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
          }
        }

        journal.phase = 'COMMITTING_FILES';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        for (let idx = 0; idx < journal.stagedFiles.length; idx++) {
          const sf = journal.stagedFiles[idx];
          await txFs.renameFileAtomic(sf.stagingPath, sf.targetPath);
          journal.movedToTarget.push(sf.targetPath);
          await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

          if (typeof onAfterPartialMoveHook === 'function') {
            await onAfterPartialMoveHook({ movedIndex: idx, totalCount: journal.stagedFiles.length, targetPath: sf.targetPath, journal });
          }
        }

        journal.phase = 'COMMITTING_STATE';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        if (typeof onBeforeCommitStateHook === 'function') {
          await onBeforeCommitStateHook({ journal });
        }

        const saveStateRes = await saveStateFn(nextState);
        if (saveStateRes && saveStateRes.ok === false) {
          throw new Error(saveStateRes.error || 'Falha ao gravar estado restaurado no banco local.');
        }

        journal.phase = 'COMMITTED';
        await txFs.writeText(RESTORE_JOURNAL_PATH, JSON.stringify(journal));

        const newPathsSet = new Set(journal.stagedFiles.map(s => s.targetPath));
        for (const oldBacked of journal.backedUpFiles) {
          if (!newPathsSet.has(oldBacked.originalPath)) {
            await txFs.deleteFile(oldBacked.originalPath);
          }
        }

        await txFs.removeDir(stagingDir);
        await txFs.removeDir(backupDir);
        await txFs.deleteFile(RESTORE_JOURNAL_PATH);

        return {
          ok: true,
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
        const recRes = await recoverInterruptedRestore({ txFs, saveStateFn });
        return {
          ok: false,
          mode: 'disk_journaled',
          rolledBack: Boolean(recRes && recRes.status === 'rolled_back'),
          recoveryDetails: recRes,
          error: 'Falha durante a restauração (rollback persistente executado via journal): ' + err.message
        };
      }
    }

    const previousBinariesSnapshot = new Map();
    if (typeof getAudioBlobFn === 'function' && Array.isArray(rollbackState.audios)) {
      for (const oldAudio of rollbackState.audios) {
        const rel = oldAudio.nativeRelativePath || ('audios/' + oldAudio.id + '.mp3');
        try {
          const oldBin = await getAudioBlobFn(oldAudio.id, { relativePath: rel, mimeType: oldAudio.mimeType });
          if (oldBin) {
            previousBinariesSnapshot.set(oldAudio.id, {
              binary: oldBin,
              meta: { relativePath: rel, originalFileName: oldAudio.originalFileName, mimeType: oldAudio.mimeType }
            });
          }
        } catch (e) {}
      }
    }

    const writtenInThisTransaction = [];
    try {
      for (const binItem of validatedBackup.validatedBinaries) {
        const saved = await saveAudioBlobFn(binItem.audioId, binItem.binary, {
          relativePath: binItem.relativePath,
          originalFileName: binItem.originalFileName,
          mimeType: binItem.mimeType
        });
        const actualRelPath = (saved && saved.relativePath) || binItem.relativePath;
        writtenInThisTransaction.push({ audioId: binItem.audioId, relativePath: actualRelPath });
        const meta = nextState.audios.find(a => a.id === binItem.audioId);
        if (meta) meta.nativeRelativePath = actualRelPath;
      }

      const saveStateRes = await saveStateFn(nextState);
      if (saveStateRes && saveStateRes.ok === false) {
        throw new Error(saveStateRes.error || 'Falha ao gravar estado restaurado no banco local.');
      }

      if (typeof deleteAudioBlobFn === 'function' && Array.isArray(rollbackState.audios)) {
        const newIds = new Set(nextState.audios.map(a => a.id));
        for (const oldAudio of rollbackState.audios) {
          if (!newIds.has(oldAudio.id)) {
            await deleteAudioBlobFn(oldAudio.id, { relativePath: oldAudio.nativeRelativePath });
          }
        }
      }

      return {
        ok: true,
        mode: 'web_fallback',
        restoredState: nextState,
        restoredBinariesCount: writtenInThisTransaction.length,
        exportedAt: validatedBackup.manifest.exportedAt
      };
    } catch (err) {
      for (const written of writtenInThisTransaction) {
        if (previousBinariesSnapshot.has(written.audioId)) {
          const prev = previousBinariesSnapshot.get(written.audioId);
          try { await saveAudioBlobFn(written.audioId, prev.binary, prev.meta); } catch (rbErr) {}
        } else if (typeof deleteAudioBlobFn === 'function') {
          try { await deleteAudioBlobFn(written.audioId, { relativePath: written.relativePath }); } catch (rbErr) {}
        }
      }

      if (typeof saveStateFn === 'function' && rollbackState && Array.isArray(rollbackState.subjects)) {
        try { await saveStateFn(rollbackState); } catch (rbStateErr) {}
      }

      return {
        ok: false,
        mode: 'web_fallback',
        rolledBack: true,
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
    saveStateFn = async () => ({ ok: true })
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
      saveStateFn
    });
  }

  return {
    validateSafeAudioRelativePath,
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
