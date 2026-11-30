/**
 * src/storage/zipArchive.js
 * ============================================================================
 * LEITOR E ESCRITOR DE PACOTES .ZIP 100% OFFLINE (ZERO CDN / ZERO JSZIP EXTERNO)
 * ============================================================================
 * Implementa o padrão PKZIP (Store - método 0) com verificação integral de CRC-32
 * em JavaScript puro, compatível com Windows Explorer, Android, macOS, Linux e
 * Python zipfile. Ideal para arquivos de áudio (MP3, M4A, AAC, OGG), que já são
 * binários comprimidos e não exigem recompressão pesada em dispositivos móveis.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ZipArchive = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CRC_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(String(str));
    }
    return Uint8Array.from(Buffer.from(String(str), 'utf-8'));
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(bytes);
    }
    return Buffer.from(bytes).toString('utf-8');
  }

  /**
   * Cria um arquivo .ZIP válido (Uint8Array) a partir de entradas [{ name, data: Uint8Array | string }].
   */
  function createZipBytes(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = encodeUtf8(entry.name);
      const dataBytes = entry.data instanceof Uint8Array
        ? entry.data
        : (typeof entry.data === 'string' ? encodeUtf8(entry.data) : new Uint8Array(entry.data));

      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      // Local File Header (30 bytes + filename)
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034B50, true); // Local file header signature
      lv.setUint16(4, 20, true);         // Version needed (2.0)
      lv.setUint16(6, 0x0800, true);     // UTF-8 flag
      lv.setUint16(8, 0, true);          // Compression method: 0 (Store)
      lv.setUint16(10, 0, true);         // Mod time
      lv.setUint16(12, 0x5421, true);    // Mod date
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);         // Extra field length
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, dataBytes);

      // Central Directory Header (46 bytes + filename)
      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014B50, true); // Central file header signature
      cv.setUint16(4, 20, true);         // Version made by
      cv.setUint16(6, 20, true);         // Version needed
      cv.setUint16(8, 0x0800, true);     // UTF-8 flag
      cv.setUint16(10, 0, true);         // Compression method: 0 (Store)
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x5421, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);    // Relative offset of local header
      centralHeader.set(nameBytes, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + dataBytes.length;
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;
    for (const cp of centralParts) centralDirSize += cp.length;

    // End of Central Directory Record (22 bytes)
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralDirSize, true);
    ev.setUint32(16, centralDirOffset, true);
    ev.setUint16(20, 0, true);

    const totalLen = offset + centralDirSize + eocd.length;
    const result = new Uint8Array(totalLen);
    let pos = 0;
    for (const part of localParts) { result.set(part, pos); pos += part.length; }
    for (const cp of centralParts) { result.set(cp, pos); pos += cp.length; }
    result.set(eocd, pos);
    return result;
  }

  const DEFAULT_ZIP_LIMITS = Object.freeze({
    maxZipBytes: 512 * 1024 * 1024,          // 512 MB tamanho máximo do arquivo ZIP
    maxEntries: 2000,                        // Máximo de 2.000 arquivos no pacote
    maxEntryBytes: 150 * 1024 * 1024,        // 150 MB por arquivo individual
    maxTotalExtractedBytes: 512 * 1024 * 1024 // 512 MB total acumulado extraído
  });

  function resolveZipLimits(customLimits = null) {
    const src = (customLimits && typeof customLimits === 'object') ? customLimits : {};
    return {
      maxZipBytes: Math.max(1, Number(src.maxZipBytes) || DEFAULT_ZIP_LIMITS.maxZipBytes),
      maxEntries: Math.max(1, Number(src.maxEntries) || DEFAULT_ZIP_LIMITS.maxEntries),
      maxEntryBytes: Math.max(1, Number(src.maxEntryBytes) || DEFAULT_ZIP_LIMITS.maxEntryBytes),
      maxTotalExtractedBytes: Math.max(1, Number(src.maxTotalExtractedBytes) || DEFAULT_ZIP_LIMITS.maxTotalExtractedBytes)
    };
  }

  function makeZipError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  /**
   * Lê e valida integralmente um arquivo .ZIP (ArrayBuffer ou Uint8Array) aplicando:
   * - Limites explícitos configuráveis (ZIP total, qtd de arquivos, arquivo individual, total extraído)
   * - Rejeição de nomes duplicados
   * - Validação cruzada de cabeçalhos central e local (método, nome, tamanhos e CRC-32)
   * - Detecção de sobreposição de faixas de dados
   * - Views zero-copy (subarray) para evitar duplicação de RAM em dispositivos móveis.
   */
  function parseZipBytes(bufferOrBytes, options = {}) {
    const limits = resolveZipLimits(options && (options.limits || options));
    const copySlices = Boolean(options && options.copySlices);
    const bytes = bufferOrBytes instanceof Uint8Array ? bufferOrBytes : new Uint8Array(bufferOrBytes);

    if (bytes.length > limits.maxZipBytes) {
      throw makeZipError(
        'ZIP_LIMIT_EXCEEDED',
        `Tamanho do arquivo ZIP (${bytes.length} bytes) excede o limite máximo permitido (${limits.maxZipBytes} bytes).`
      );
    }
    if (bytes.length < 22) {
      throw makeZipError('ZIP_CORRUPT', 'Arquivo ZIP inválido ou truncado.');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // Localiza assinatura EOCD (0x06054b50) a partir do final do arquivo
    let eocdOffset = -1;
    const minSearch = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minSearch; i--) {
      if (view.getUint32(i, true) === 0x06054B50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) {
      throw makeZipError('ZIP_CORRUPT', 'Assinatura ZIP (EOCD) não encontrada: arquivo corrompido.');
    }

    const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const centralDirSize = view.getUint32(eocdOffset + 12, true);
    const centralDirOffset = view.getUint32(eocdOffset + 16, true);

    if (entriesOnDisk !== totalEntries) {
      throw makeZipError('ZIP_CORRUPT', 'Cabeçalho EOCD inconsistente (contagem de entradas divergente).');
    }
    if (totalEntries > limits.maxEntries) {
      throw makeZipError(
        'ZIP_LIMIT_EXCEEDED',
        `Quantidade de arquivos no ZIP (${totalEntries}) excede o limite máximo permitido (${limits.maxEntries}).`
      );
    }
    if (centralDirOffset + centralDirSize > eocdOffset) {
      throw makeZipError('ZIP_CORRUPT', 'Diretório central ZIP fora dos limites do arquivo.');
    }

    const filesMap = new Map();
    const seenNormalizedNames = new Set();
    const dataRanges = [];
    let totalExtractedBytes = 0;

    let ptr = centralDirOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (ptr + 46 > centralDirOffset + centralDirSize || view.getUint32(ptr, true) !== 0x02014B50) {
        throw makeZipError('ZIP_CORRUPT', 'Cabeçalho do diretório central ZIP corrompido.');
      }
      const method = view.getUint16(ptr + 10, true);
      if (method !== 0) {
        throw makeZipError(
          'ZIP_UNSUPPORTED_METHOD',
          `Método de compressão ZIP (${method}) não suportado offline sem descompressor externo. Utilize backups gerados pelo aplicativo.`
        );
      }
      const expectedCrc = view.getUint32(ptr + 16, true);
      const compSize = view.getUint32(ptr + 20, true);
      const uncompSize = view.getUint32(ptr + 24, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localHeaderOffset = view.getUint32(ptr + 42, true);

      if (compSize !== uncompSize) {
        throw makeZipError('ZIP_HEADER_MISMATCH', 'Tamanho comprimido e descomprimido divergem em entrada STORED (método 0).');
      }
      if (ptr + 46 + nameLen + extraLen + commentLen > centralDirOffset + centralDirSize) {
        throw makeZipError('ZIP_CORRUPT', 'Entrada do diretório central excede os limites do cabeçalho.');
      }

      const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
      const fileName = decodeUtf8(nameBytes);
      const normalizedKey = fileName.replace(/\\/g, '/');

      if (!fileName || filesMap.has(fileName) || seenNormalizedNames.has(normalizedKey)) {
        throw makeZipError('ZIP_DUPLICATE_ENTRY', `Entrada duplicada ou inválida detectada no ZIP: "${fileName}"`);
      }

      if (uncompSize > limits.maxEntryBytes) {
        throw makeZipError(
          'ZIP_LIMIT_EXCEEDED',
          `Arquivo "${fileName}" (${uncompSize} bytes) excede o limite individual permitido (${limits.maxEntryBytes} bytes).`
        );
      }
      totalExtractedBytes += uncompSize;
      if (totalExtractedBytes > limits.maxTotalExtractedBytes) {
        throw makeZipError(
          'ZIP_LIMIT_EXCEEDED',
          `Total de bytes extraídos do ZIP (${totalExtractedBytes} bytes) excede o limite máximo permitido (${limits.maxTotalExtractedBytes} bytes).`
        );
      }

      if (localHeaderOffset + 30 > centralDirOffset || view.getUint32(localHeaderOffset, true) !== 0x04034B50) {
        throw makeZipError('ZIP_CORRUPT', `Cabeçalho local corrompido para "${fileName}".`);
      }

      const localFlags = view.getUint16(localHeaderOffset + 6, true);
      const localMethod = view.getUint16(localHeaderOffset + 8, true);
      const localCrc = view.getUint32(localHeaderOffset + 14, true);
      const localCompSize = view.getUint32(localHeaderOffset + 18, true);
      const localUncompSize = view.getUint32(localHeaderOffset + 22, true);
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);

      if (localMethod !== method) {
        throw makeZipError('ZIP_HEADER_MISMATCH', `Método divergente entre cabeçalho local e central para "${fileName}".`);
      }
      if (localHeaderOffset + 30 + localNameLen + localExtraLen > centralDirOffset) {
        throw makeZipError('ZIP_CORRUPT', `Cabeçalho local truncado para "${fileName}".`);
      }
      const localFileName = decodeUtf8(bytes.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen));
      if (localFileName !== fileName) {
        throw makeZipError('ZIP_HEADER_MISMATCH', `Nome divergente entre cabeçalho local ("${localFileName}") e central ("${fileName}").`);
      }
      const hasDataDescriptor = (localFlags & 0x0008) !== 0;
      if (!hasDataDescriptor) {
        if (localCrc !== expectedCrc || localCompSize !== compSize || localUncompSize !== uncompSize) {
          throw makeZipError('ZIP_HEADER_MISMATCH', `Metadados (CRC/tamanho) divergem entre cabeçalho local e central para "${fileName}".`);
        }
      }

      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compSize;

      if (dataEnd > centralDirOffset || dataEnd > bytes.length) {
        throw makeZipError('ZIP_CORRUPT', `Dados truncados no ZIP para "${fileName}".`);
      }

      for (const prevRange of dataRanges) {
        if (dataStart < prevRange.end && dataEnd > prevRange.start) {
          throw makeZipError('ZIP_OVERLAPPING_ENTRIES', `Sobreposição de faixas de dados detectada no ZIP para "${fileName}".`);
        }
      }
      dataRanges.push({ start: dataStart, end: dataEnd });

      // View zero-copy por padrão para reduzir consumo de RAM pela metade em celulares
      const fileData = copySlices ? bytes.slice(dataStart, dataEnd) : bytes.subarray(dataStart, dataEnd);
      const actualCrc = crc32(fileData);
      if (actualCrc !== expectedCrc) {
        throw makeZipError('ZIP_CRC_MISMATCH', `Falha de integridade CRC-32 no arquivo "${fileName}" (backup corrompido).`);
      }

      filesMap.set(fileName, fileData);
      seenNormalizedNames.add(normalizedKey);
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    return {
      files: filesMap,
      totalExtractedBytes,
      entriesCount: filesMap.size,
      getText: (name) => {
        const d = filesMap.get(name);
        return d ? decodeUtf8(d) : null;
      },
      getBytes: (name) => filesMap.get(name) || null
    };
  }

  return {
    DEFAULT_ZIP_LIMITS,
    resolveZipLimits,
    crc32,
    createZipBytes,
    parseZipBytes
  };
});