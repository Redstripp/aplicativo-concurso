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

  /**
   * Lê e valida integralmente (incluindo verificação de CRC-32 de cada entrada) um arquivo .ZIP (ArrayBuffer ou Uint8Array).
   */
  function parseZipBytes(bufferOrBytes) {
    const bytes = bufferOrBytes instanceof Uint8Array ? bufferOrBytes : new Uint8Array(bufferOrBytes);
    if (bytes.length < 22) {
      throw new Error('Arquivo ZIP inválido ou truncado.');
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
      throw new Error('Assinatura ZIP (EOCD) não encontrada: arquivo corrompido.');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const centralDirOffset = view.getUint32(eocdOffset + 16, true);
    const filesMap = new Map();

    let ptr = centralDirOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014B50) {
        throw new Error('Cabeçalho do diretório central ZIP corrompido.');
      }
      const method = view.getUint16(ptr + 10, true);
      if (method !== 0) {
        throw new Error(`Método de compressão ZIP (${method}) não suportado offline sem descompressor externo. Utilize backups gerados pelo aplicativo.`);
      }
      const expectedCrc = view.getUint32(ptr + 16, true);
      const compSize = view.getUint32(ptr + 20, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localHeaderOffset = view.getUint32(ptr + 42, true);

      const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
      const fileName = decodeUtf8(nameBytes);

      if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034B50) {
        throw new Error(`Cabeçalho local corrompido para "${fileName}".`);
      }
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compSize;

      if (dataEnd > bytes.length) {
        throw new Error(`Dados truncados no ZIP para "${fileName}".`);
      }

      const fileData = bytes.slice(dataStart, dataEnd);
      const actualCrc = crc32(fileData);
      if (actualCrc !== expectedCrc) {
        throw new Error(`Falha de integridade CRC-32 no arquivo "${fileName}" (backup corrompido).`);
      }

      filesMap.set(fileName, fileData);
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    return {
      files: filesMap,
      getText: (name) => {
        const d = filesMap.get(name);
        return d ? decodeUtf8(d) : null;
      },
      getBytes: (name) => filesMap.get(name) || null
    };
  }

  return {
    crc32,
    createZipBytes,
    parseZipBytes
  };
});
