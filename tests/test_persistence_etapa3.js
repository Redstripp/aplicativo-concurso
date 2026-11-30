/**
 * tests/test_persistence_etapa3.js
 * ============================================================================
 * ETAPA 3 — GARANTIR PERSISTÊNCIA VERDADEIRA (ZERO FALSO SUCESSO EM MEMÓRIA)
 * ============================================================================
 * Critério de aprovação:
 * Não aceitar importação/gravação como persistente quando o armazenamento
 * durável (Filesystem nativo ou IndexedDB) não estiver disponível.
 */

const assert = require('assert');
const LocalDB = require('../src/storage/localDb.js');

console.log('================================================================================');
console.log(' ETAPA 3 — PERSISTÊNCIA VERDADEIRA (BLOQUEIO DE FALSO SUCESSO EM MEMÓRIA)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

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
  // PER-01: Sem armazenamento durável (produção), saveAudioBlob rejeita importação com PersistenceUnavailableError
  await runTest('PER-01', 'Sem armazenamento durável (memória desabilitada), saveAudioBlob rejeita importação em vez de retornar sucesso em memória', async () => {
    LocalDB.setMemoryBackendAllowedForTests(false);
    try {
      await assert.rejects(
        () => LocalDB.saveAudioBlob('aud_imp_01', Buffer.from('AUDIO_BYTES'), { relativePath: 'audios/aud_imp_01.mp3' }),
        (err) => err && err.name === 'PersistenceUnavailableError' && err.code === 'PERSISTENCE_UNAVAILABLE',
        'saveAudioBlob deve lançar PersistenceUnavailableError quando não há armazenamento durável'
      );

      const stRes = await LocalDB.saveState({ subjects: [], audios: [] });
      assert.strictEqual(stRes.ok, false, 'saveState deve retornar ok: false sem backend durável');
      assert.strictEqual(stRes.durable, false);
      assert.strictEqual(stRes.errorType, 'PersistenceUnavailableError');

      const delRes = await LocalDB.deleteAudioBlob('aud_imp_01', { relativePath: 'audios/aud_imp_01.mp3' });
      assert.strictEqual(delRes.ok, false, 'deleteAudioBlob não pode fingir sucesso sem backend durável');
      assert.strictEqual(delRes.errorType, 'PersistenceUnavailableError');
    } finally {
      LocalDB.setMemoryBackendAllowedForTests(true);
    }
  });

  // PER-02: Mesmo em testes Node, requireDurable: true bloqueia fallback em memória
  await runTest('PER-02', 'Com requireDurable: true, saveAudioBlob e saveState rejeitam fallback em memória e sinalizam durable: false quando em memória', async () => {
    LocalDB.setMemoryBackendAllowedForTests(true);

    await assert.rejects(
      () => LocalDB.saveAudioBlob('aud_dur_01', Buffer.from('BYTES'), { relativePath: 'audios/aud_dur_01.mp3', requireDurable: true }),
      (err) => err && err.code === 'PERSISTENCE_UNAVAILABLE'
    );

    const stDur = await LocalDB.saveState({ subjects: [], audios: [] }, { requireDurable: true });
    assert.strictEqual(stDur.ok, false);
    assert.strictEqual(stDur.durable, false);

    // Sem requireDurable (em testes), sinaliza explicitamente durable: false e isPersistent: false
    const memRes = await LocalDB.saveAudioBlob('aud_mem_01', Buffer.from('BYTES'), { relativePath: 'audios/aud_mem_01.mp3' });
    assert.strictEqual(memRes.ok, true);
    assert.strictEqual(memRes.durable, false, 'Fallback de teste em memória jamais pode afirmar durable: true');
    assert.strictEqual(memRes.isPersistent, false, 'Fallback de teste em memória jamais pode afirmar isPersistent: true');
  });

  // PER-03: Ambiente nativo sem plugin Filesystem rejeita em vez de cair silenciosamente em memória
  await runTest('PER-03', 'Ambiente nativo sem plugin Capacitor Filesystem falha explicitamente em vez de cair para memória', async () => {
    LocalDB.setMemoryBackendAllowedForTests(true);
    const brokenNativeCap = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {}
    };

    const avail = await LocalDB.checkDurablePersistenceAvailable({ capacitorEnv: brokenNativeCap });
    assert.strictEqual(avail.available, false);
    assert.strictEqual(avail.durable, false);

    const reqPersist = await LocalDB.requestPersistentStorage({ capacitorEnv: brokenNativeCap });
    assert.strictEqual(reqPersist.granted, false, 'requestPersistentStorage não pode mentir granted: true sem Filesystem');
    assert.strictEqual(reqPersist.durable, false);

    await assert.rejects(
      () => LocalDB.saveAudioBlob('aud_nat_fail', Buffer.from('BYTES'), {
        capacitorEnv: brokenNativeCap,
        relativePath: 'audios/aud_nat_fail.mp3'
      }),
      (err) => err && err.code === 'PERSISTENCE_UNAVAILABLE'
    );
  });

  // PER-04: Ambiente nativo com Filesystem real confirma durable: true e requestPersistentStorage honesto
  await runTest('PER-04', 'Ambiente nativo com Capacitor Filesystem confirma persistência durável (durable: true, isPersistent: true)', async () => {
    const disk = new Map();
    const validNativeCap = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Filesystem: {
          async writeFile({ path: p, data }) { disk.set(p, data); },
          async readFile({ path: p }) { return { data: disk.get(p) }; },
          async deleteFile({ path: p }) { disk.delete(p); }
        }
      }
    };

    const avail = await LocalDB.checkDurablePersistenceAvailable({ capacitorEnv: validNativeCap });
    assert.strictEqual(avail.available, true);
    assert.strictEqual(avail.durable, true);
    assert.strictEqual(avail.backend, 'capacitor_filesystem');

    const reqPersist = await LocalDB.requestPersistentStorage({ capacitorEnv: validNativeCap });
    assert.strictEqual(reqPersist.granted, true);
    assert.strictEqual(reqPersist.durable, true);

    const saveRes = await LocalDB.saveAudioBlob('aud_nat_ok', Buffer.from('BYTES_REAIS'), {
      capacitorEnv: validNativeCap,
      relativePath: 'audios/aud_nat_ok.mp3',
      requireDurable: true
    });
    assert.strictEqual(saveRes.ok, true);
    assert.strictEqual(saveRes.durable, true);
    assert.strictEqual(saveRes.isPersistent, true);
    assert.strictEqual(saveRes.backend, 'capacitor_filesystem');
  });

  // PER-05: requestPersistentStorage sem navigator.storage e sem IndexedDB/Filesystem retorna granted: false
  await runTest('PER-05', 'requestPersistentStorage sem navigator.storage e sem armazenamento durável retorna granted: false e durable: false', async () => {
    const res = await LocalDB.requestPersistentStorage();
    assert.strictEqual(res.granted, false, 'Sem armazenamento durável, requestPersistentStorage jamais deve retornar granted: true');
    assert.strictEqual(res.durable, false);
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO ETAPA 3 (PERSISTÊNCIA VERDADEIRA): ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();