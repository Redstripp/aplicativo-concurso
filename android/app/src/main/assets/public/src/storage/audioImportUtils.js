/**
 * src/storage/audioImportUtils.js
 * ============================================================================
 * UTILITÁRIOS DE IMPORTAÇÃO SEGURA DE ÁUDIOS (MAGIC BYTES, STREAMING & ERROS)
 * ============================================================================
 * - Identifica formato real pelos magic bytes (MP3/ID3, MP3 frame sync, M4A/MP4,
 *   WAV, OGG/OPUS, AAC ADTS, FLAC), sem depender de MIME ou extensão do provedor.
 * - Mapeia códigos de erro de importação para mensagens claras ao usuário.
 * - Executa o pipeline transacional de importação em blocos (staging -> SHA-256 ->
 *   validação de tamanho/formato/duração local -> commit atômico -> limpeza em falha).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AudioImportUtils = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SUPPORTED_FORMATS = Object.freeze(['MP3', 'M4A', 'AAC', 'WAV', 'OGG', 'FLAC']);

  function detectAudioFormatFromBytes(bytesInput, fallbackFileName = '', reportedMime = '') {
    const bytes = bytesInput instanceof Uint8Array
      ? bytesInput
      : (typeof Buffer !== 'undefined' && Buffer.isBuffer(bytesInput) ? new Uint8Array(bytesInput) : new Uint8Array(0));

    if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      return { format: 'MP3', extension: 'mp3', mimeType: 'audio/mpeg', detectedBy: 'magic_bytes' };
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
    ) {
      return { format: 'WAV', extension: 'wav', mimeType: 'audio/wav', detectedBy: 'magic_bytes' };
    }
    if (bytes.length >= 4 && bytes[0] === 0x4F && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
      return { format: 'OGG', extension: 'ogg', mimeType: 'audio/ogg', detectedBy: 'magic_bytes' };
    }
    if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4C && bytes[2] === 0x61 && bytes[3] === 0x43) {
      return { format: 'FLAC', extension: 'flac', mimeType: 'audio/flac', detectedBy: 'magic_bytes' };
    }
    if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      return { format: 'M4A', extension: 'm4a', mimeType: 'audio/mp4', detectedBy: 'magic_bytes' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && (bytes[1] === 0xF1 || bytes[1] === 0xF9)) {
      return { format: 'AAC', extension: 'aac', mimeType: 'audio/aac', detectedBy: 'magic_bytes' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0 && (bytes[1] & 0x06) !== 0x00) {
      return { format: 'MP3', extension: 'mp3', mimeType: 'audio/mpeg', detectedBy: 'magic_bytes' };
    }

    return {
      format: 'UNKNOWN',
      extension: 'bin',
      mimeType: (reportedMime && reportedMime !== 'application/octet-stream') ? reportedMime : 'application/octet-stream',
      detectedBy: 'none',
      fallbackFileName
    };
  }

  function formatImportErrorMessage(errorCode, fileName = 'arquivo', detail = '') {
    const label = `"${fileName}"`;
    switch (errorCode) {
      case 'DRIVE_ACCESS_FAILED':
        return `Não foi possível acessar o arquivo ${label} no Google Drive ou provedor.`;
      case 'PROVIDER_STREAM_INTERRUPTED':
        return `O download do provedor foi interrompido ao copiar ${label}.`;
      case 'EMPTY_FILE':
        return `O arquivo ${label} está vazio (0 bytes).`;
      case 'CORRUPTED_FILE':
        return `O arquivo ${label} está corrompido e não pode ser importado.`;
      case 'UNSUPPORTED_FORMAT':
        return `Formato não suportado para ${label}.`;
      case 'DURATION_UNREADABLE':
        return `Não foi possível determinar a duração real de ${label}.`;
      case 'INSUFFICIENT_SPACE':
        return `Espaço insuficiente no aparelho para copiar ${label}.`;
      case 'PERMISSION_DENIED':
        return `Permissão de leitura indisponível para ${label}.`;
      case 'COPY_FAILED':
      default:
        return detail ? `Falha durante a cópia de ${label}: ${detail}` : `Falha durante a cópia de ${label}.`;
    }
  }

  async function computeSha256Hex(uint8Array) {
    if (typeof require === 'function' && typeof window === 'undefined') {
      const crypto = require('crypto');
      return crypto.createHash('sha256').update(Buffer.from(uint8Array)).digest('hex');
    }
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const hashBuf = await crypto.subtle.digest('SHA-256', uint8Array);
      return Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    throw new Error('SHA-256 indisponível neste ambiente.');
  }

  /**
   * Pipeline transacional de importação em blocos (para Web / testes comportamentais em disco).
   * Espelha exatamente o fluxo de AudioImportManager.java:
   * staging -> streaming + SHA-256 -> validação de tamanho -> magic bytes -> duração local (primário + fallback) -> commit atômico -> limpeza em falha.
   */
  async function importAudioStreamTransactional({
    audioId,
    originalFileName = 'audio_sem_nome',
    reportedMimeType = '',
    reportedSizeBytes = -1,
    readChunksAsyncIterable,
    txFs,
    checkCapacityFn = null,
    primaryDurationProbeFn,
    fallbackDurationProbeFn = null
  }) {
    const txId = 'imp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const id = audioId || ('aud_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
    const stagingDir = `import_staging/${txId}`;
    const tempPath = `${stagingDir}/${id}.tmp`;

    try {
      if (typeof checkCapacityFn === 'function') {
        const cap = await checkCapacityFn(reportedSizeBytes > 0 ? reportedSizeBytes : 1024 * 1024);
        if (cap && cap.hasEnoughSpace === false) {
          return {
            ok: false,
            errorCode: 'INSUFFICIENT_SPACE',
            errorMessage: formatImportErrorMessage('INSUFFICIENT_SPACE', originalFileName)
          };
        }
      }

      if (!readChunksAsyncIterable) {
        return {
          ok: false,
          errorCode: 'DRIVE_ACCESS_FAILED',
          errorMessage: formatImportErrorMessage('DRIVE_ACCESS_FAILED', originalFileName)
        };
      }

      // 1. Leitura em blocos (streaming) com detecção de interrupção
      const chunks = [];
      let totalBytes = 0;
      try {
        for await (const chunk of readChunksAsyncIterable) {
          const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          chunks.push(u8);
          totalBytes += u8.length;
        }
      } catch (streamErr) {
        const code = (streamErr && streamErr.code) || 'PROVIDER_STREAM_INTERRUPTED';
        await txFs.deleteFile(tempPath);
        await txFs.removeDir(stagingDir);
        return {
          ok: false,
          errorCode: code,
          errorMessage: formatImportErrorMessage(code, originalFileName, streamErr && streamErr.message)
        };
      }

      if (totalBytes <= 0) {
        await txFs.removeDir(stagingDir);
        return {
          ok: false,
          errorCode: 'EMPTY_FILE',
          errorMessage: formatImportErrorMessage('EMPTY_FILE', originalFileName)
        };
      }

      if (reportedSizeBytes > 0 && totalBytes < reportedSizeBytes) {
        await txFs.removeDir(stagingDir);
        return {
          ok: false,
          errorCode: 'PROVIDER_STREAM_INTERRUPTED',
          errorMessage: formatImportErrorMessage('PROVIDER_STREAM_INTERRUPTED', originalFileName)
        };
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of chunks) {
        combined.set(c, offset);
        offset += c.length;
      }

      // 2. Grava arquivo na área temporária privada (staging)
      try {
        await txFs.writeBinary(tempPath, combined);
      } catch (writeErr) {
        await txFs.deleteFile(tempPath);
        await txFs.removeDir(stagingDir);
        const isSpace = writeErr && /ENOSPC|QuotaExceeded|space/i.test(writeErr.message || '');
        const code = isSpace ? 'INSUFFICIENT_SPACE' : 'COPY_FAILED';
        return {
          ok: false,
          errorCode: code,
          errorMessage: formatImportErrorMessage(code, originalFileName, writeErr.message)
        };
      }

      // 3. Calcula SHA-256 real do conteúdo copiado
      const contentHash = await computeSha256Hex(combined);

      // 4. Detecta formato real pelos magic bytes (não rejeita MIME genérico/ausente nem nome sem extensão)
      const detected = detectAudioFormatFromBytes(combined, originalFileName, reportedMimeType);

      // 5. Calcula duração real A PARTIR DO ARQUIVO LOCAL (primário + fallback, sem duração fictícia de 1s!)
      let durationSec = 0;
      let durationSource = 'primary';
      if (typeof primaryDurationProbeFn === 'function') {
        const res = await primaryDurationProbeFn(tempPath, combined, detected);
        if (typeof res === 'number' && isFinite(res) && res > 0) durationSec = res;
      }
      if (durationSec <= 0 && typeof fallbackDurationProbeFn === 'function') {
        const resFb = await fallbackDurationProbeFn(tempPath, combined, detected);
        if (typeof resFb === 'number' && isFinite(resFb) && resFb > 0) {
          durationSec = resFb;
          durationSource = 'fallback';
        }
      }

      if (durationSec <= 0 || !isFinite(durationSec)) {
        await txFs.deleteFile(tempPath);
        await txFs.removeDir(stagingDir);
        const code = detected.format === 'UNKNOWN' ? 'UNSUPPORTED_FORMAT' : 'CORRUPTED_FILE';
        return {
          ok: false,
          errorCode: code,
          errorMessage: formatImportErrorMessage(code, originalFileName)
        };
      }

      // 6. Commit seguro para audios/<id>.<ext> via rename atômico por arquivo
      const finalRelativePath = `audios/${id}.${detected.extension}`;
      await txFs.renameFileAtomic(tempPath, finalRelativePath);
      await txFs.removeDir(stagingDir);

      const customName = originalFileName.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim() || originalFileName;
      return {
        ok: true,
        id,
        originalFileName,
        customName,
        nativeRelativePath: finalRelativePath,
        mimeType: detected.mimeType,
        detectedFormat: detected.format,
        fileSize: totalBytes,
        duration: Number(durationSec.toFixed(2)),
        durationSource,
        contentHash
      };
    } catch (err) {
      await txFs.deleteFile(tempPath).catch(() => {});
      await txFs.removeDir(stagingDir).catch(() => {});
      return {
        ok: false,
        errorCode: 'COPY_FAILED',
        errorMessage: formatImportErrorMessage('COPY_FAILED', originalFileName, err && err.message)
      };
    }
  }

  return {
    SUPPORTED_FORMATS,
    detectAudioFormatFromBytes,
    formatImportErrorMessage,
    computeSha256Hex,
    importAudioStreamTransactional
  };
});
