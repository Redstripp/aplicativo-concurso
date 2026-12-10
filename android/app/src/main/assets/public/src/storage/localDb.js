/**
 * src/storage/localDb.js
 * ============================================================================
 * MÓDULO 2 (PARTE A) — ARMAZENAMENTO NATIVO REAL, CACHE LRU LIMITADO E PERSISTÊNCIA HONESTA
 * ============================================================================
 * Melhorias da Auditoria 2:
 * 1. Cache LRU limitado em RAM (máx. 3 arquivos ou 20 MB), evitando manter toda
 *    a biblioteca de áudios carregada na memória RAM (leitura sob demanda).
 * 2. Persistência honesta: nunca retorna `{ ok: true }` quando o banco IndexedDB,
 *    localStorage e Filesystem estão indisponíveis (exceto quando explicitamente
 *    habilitado via `setMemoryBackendAllowedForTests(true)` em ambiente Node.js).
 * 3. `deleteAudioBlob` retorna resultado estruturado `{ ok, error }` sem silenciar falhas.
 * 4. `cleanupOrphanAudioFiles(validRelativePaths)` para limpeza de arquivos órfãos em disco.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LocalDB = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DB_NAME = 'AudioConcursosDB_v2';
  const DB_VERSION = 1;
  const STATE_STORE = 'app_state';
  const AUDIO_BLOBS_STORE = 'audio_files';
  const FALLBACK_LS_KEY = 'audioconcursos_state_backup_v2';

  const MAX_RAM_CACHE_ITEMS = 3;
  const MAX_RAM_CACHE_BYTES = 20 * 1024 * 1024; // 20 MB

  const PLATFORM_STORAGE_SPEC = Object.freeze({
    android: {
      capacitorDirectoryEnum: 'DATA',
      nativePathDescription: 'context.getFilesDir() -> /data/user/0/<app_id>/files/audios/',
      preservationPolicy: 'Armazenamento privado interno via @capacitor/filesystem (Directory.Data).',
      backupInclusion: 'Lido sob demanda via Filesystem.readFile e empacotado no backup .zip.'
    },
    ios: {
      capacitorDirectoryEnum: 'LIBRARY_NO_CLOUD',
      nativePathDescription: 'Library/NoCloud/audios/ (NSURLIsExcludedFromBackupKey=true)',
      preservationPolicy: 'Armazenamento privado local via @capacitor/filesystem (Directory.LibraryNoCloud).',
      backupInclusion: 'Lido sob demanda via Filesystem.readFile e empacotado no backup .zip.'
    },
    web: {
      capacitorDirectoryEnum: 'INDEXED_DB',
      nativePathDescription: 'IndexedDB (AudioConcursosDB_v2 -> audio_files) com StorageManager.persist()',
      preservationPolicy: 'Armazenamento web persistente (fallback exclusivo para navegador).',
      backupInclusion: 'Lido sob demanda do IndexedDB e incluído no backup .zip.'
    }
  });

  let dbInstance = null;
  let memoryState = null;
  let simulatedQuotaLimitBytes = null;
  // Permite backend em memória apenas em testes unitários Node.js (nunca em produção no browser/app!)
  let allowMemoryFallbackForTests = (typeof window === 'undefined' && typeof process !== 'undefined' && Boolean(process.versions && process.versions.node));

  // Cache LRU limitado para leitura rápida sem estourar a RAM do celular
  const lruAudioCache = new Map(); // audioId -> { blob, sizeBytes }
  let lruTotalBytes = 0;
  const activeOperationLocks = new Set();

  function beginOperationLock(opName) {
    if (opName) activeOperationLocks.add(String(opName));
  }

  function endOperationLock(opName) {
    if (opName) activeOperationLocks.delete(String(opName));
  }

  function hasActiveOperationLock() {
    return activeOperationLocks.size > 0;
  }

  function getActiveOperationLocks() {
    return Array.from(activeOperationLocks);
  }

  function getBinarySize(bin) {
    return (bin && (bin.size || bin.byteLength)) || 0;
  }

  function lruSet(audioId, bin) {
    const sizeBytes = getBinarySize(bin);
    if (sizeBytes > MAX_RAM_CACHE_BYTES) return; // Arquivos muito grandes nunca ficam presos em RAM
    if (lruAudioCache.has(audioId)) {
      lruTotalBytes -= lruAudioCache.get(audioId).sizeBytes;
      lruAudioCache.delete(audioId);
    }
    lruAudioCache.set(audioId, { blob: bin, sizeBytes });
    lruTotalBytes += sizeBytes;
    // Evict entradas mais antigas enquanto exceder limite de quantidade ou bytes
    while (lruAudioCache.size > MAX_RAM_CACHE_ITEMS || lruTotalBytes > MAX_RAM_CACHE_BYTES) {
      const oldestKey = lruAudioCache.keys().next().value;
      if (!oldestKey) break;
      lruTotalBytes -= lruAudioCache.get(oldestKey).sizeBytes;
      lruAudioCache.delete(oldestKey);
    }
  }

  function lruGet(audioId) {
    if (!lruAudioCache.has(audioId)) return null;
    const entry = lruAudioCache.get(audioId);
    lruAudioCache.delete(audioId);
    lruAudioCache.set(audioId, entry); // Move para mais recente
    return entry.blob;
  }

  function lruDelete(audioId) {
    if (!lruAudioCache.has(audioId)) return;
    lruTotalBytes -= lruAudioCache.get(audioId).sizeBytes;
    lruAudioCache.delete(audioId);
  }

  function lruClear() {
    lruAudioCache.clear();
    lruTotalBytes = 0;
  }

  // Armazenamento em memória usado exclusivamente em testes Node.js (onde não existe IndexedDB nem Filesystem)
  const testOnlyMemoryBlobs = new Map();

  function setMemoryBackendAllowedForTests(allowed) {
    allowMemoryFallbackForTests = Boolean(allowed);
  }

  function getCapacitorEnv(customEnv = null) {
    return customEnv || (typeof window !== 'undefined' && window.Capacitor ? window.Capacitor : null);
  }

  function resolvePlatformStorageTarget(customEnv = null) {
    const cap = getCapacitorEnv(customEnv);
    if (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) {
      const platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'android';
      if (platform === 'ios') {
        return { mode: 'native', platform: 'ios', directory: 'LIBRARY_NO_CLOUD', baseFolder: 'audios', spec: PLATFORM_STORAGE_SPEC.ios };
      }
      return { mode: 'native', platform: 'android', directory: 'DATA', baseFolder: 'audios', spec: PLATFORM_STORAGE_SPEC.android };
    }
    return { mode: 'web', platform: 'web', directory: 'INDEXED_DB', baseFolder: 'audio_files', spec: PLATFORM_STORAGE_SPEC.web };
  }

  function sanitizeExtension(originalFileName, mimeType) {
    if (originalFileName && originalFileName.includes('.')) {
      const ext = originalFileName.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
      if (ext && ext.length <= 5) return ext;
    }
    if (mimeType && mimeType.includes('wav')) return 'wav';
    if (mimeType && (mimeType.includes('mp4') || mimeType.includes('m4a'))) return 'm4a';
    if (mimeType && mimeType.includes('aac')) return 'aac';
    if (mimeType && mimeType.includes('ogg')) return 'ogg';
    return 'mp3';
  }

  const SAFE_STORAGE_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
  const ALLOWED_TX_ROOTS = ['audios/', 'restore_tx/', 'restore_staging/', 'restore_backup/', 'audios_quarantine/'];

  function validateSafeStorageId(id, label = 'audioId') {
    if (typeof id !== 'string') {
      throw new Error(`${label} inválido: deve ser texto.`);
    }
    const clean = id.trim();
    if (!SAFE_STORAGE_ID_REGEX.test(clean) || clean === '.' || clean === '..' || clean === '__proto__' || clean === 'constructor' || clean === 'prototype') {
      throw new Error(`${label} inseguro ou inválido: "${id}"`);
    }
    return clean;
  }

  function validateSafeRelativeStoragePath(relPath, allowedRoots = ['audios/']) {
    const p = String(relPath || '').trim();
    if (!p || p.includes('..') || p.includes('\\') || p.startsWith('/') || p.includes('\0')) {
      throw new Error(`Caminho de armazenamento inseguro (path traversal bloqueado): "${relPath}"`);
    }
    const okRoot = allowedRoots.some(root => p.startsWith(root) && p.length > root.length);
    if (!okRoot) {
      throw new Error(`Caminho fora dos diretórios permitidos: "${relPath}"`);
    }
    return p;
  }

  function buildRelativeAudioPath(audioId, originalFileName, mimeType) {
    const safeId = validateSafeStorageId(audioId, 'audioId');
    return `audios/${safeId}.${sanitizeExtension(originalFileName, mimeType)}`;
  }

  function binaryToBase64(blobOrBuffer) {
    if (typeof Buffer !== 'undefined') {
      if (Buffer.isBuffer(blobOrBuffer)) return Promise.resolve(blobOrBuffer.toString('base64'));
      if (blobOrBuffer instanceof ArrayBuffer) return Promise.resolve(Buffer.from(blobOrBuffer).toString('base64'));
      if (ArrayBuffer.isView(blobOrBuffer)) {
        return Promise.resolve(Buffer.from(blobOrBuffer.buffer, blobOrBuffer.byteOffset, blobOrBuffer.byteLength).toString('base64'));
      }
      if (blobOrBuffer && blobOrBuffer.buffer instanceof ArrayBuffer) {
        return Promise.resolve(Buffer.from(blobOrBuffer.buffer, blobOrBuffer.byteOffset || 0, blobOrBuffer.byteLength || blobOrBuffer.buffer.byteLength).toString('base64'));
      }
    }
    if (typeof FileReader !== 'undefined' && typeof Blob !== 'undefined' && blobOrBuffer instanceof Blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const res = String(reader.result || '');
          const idx = res.indexOf(',');
          resolve(idx !== -1 ? res.slice(idx + 1) : res);
        };
        reader.onerror = reject;
        reader.readAsDataURL(blobOrBuffer);
      });
    }
    return Promise.resolve('');
  }

  function base64ToBinary(base64Str, mimeType = 'audio/mpeg') {
    if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
      return Buffer.from(base64Str, 'base64');
    }
    const raw = base64Str.includes(',') ? base64Str.split(',')[1] : base64Str;
    const clean = raw.replace(/\s+/g, '');
    const bstr = atob(clean);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) u8arr[n] = bstr.charCodeAt(n);
    return new Blob([u8arr], { type: mimeType });
  }

  function createPersistenceUnavailableError(message) {
    const err = new Error(message || 'Armazenamento persistente durável indisponível neste ambiente.');
    err.name = 'PersistenceUnavailableError';
    err.code = 'PERSISTENCE_UNAVAILABLE';
    return err;
  }

  async function checkDurablePersistenceAvailable(options = {}) {
    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    if (target.mode === 'native') {
      if (cap && cap.Plugins && cap.Plugins.Filesystem) {
        return { available: true, durable: true, backend: 'capacitor_filesystem', reason: 'Armazenamento nativo privado disponível.' };
      }
      return { available: false, durable: false, backend: 'none', reason: 'Plugin Capacitor Filesystem indisponível no ambiente nativo.' };
    }
    const db = await openDB();
    if (db) {
      return { available: true, durable: true, backend: 'indexeddb', reason: 'IndexedDB persistente disponível.' };
    }
    return { available: false, durable: false, backend: 'none', reason: 'Nenhum armazenamento durável (Filesystem ou IndexedDB) está disponível.' };
  }

  async function requestPersistentStorage(options = {}) {
    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    if (target.mode === 'native') {
      if (cap && cap.Plugins && cap.Plugins.Filesystem) {
        return { granted: true, durable: true, mode: 'capacitor_filesystem' };
      }
      return { granted: false, durable: false, mode: 'unavailable', error: 'Plugin Capacitor Filesystem indisponível.' };
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
        const already = typeof navigator.storage.persisted === 'function' ? await navigator.storage.persisted() : false;
        if (already) return { granted: true, durable: true, alreadyPersisted: true, mode: 'navigator.storage' };
        const granted = Boolean(await navigator.storage.persist());
        return { granted, durable: granted, alreadyPersisted: false, mode: 'navigator.storage' };
      }
    } catch (err) {
      return { granted: false, durable: false, error: err.message, mode: 'error' };
    }
    const db = await openDB();
    if (db) {
      return { granted: false, durable: true, mode: 'indexeddb_best_effort', reason: 'API navigator.storage.persist indisponível; usando IndexedDB em modo best-effort.' };
    }
    return { granted: false, durable: false, mode: 'unavailable', reason: 'Armazenamento persistente durável indisponível neste ambiente.' };
  }

  async function checkStorageCapacity(requiredBytes = 0, safetyMarginBytes = 5 * 1024 * 1024) {
    const needed = Math.max(0, Number(requiredBytes) || 0);
    const totalRequiredWithMargin = needed + Math.max(0, Number(safetyMarginBytes) || 0);

    if (simulatedQuotaLimitBytes !== null) {
      let currentUsed = 0;
      for (const blob of testOnlyMemoryBlobs.values()) {
        currentUsed += getBinarySize(blob);
      }
      const available = Math.max(0, simulatedQuotaLimitBytes - currentUsed);
      const hasEnoughSpace = available >= totalRequiredWithMargin;
      return {
        hasEnoughSpace, usedBytes: currentUsed, quotaBytes: simulatedQuotaLimitBytes,
        availableBytes: available, requiredBytes: needed, safetyMarginBytes,
        reason: hasEnoughSpace ? 'Espaço disponível suficiente.' : `Espaço insuficiente: necessário ${(totalRequiredWithMargin / (1024 * 1024)).toFixed(2)} MB, disponível ${(available / (1024 * 1024)).toFixed(2)} MB.`
      };
    }

    try {
      if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        const used = Number(est.usage) || 0;
        const quota = Number(est.quota) || 0;
        const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
        if (quota > 0) {
          const available = Math.max(0, quota - used);
          return {
            hasEnoughSpace: available >= totalRequiredWithMargin,
            usedBytes: used, quotaBytes: quota, availableBytes: available,
            persisted, requiredBytes: needed, safetyMarginBytes,
            reason: available >= totalRequiredWithMargin ? 'Espaço verificado.' : `Espaço insuficiente (${(available / (1024 * 1024)).toFixed(1)} MB livres).`
          };
        }
      }
    } catch (e) {}

    return { hasEnoughSpace: true, usedBytes: 0, quotaBytes: null, availableBytes: null, persisted: false, requiredBytes: needed, safetyMarginBytes, reason: 'Verificação delegada ao SO.' };
  }

  function setSimulatedQuotaLimitForTests(limitBytesOrNull) {
    simulatedQuotaLimitBytes = limitBytesOrNull;
  }

  function openDB() {
    if (dbInstance) return Promise.resolve(dbInstance);
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (ev) {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(STATE_STORE)) db.createObjectStore(STATE_STORE);
          if (!db.objectStoreNames.contains(AUDIO_BLOBS_STORE)) db.createObjectStore(AUDIO_BLOBS_STORE);
        };
        req.onsuccess = (ev) => { dbInstance = ev.target.result; resolve(dbInstance); };
        req.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    });
  }

  function serializeStateForLocalStorageMirror(state) {
    if (!state || typeof state !== 'object') return JSON.stringify(state);
    const stripDataUrl = (val) => (typeof val === 'string' && val.startsWith('data:') ? null : val);
    const mirror = {
      ...state,
      subjects: Array.isArray(state.subjects)
        ? state.subjects.map((s) => (s && typeof s === 'object' ? { ...s, coverImage: stripDataUrl(s.coverImage) } : s))
        : state.subjects,
      audios: Array.isArray(state.audios)
        ? state.audios.map((a) => (a && typeof a === 'object' ? { ...a, coverImage: stripDataUrl(a.coverImage) } : a))
        : state.audios
    };
    return JSON.stringify(mirror);
  }

  async function saveState(state, options = {}) {
    const requireDurable = Boolean(options && options.requireDurable);
    const serializedState = JSON.stringify(state);
    const db = await openDB();
    if (db) {
      return new Promise((resolve) => {
        try {
          const tx = db.transaction([STATE_STORE], 'readwrite');
          tx.objectStore(STATE_STORE).put(state, 'main');
          tx.oncomplete = () => {
            try {
              if (typeof localStorage !== 'undefined') {
                localStorage.setItem(FALLBACK_LS_KEY, serializeStateForLocalStorageMirror(state));
              }
            } catch (e) {}
            memoryState = JSON.parse(serializedState);
            resolve({ ok: true, durable: true, isPersistent: true, backend: 'indexeddb' });
          };
          tx.onerror = (ev) => {
            const err = ev && ev.target && ev.target.error;
            resolve({
              ok: false,
              durable: false,
              isPersistent: false,
              errorType: err && err.name === 'QuotaExceededError' ? 'QuotaExceededError' : 'StorageWriteError',
              error: err ? err.message : 'Falha ao gravar estado no IndexedDB.'
            });
          };
        } catch (e) {
          resolve({ ok: false, durable: false, isPersistent: false, errorType: e.name || 'Error', error: e.message });
        }
      });
    }

    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(FALLBACK_LS_KEY, serializedState);
        memoryState = JSON.parse(serializedState);
        return { ok: true, durable: true, isPersistent: true, backend: 'localstorage_fallback' };
      } catch (e) {
        try {
          localStorage.setItem(FALLBACK_LS_KEY, serializeStateForLocalStorageMirror(state));
          memoryState = JSON.parse(serializedState);
          return { ok: true, durable: true, isPersistent: true, backend: 'localstorage_fallback_light' };
        } catch (e2) {}
      }
    }

    if (allowMemoryFallbackForTests && !requireDurable) {
      memoryState = JSON.parse(JSON.stringify(state));
      return { ok: true, durable: false, isPersistent: false, backend: 'memory_test_only' };
    }

    return {
      ok: false,
      durable: false,
      isPersistent: false,
      errorType: 'PersistenceUnavailableError',
      error: 'Armazenamento persistente durável indisponível (IndexedDB e localStorage falharam).'
    };
  }

  async function loadState() {
    const db = await openDB();
    if (db) {
      const fromIdb = await new Promise((resolve) => {
        try {
          const tx = db.transaction([STATE_STORE], 'readonly');
          const req = tx.objectStore(STATE_STORE).get('main');
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch (e) { resolve(null); }
      });
      if (fromIdb) { memoryState = JSON.parse(JSON.stringify(fromIdb)); return fromIdb; }
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(FALLBACK_LS_KEY);
        if (raw) { memoryState = JSON.parse(raw); return memoryState; }
      }
    } catch (e) {}
    return allowMemoryFallbackForTests && memoryState ? JSON.parse(JSON.stringify(memoryState)) : null;
  }

  async function saveAudioBlob(audioId, blobOrBuffer, options = {}) {
    const safeId = validateSafeStorageId(audioId, 'audioId');
    audioId = safeId;
    if (options && options.relativePath) {
      options = Object.assign({}, options, { relativePath: validateSafeRelativeStoragePath(options.relativePath, ['audios/']) });
    }
    const sizeBytes = getBinarySize(blobOrBuffer);
    const safetyMargin = options.safetyMarginBytes !== undefined ? options.safetyMarginBytes : 1024 * 1024;
    const capacity = await checkStorageCapacity(sizeBytes, safetyMargin);
    if (!capacity.hasEnoughSpace) {
      const quotaErr = new Error(capacity.reason);
      quotaErr.name = 'QuotaExceededError';
      quotaErr.code = 'STORAGE_QUOTA_EXCEEDED';
      throw quotaErr;
    }

    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    const relativePath = options.relativePath || buildRelativeAudioPath(audioId, options.originalFileName, options.mimeType);

    const requireDurable = Boolean(options && options.requireDurable);

    if (target.mode === 'native') {
      if (!cap || !cap.Plugins || !cap.Plugins.Filesystem) {
        throw createPersistenceUnavailableError('Plugin Capacitor Filesystem indisponível no ambiente nativo para gravar o áudio.');
      }
      const base64Data = await binaryToBase64(blobOrBuffer);
      await cap.Plugins.Filesystem.writeFile({
        path: relativePath,
        data: base64Data,
        directory: target.directory,
        recursive: true
      });
      lruSet(audioId, blobOrBuffer);
      return { ok: true, durable: true, isPersistent: true, backend: 'capacitor_filesystem', relativePath, storageUri: `${target.directory}://${relativePath}`, platformTarget: target };
    }

    const db = await openDB();
    if (db) {
      return new Promise((resolve, reject) => {
        try {
          const tx = db.transaction([AUDIO_BLOBS_STORE], 'readwrite');
          tx.objectStore(AUDIO_BLOBS_STORE).put(blobOrBuffer, audioId);
          tx.oncomplete = () => {
            lruSet(audioId, blobOrBuffer);
            resolve({ ok: true, durable: true, isPersistent: true, backend: 'indexeddb', relativePath, storageUri: `idb://${AUDIO_BLOBS_STORE}/${audioId}`, platformTarget: target });
          };
          tx.onerror = (ev) => {
            lruDelete(audioId);
            reject((ev && ev.target && ev.target.error) || new Error('Erro de escrita no IndexedDB.'));
          };
        } catch (e) { lruDelete(audioId); reject(e); }
      });
    }

    if (allowMemoryFallbackForTests && !requireDurable) {
      testOnlyMemoryBlobs.set(audioId, blobOrBuffer);
      lruSet(audioId, blobOrBuffer);
      return { ok: true, durable: false, isPersistent: false, backend: 'memory_test_only', relativePath, storageUri: `memory://${relativePath}`, platformTarget: target };
    }

    throw createPersistenceUnavailableError('Armazenamento persistente durável indisponível para gravar o arquivo de áudio.');
  }

  async function getAudioBlob(audioId, options = {}) {
    validateSafeStorageId(audioId, 'audioId');
    if (options && options.relativePath) {
      options = Object.assign({}, options, { relativePath: validateSafeRelativeStoragePath(options.relativePath, ['audios/']) });
    }
    const cached = lruGet(audioId);
    if (cached) return cached;

    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    if (target.mode === 'native' && options.relativePath) {
      if (!cap || !cap.Plugins || !cap.Plugins.Filesystem) {
        throw new Error('Plugin Capacitor Filesystem não disponível em window.Capacitor.Plugins.');
      }
      try {
        const res = await cap.Plugins.Filesystem.readFile({ path: options.relativePath, directory: target.directory });
        if (res && res.data) {
          const bin = (typeof Blob !== 'undefined' && res.data instanceof Blob)
            ? res.data
            : base64ToBinary(String(res.data), options.mimeType || 'audio/mpeg');
          lruSet(audioId, bin);
          return bin;
        }
        throw new Error('Filesystem.readFile retornou dados vazios.');
      } catch (e) {
        throw new Error('Filesystem.readFile falhou: ' + (e && e.message ? e.message : String(e)));
      }
    }

    const db = await openDB();
    if (db) {
      return new Promise((resolve) => {
        try {
          const tx = db.transaction([AUDIO_BLOBS_STORE], 'readonly');
          const req = tx.objectStore(AUDIO_BLOBS_STORE).get(audioId);
          req.onsuccess = () => {
            if (req.result) lruSet(audioId, req.result);
            resolve(req.result || null);
          };
          req.onerror = () => resolve(null);
        } catch (e) { resolve(null); }
      });
    }

    if (allowMemoryFallbackForTests && testOnlyMemoryBlobs.has(audioId)) {
      const bin = testOnlyMemoryBlobs.get(audioId);
      lruSet(audioId, bin);
      return bin;
    }
    return null;
  }

  async function deleteAudioBlob(audioId, options = {}) {
    validateSafeStorageId(audioId, 'audioId');
    if (options && options.relativePath) {
      options = Object.assign({}, options, { relativePath: validateSafeRelativeStoragePath(options.relativePath, ['audios/']) });
    }
    lruDelete(audioId);
    testOnlyMemoryBlobs.delete(audioId);
    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);

    if (target.mode === 'native') {
      if (!cap || !cap.Plugins || !cap.Plugins.Filesystem) {
        return { ok: false, durable: false, errorType: 'PersistenceUnavailableError', error: 'Plugin Capacitor Filesystem indisponível para excluir o arquivo.' };
      }
      if (options.relativePath) {
        try {
          await cap.Plugins.Filesystem.deleteFile({ path: options.relativePath, directory: target.directory });
          return { ok: true, durable: true, backend: 'capacitor_filesystem' };
        } catch (e) {
          return { ok: false, durable: false, backend: 'capacitor_filesystem', error: e.message };
        }
      }
    }

    const db = await openDB();
    if (!db) {
      if (allowMemoryFallbackForTests && !(options && options.requireDurable)) {
        return { ok: true, durable: false, backend: 'memory_test_only' };
      }
      return { ok: false, durable: false, errorType: 'PersistenceUnavailableError', error: 'Armazenamento persistente durável indisponível para excluir o arquivo.' };
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction([AUDIO_BLOBS_STORE], 'readwrite');
        tx.objectStore(AUDIO_BLOBS_STORE).delete(audioId);
        tx.oncomplete = () => resolve({ ok: true, backend: 'indexeddb' });
        tx.onerror = (ev) => resolve({ ok: false, backend: 'indexeddb', error: ev && ev.target && ev.target.error ? ev.target.error.message : 'Erro ao excluir.' });
      } catch (e) { resolve({ ok: false, error: e.message }); }
    });
  }

  /**
   * Remove arquivos físicos órfãos dentro de audios/ que não constam na lista de caminhos válidos.
   */
  async function cleanupOrphanAudioFiles(validRelativePaths = [], options = {}) {
    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    const validSet = new Set(validRelativePaths);
    let removedCount = 0;

    if (target.mode === 'native' && cap && cap.Plugins && cap.Plugins.Filesystem && typeof cap.Plugins.Filesystem.readdir === 'function') {
      try {
        const dirRes = await cap.Plugins.Filesystem.readdir({ path: target.baseFolder, directory: target.directory });
        const entries = (dirRes && dirRes.files) || [];
        for (const entry of entries) {
          const name = typeof entry === 'string' ? entry : entry.name;
          const rel = `${target.baseFolder}/${name}`;
          if (!validSet.has(rel)) {
            await cap.Plugins.Filesystem.deleteFile({ path: rel, directory: target.directory });
            removedCount++;
          }
        }
      } catch (e) {}
    }
    return { ok: true, removedCount };
  }


  /**
   * Adaptador de disco persistente para transações de restauração (journal, staging, backup e rename atômico por arquivo).
   * Em Android/Capacitor utiliza @capacitor/filesystem em Directory.Data.
   * Nota de engenharia: rename() do POSIX/Android é atômico POR ARQUIVO dentro do mesmo filesystem,
   * mas múltiplas renomeações em sequência NÃO são atomicamente indivisíveis — por isso o journal persistente é obrigatório.
   */
  function createDiskTransactionAdapter(options = {}) {
    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    if (target.mode !== "native" || !cap || !cap.Plugins || !cap.Plugins.Filesystem) {
      return null;
    }
    const fsPlugin = cap.Plugins.Filesystem;
    const directory = target.directory;

    function utf8ToBase64(str) {
      if (typeof Buffer !== "undefined") return Buffer.from(str, "utf-8").toString("base64");
      const bytes = new TextEncoder().encode(str);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }

    function base64ToUtf8(b64) {
      if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64").toString("utf-8");
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }

    async function copyVerifyAndDelete(fromPath, toPath) {
      const res = await fsPlugin.readFile({ path: fromPath, directory });
      if (!res || typeof res.data !== "string" || res.data.length === 0) {
        throw new Error("Origem vazia ou ilegível durante fallback de renomeação: " + fromPath);
      }
      await fsPlugin.writeFile({ path: toPath, data: res.data, directory, recursive: true });
      const verify = await fsPlugin.readFile({ path: toPath, directory });
      if (!verify || verify.data !== res.data) {
        throw new Error("Verificação pós-cópia falhou no destino: " + toPath);
      }
      await fsPlugin.deleteFile({ path: fromPath, directory });
      lruClear();
    }

    return {
      backend: "capacitor_filesystem",
      directory,
      supportsPerFileAtomicRename: typeof fsPlugin.rename === "function",
      invalidateCache() {
        lruClear();
      },
      async writeBinary(relPath, binary) {
        const safePath = validateSafeRelativeStoragePath(relPath, ALLOWED_TX_ROOTS);
        const b64 = await binaryToBase64(binary);
        await fsPlugin.writeFile({ path: safePath, data: b64, directory, recursive: true });
        lruClear();
        return { ok: true, path: relPath };
      },
      isNotFoundError(err) {
        if (!err) return false;
        const code = String(err.code || "").toUpperCase();
        const name = String(err.name || "").toUpperCase();
        const msg = String(err.message || err || "").toLowerCase();
        if (code === "ENOENT" || code === "FILE_NOT_FOUND" || code === "OS-PLUG-FILE-0008" || name === "NOTFOUNDERROR") {
          return true;
        }
        return (
          msg.includes("enoent") ||
          msg.includes("does not exist") ||
          msg.includes("file does not exist") ||
          msg.includes("no such file") ||
          msg.includes("filenotfoundexception") ||
          msg.includes("not found")
        );
      },
      async readBinaryDetailed(relPath, mimeType = "application/octet-stream") {
        try {
          const safePath = validateSafeRelativeStoragePath(relPath, ALLOWED_TX_ROOTS);
          const res = await fsPlugin.readFile({ path: safePath, directory });
          if (!res || res.data === undefined || res.data === null || res.data === "") {
            return { status: "READ_FAILED", data: null, error: "Leitura binária retornou conteúdo vazio ou nulo: " + safePath };
          }
          return { status: "READ_SUCCESS", data: base64ToBinary(res.data, mimeType) };
        } catch (e) {
          if (this.isNotFoundError(e)) {
            return { status: "NOT_FOUND", data: null };
          }
          return {
            status: "READ_FAILED",
            data: null,
            error: e && e.message ? e.message : String(e),
            cause: e
          };
        }
      },
      async readBinary(relPath, mimeType = "application/octet-stream") {
        const out = await this.readBinaryDetailed(relPath, mimeType);
        if (out.status === "READ_SUCCESS") return out.data;
        if (out.status === "NOT_FOUND") return null;
        const err = new Error("READ_FAILED (" + relPath + "): " + (out.error || "Erro de I/O na leitura binária."));
        err.code = "READ_FAILED";
        err.readStatus = "READ_FAILED";
        err.cause = out.cause;
        throw err;
      },
      async writeText(relPath, text) {
        const safePath = validateSafeRelativeStoragePath(relPath, ALLOWED_TX_ROOTS);
        await fsPlugin.writeFile({ path: safePath, data: utf8ToBase64(String(text)), directory, recursive: true });
        return { ok: true, path: relPath };
      },
      async readTextDetailed(relPath) {
        try {
          const safePath = validateSafeRelativeStoragePath(relPath, ALLOWED_TX_ROOTS);
          const res = await fsPlugin.readFile({ path: safePath, directory });
          if (!res || typeof res.data !== "string") {
            return { status: "READ_FAILED", data: null, error: "Leitura de texto retornou payload inválido: " + safePath };
          }
          return { status: "READ_SUCCESS", data: base64ToUtf8(res.data) };
        } catch (e) {
          if (this.isNotFoundError(e)) {
            return { status: "NOT_FOUND", data: null };
          }
          return {
            status: "READ_FAILED",
            data: null,
            error: e && e.message ? e.message : String(e),
            cause: e
          };
        }
      },
      async readText(relPath) {
        const out = await this.readTextDetailed(relPath);
        if (out.status === "READ_SUCCESS") return out.data;
        if (out.status === "NOT_FOUND") return null;
        const err = new Error("READ_FAILED (" + relPath + "): " + (out.error || "Erro de I/O na leitura de texto."));
        err.code = "READ_FAILED";
        err.readStatus = "READ_FAILED";
        err.cause = out.cause;
        throw err;
      },
      async deleteFile(relPath) {
        try {
          const safePath = validateSafeRelativeStoragePath(relPath, ALLOWED_TX_ROOTS);
          await fsPlugin.deleteFile({ path: safePath, directory });
          lruClear();
          return { ok: true };
        } catch (e) {
          return { ok: false, error: e.message };
        }
      },
      async renameFileAtomic(fromPath, toPath) {
        fromPath = validateSafeRelativeStoragePath(fromPath, ALLOWED_TX_ROOTS);
        toPath = validateSafeRelativeStoragePath(toPath, ALLOWED_TX_ROOTS);
        if (typeof fsPlugin.rename === "function") {
          try {
            const slashIdx = toPath.lastIndexOf("/");
            if (slashIdx > 0 && typeof fsPlugin.mkdir === "function") {
              try { await fsPlugin.mkdir({ path: toPath.slice(0, slashIdx), directory, recursive: true }); } catch (mkErr) {}
            }
            await fsPlugin.rename({ from: fromPath, to: toPath, directory, toDirectory: directory });
            lruClear();
            return { ok: true, atomicPerFile: true };
          } catch (renameErr) {
            await copyVerifyAndDelete(fromPath, toPath);
            return { ok: true, atomicPerFile: false, fallbackReason: renameErr.message };
          }
        }
        await copyVerifyAndDelete(fromPath, toPath);
        return { ok: true, atomicPerFile: false };
      },
      async removeDir(dirPath) {
        try {
          await fsPlugin.rmdir({ path: dirPath, directory, recursive: true });
          lruClear();
          return { ok: true };
        } catch (e) {
          return { ok: false, error: e.message };
        }
      }
    };
  }

  /**
   * Reconciliação segura de arquivos órfãos com proteção contra operações em andamento,
   * verificação de journal de restauração pendente e quarentena em 2 etapas.
   * Regra de segurança: em caso de dúvida ou erro de leitura, PRESERVA o arquivo.
   */
  async function reconcileOrphanAudioFiles(state, options = {}) {
    const errors = [];
    if (!state || !Array.isArray(state.audios)) {
      return { ok: false, skipped: true, reason: "STATE_NOT_LOADED", quarantinedCount: 0, purgedCount: 0, preservedCount: 0, errors: ["Estado do banco local não carregado."] };
    }
    if (hasActiveOperationLock()) {
      return { ok: true, skipped: true, reason: "ACTIVE_OPERATION_LOCK", activeLocks: getActiveOperationLocks(), quarantinedCount: 0, purgedCount: 0, preservedCount: 0, errors };
    }

    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    if (target.mode !== "native" || !cap || !cap.Plugins || !cap.Plugins.Filesystem || typeof cap.Plugins.Filesystem.readdir !== "function") {
      return { ok: true, skipped: true, reason: "NON_NATIVE_ENVIRONMENT", quarantinedCount: 0, purgedCount: 0, preservedCount: 0, errors };
    }

    const fsPlugin = cap.Plugins.Filesystem;
    const directory = target.directory;
    const txAdapter = createDiskTransactionAdapter({ capacitorEnv: cap });
    const quarantineDir = "audios_quarantine";
    const quarantineIndexPath = quarantineDir + "/quarantine_index.json";
    const journalPath = options.restoreJournalPath || "restore_tx/restore_journal.json";
    const retentionMs = typeof options.quarantineRetentionMs === "number" ? options.quarantineRetentionMs : (7 * 24 * 60 * 60 * 1000);
    const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();

    if (txAdapter) {
      const journalRead = typeof txAdapter.readTextDetailed === "function"
        ? await txAdapter.readTextDetailed(journalPath)
        : { status: "READ_SUCCESS", data: await txAdapter.readText(journalPath) };
      if (journalRead.status === "READ_FAILED") {
        errors.push("Falha de I/O ao verificar journal de restauração (preservando arquivos por segurança): " + (journalRead.error || "erro desconhecido"));
        return { ok: false, skipped: true, reason: "RESTORE_JOURNAL_READ_FAILED", quarantinedCount: 0, purgedCount: 0, preservedCount: 0, errors };
      }
      if (journalRead.status === "READ_SUCCESS" && journalRead.data) {
        return { ok: true, skipped: true, reason: "PENDING_RESTORE_JOURNAL", quarantinedCount: 0, purgedCount: 0, preservedCount: 0, errors };
      }
    }

    const validPaths = new Set();
    for (const a of state.audios) {
      if (a.nativeRelativePath) validPaths.add(String(a.nativeRelativePath).replace(/\\/g, "/"));
      validPaths.add(buildRelativeAudioPath(a.id, a.originalFileName, a.mimeType));
    }
    if (Array.isArray(options.manifestPaths)) {
      options.manifestPaths.forEach(p => { if (p) validPaths.add(String(p).replace(/\\/g, "/")); });
    }
    if (Array.isArray(options.inFlightPaths)) {
      options.inFlightPaths.forEach(p => { if (p) validPaths.add(String(p).replace(/\\/g, "/")); });
    }

    let qIndex = {};
    if (txAdapter) {
      try {
        const rawIdx = await txAdapter.readText(quarantineIndexPath);
        if (rawIdx) qIndex = JSON.parse(rawIdx) || {};
      } catch (e) {
        errors.push("Falha ao ler índice de quarentena (preservando arquivos por segurança): " + e.message);
        return { ok: false, skipped: true, reason: "QUARANTINE_INDEX_UNREADABLE", quarantinedCount: 0, purgedCount: 0, preservedCount: 0, errors };
      }
    }

    let quarantinedCount = 0;
    let purgedCount = 0;
    let preservedCount = 0;

    try {
      const dirRes = await fsPlugin.readdir({ path: target.baseFolder, directory });
      const entries = (dirRes && dirRes.files) || [];
      for (const entry of entries) {
        const name = typeof entry === "string" ? entry : (entry && entry.name);
        const entryType = typeof entry === "object" && entry ? entry.type : "file";
        if (!name || entryType === "directory") { preservedCount++; continue; }
        if (name.startsWith(".") || name.endsWith(".tmp") || name.endsWith(".part") || name.endsWith(".bak") || name.endsWith(".journal")) {
          preservedCount++;
          continue;
        }
        const rel = target.baseFolder + "/" + name;
        if (validPaths.has(rel)) {
          preservedCount++;
          continue;
        }
        if (hasActiveOperationLock()) {
          return { ok: true, skipped: true, reason: "LOCK_ACQUIRED_MID_SCAN", quarantinedCount, purgedCount, preservedCount, errors };
        }
        const qPath = quarantineDir + "/" + name;
        try {
          await txAdapter.renameFileAtomic(rel, qPath);
          qIndex[name] = { fileName: name, originalPath: rel, quarantinePath: qPath, quarantinedAtMs: nowMs };
          quarantinedCount++;
        } catch (moveErr) {
          errors.push("Falha ao mover " + rel + " para quarentena (arquivo preservado): " + moveErr.message);
          preservedCount++;
        }
      }
    } catch (readErr) {
      errors.push("Falha ao listar diretório de áudios: " + readErr.message);
    }

    for (const fileName of Object.keys(qIndex)) {
      const rec = qIndex[fileName];
      if (!rec || !rec.quarantinePath) continue;
      if (validPaths.has(rec.originalPath)) {
        try {
          await txAdapter.renameFileAtomic(rec.quarantinePath, rec.originalPath);
          delete qIndex[fileName];
          preservedCount++;
        } catch (restErr) {
          errors.push("Falha ao restaurar " + fileName + " da quarentena: " + restErr.message);
        }
        continue;
      }
      const ageMs = nowMs - (Number(rec.quarantinedAtMs) || nowMs);
      if (ageMs >= retentionMs) {
        const delRes = await txAdapter.deleteFile(rec.quarantinePath);
        if (delRes && delRes.ok) {
          delete qIndex[fileName];
          purgedCount++;
        } else {
          errors.push("Falha ao expurgar " + rec.quarantinePath + " da quarentena: " + ((delRes && delRes.error) || "erro desconhecido"));
        }
      } else {
        preservedCount++;
      }
    }

    if (txAdapter) {
      try {
        await txAdapter.writeText(quarantineIndexPath, JSON.stringify(qIndex, null, 2));
      } catch (idxErr) {
        errors.push("Falha ao atualizar índice de quarentena: " + idxErr.message);
      }
    }

    return {
      ok: errors.length === 0,
      skipped: false,
      quarantinedCount,
      purgedCount,
      preservedCount,
      quarantineItemsCount: Object.keys(qIndex).length,
      errors
    };
  }

  async function clearAllData(options = {}) {
    lruClear();
    testOnlyMemoryBlobs.clear();
    memoryState = null;
    try { if (typeof localStorage !== 'undefined') localStorage.removeItem(FALLBACK_LS_KEY); } catch (e) {}

    const cap = getCapacitorEnv(options.capacitorEnv);
    const target = resolvePlatformStorageTarget(cap);
    if (target.mode === 'native' && cap && cap.Plugins && cap.Plugins.Filesystem) {
      try {
        await cap.Plugins.Filesystem.rmdir({ path: target.baseFolder, directory: target.directory, recursive: true });
      } catch (e) {}
    }

    const db = await openDB();
    if (!db) return { ok: true };
    return new Promise((resolve) => {
      try {
        const tx = db.transaction([STATE_STORE, AUDIO_BLOBS_STORE], 'readwrite');
        tx.objectStore(STATE_STORE).clear();
        tx.objectStore(AUDIO_BLOBS_STORE).clear();
        tx.oncomplete = () => resolve({ ok: true });
        tx.onerror = () => resolve({ ok: false });
      } catch (e) { resolve({ ok: false, error: e.message }); }
    });
  }

  return {
    PLATFORM_STORAGE_SPEC,
    resolvePlatformStorageTarget,
    validateSafeStorageId,
    validateSafeRelativeStoragePath,
    buildRelativeAudioPath,
    binaryToBase64,
    base64ToBinary,
    setMemoryBackendAllowedForTests,
    getRamCacheStats: () => ({ itemsCount: lruAudioCache.size, totalBytes: lruTotalBytes, maxItems: MAX_RAM_CACHE_ITEMS, maxBytes: MAX_RAM_CACHE_BYTES }),
    clearRamCache: lruClear,
    checkDurablePersistenceAvailable,
    requestPersistentStorage,
    checkStorageCapacity,
    setSimulatedQuotaLimitForTests,
    openDB,
    saveState,
    serializeStateForLocalStorageMirror,
    loadState,
    saveAudioBlob,
    getAudioBlob,
    deleteAudioBlob,
    beginOperationLock,
    endOperationLock,
    hasActiveOperationLock,
    getActiveOperationLocks,
    createDiskTransactionAdapter,
    cleanupOrphanAudioFiles,
    reconcileOrphanAudioFiles,
    clearAllData
  };
});