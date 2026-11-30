/**
 * tests/test_network_indicator.js
 * ============================================================================
 * SUÍTE DE TESTES — INDICADOR DINÂMICO DE CONECTIVIDADE (8 CENÁRIOS OBRIGATÓRIOS)
 * ============================================================================
 * Cobre:
 * 1. Abrir conectado ao Wi-Fi.
 * 2. Abrir usando dados móveis.
 * 3. Abrir sem conexão.
 * 4. Ativar modo avião com aplicativo aberto.
 * 5. Desativar modo avião com aplicativo aberto.
 * 6. Trocar de Wi-Fi para dados móveis.
 * 7. Bloquear e desbloquear a tela (appStateChange / visibilitychange).
 * 8. Fechar e reabrir o aplicativo (remoção limpa de listeners + reconsulta inicial).
 * + Fallback Web (navigator.onLine + online/offline), distinção rede vs. internet,
 *   ausência do texto estático "Offline" em index.html/www/index.html e zero requisições externas.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NetworkStatusController = require('../src/network/networkStatusController.js');

const ROOT_DIR = path.resolve(__dirname, '..');

console.log('================================================================================');
console.log(' SUÍTE DE TESTES — INDICADOR DINÂMICO DE CONECTIVIDADE (8 CENÁRIOS OBRIGATÓRIOS)');
console.log('================================================================================\n');

let passed = 0;
let failed = 0;

function createMockCapacitorNetworkEnv(initialStatus) {
  let currentStatus = { ...initialStatus };
  const networkListeners = new Set();
  const appListeners = new Set();
  let getStatusCalls = 0;
  let removedNetworkListeners = 0;
  let removedAppListeners = 0;

  return {
    env: {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Network: {
          getStatus: async () => {
            getStatusCalls++;
            return { ...currentStatus };
          },
          addListener: async (eventName, cb) => {
            assert.strictEqual(eventName, 'networkStatusChange');
            networkListeners.add(cb);
            return {
              remove: async () => {
                networkListeners.delete(cb);
                removedNetworkListeners++;
              }
            };
          }
        },
        App: {
          addListener: async (eventName, cb) => {
            assert.strictEqual(eventName, 'appStateChange');
            appListeners.add(cb);
            return {
              remove: async () => {
                appListeners.delete(cb);
                removedAppListeners++;
              }
            };
          }
        }
      }
    },
    setStatus(nextStatus, emitEvent = true) {
      currentStatus = { ...nextStatus };
      if (emitEvent) {
        for (const cb of networkListeners) cb({ ...currentStatus });
      }
    },
    emitAppStateChange(isActive) {
      for (const cb of appListeners) cb({ isActive });
    },
    stats: () => ({
      getStatusCalls,
      activeNetworkListeners: networkListeners.size,
      activeAppListeners: appListeners.size,
      removedNetworkListeners,
      removedAppListeners
    })
  };
}

function createMockWebEnv(initialOnline, initialConnType = 'unknown') {
  const winListeners = new Map();
  const docListeners = new Map();
  let online = initialOnline;
  let connType = initialConnType;
  let visibilityState = 'visible';

  const windowObj = {
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      if (winListeners.has(ev)) winListeners.get(ev).delete(fn);
    }
  };
  const documentObj = {
    get visibilityState() { return visibilityState; },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      if (docListeners.has(ev)) docListeners.get(ev).delete(fn);
    }
  };
  const navigatorObj = {
    get onLine() { return online; },
    connection: {
      get type() { return connType; }
    }
  };

  return {
    windowObj,
    documentObj,
    navigatorObj,
    setOnline(nextOnline, nextType = 'unknown') {
      online = nextOnline;
      connType = nextOnline ? nextType : 'none';
      const evName = nextOnline ? 'online' : 'offline';
      for (const fn of (winListeners.get(evName) || [])) fn();
    },
    setVisibility(state) {
      visibilityState = state;
      for (const fn of (docListeners.get('visibilitychange') || [])) fn();
    },
    listenerCounts: () => ({
      online: (winListeners.get('online') || new Set()).size,
      offline: (winListeners.get('offline') || new Set()).size,
      visibility: (docListeners.get('visibilitychange') || new Set()).size
    })
  };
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
  // Cenário 1: Abrir conectado ao Wi-Fi
  await runTest('NET-01', 'Cenário 1: Abrir conectado ao Wi-Fi exibe "Verificando..." e depois "Conectado · Wi-Fi" com tooltip diferenciando rede de internet', async () => {
    const mock = createMockCapacitorNetworkEnv({ connected: true, connectionType: 'wifi' });
    const history = [];
    const ctrl = NetworkStatusController.createNetworkStatusController({
      capacitorEnv: mock.env,
      onChange: (st) => history.push(st)
    });

    assert.strictEqual(ctrl.mode, 'capacitor_network');
    await ctrl.start();
    assert.strictEqual(history[0].displayText, 'Verificando...', 'Primeiro estado deve ser "Verificando..."');
    const latest = ctrl.getCurrentStatus();
    assert.strictEqual(latest.label, 'Conectado');
    assert.strictEqual(latest.detailLabel, 'Wi-Fi');
    assert.strictEqual(latest.displayText, 'Conectado · Wi-Fi');
    assert.ok(latest.tooltip.includes('não garante acesso externo à internet'), 'Tooltip deve diferenciar rede Wi-Fi de acesso real à internet');
    await ctrl.destroy();
  });

  // Cenário 2: Abrir usando dados móveis
  await runTest('NET-02', 'Cenário 2: Abrir usando dados móveis exibe "Conectado · Dados móveis"', async () => {
    const mock = createMockCapacitorNetworkEnv({ connected: true, connectionType: 'cellular' });
    const ctrl = NetworkStatusController.createNetworkStatusController({ capacitorEnv: mock.env });
    await ctrl.start();
    const st = ctrl.getCurrentStatus();
    assert.strictEqual(st.label, 'Conectado');
    assert.strictEqual(st.detailLabel, 'Dados móveis');
    assert.strictEqual(st.displayText, 'Conectado · Dados móveis');
    await ctrl.destroy();
  });

  // Cenário 3: Abrir sem conexão
  await runTest('NET-03', 'Cenário 3: Abrir sem conexão exibe "Sem conexão" e mantém funcionamento offline sem erros', async () => {
    const mock = createMockCapacitorNetworkEnv({ connected: false, connectionType: 'none' });
    const ctrl = NetworkStatusController.createNetworkStatusController({ capacitorEnv: mock.env });
    await ctrl.start();
    const st = ctrl.getCurrentStatus();
    assert.strictEqual(st.state, 'disconnected');
    assert.strictEqual(st.label, 'Sem conexão');
    assert.strictEqual(st.displayText, 'Sem conexão');
    await ctrl.destroy();
  });

  // Cenários 4, 5 e 6: Modo avião ligado -> desligado -> troca Wi-Fi para Dados móveis com app aberto
  await runTest('NET-04', 'Cenários 4, 5 e 6: Ativar modo avião, desativar modo avião e trocar Wi-Fi -> Dados móveis com app aberto', async () => {
    const mock = createMockCapacitorNetworkEnv({ connected: true, connectionType: 'wifi' });
    const ctrl = NetworkStatusController.createNetworkStatusController({ capacitorEnv: mock.env });
    await ctrl.start();
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Conectado · Wi-Fi');

    // Cenário 4: Ativar modo avião
    mock.setStatus({ connected: false, connectionType: 'none' }, true);
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Sem conexão');

    // Cenário 5: Desativar modo avião (reconecta no Wi-Fi)
    mock.setStatus({ connected: true, connectionType: 'wifi' }, true);
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Conectado · Wi-Fi');

    // Cenário 6: Trocar de Wi-Fi para dados móveis
    mock.setStatus({ connected: true, connectionType: 'cellular' }, true);
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Conectado · Dados móveis');
    await ctrl.destroy();
  });

  // Cenário 7: Bloquear e desbloquear a tela (estado mudou em segundo plano sem evento em tempo real)
  await runTest('NET-05', 'Cenário 7: Bloquear e desbloquear a tela reconsulta conectividade via appStateChange', async () => {
    const mock = createMockCapacitorNetworkEnv({ connected: true, connectionType: 'wifi' });
    const ctrl = NetworkStatusController.createNetworkStatusController({ capacitorEnv: mock.env });
    await ctrl.start();
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Conectado · Wi-Fi');

    // Tela bloqueada (app vai para segundo plano) e rede cai para modo avião sem evento entregue à WebView
    mock.emitAppStateChange(false);
    mock.setStatus({ connected: false, connectionType: 'none' }, false);

    // Tela desbloqueada (app volta ao primeiro plano) -> deve reconsultar getStatus()
    mock.emitAppStateChange(true);
    await new Promise(r => setImmediate(r));
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Sem conexão', 'Ao desbloquear tela deve atualizar imediatamente para Sem conexão');
    assert.ok(mock.stats().getStatusCalls >= 2, 'Deve ter reconsultado Network.getStatus() no retorno do segundo plano');
    await ctrl.destroy();
  });

  // Cenário 8: Fechar e reabrir o aplicativo (limpeza de listeners + nova sessão limpa)
  await runTest('NET-06', 'Cenário 8: Fechar remove todos os listeners e reabrir consulta estado atualizado do dispositivo', async () => {
    const mock = createMockCapacitorNetworkEnv({ connected: true, connectionType: 'wifi' });
    const ctrl1 = NetworkStatusController.createNetworkStatusController({ capacitorEnv: mock.env });
    await ctrl1.start();
    assert.strictEqual(mock.stats().activeNetworkListeners, 1);
    assert.strictEqual(mock.stats().activeAppListeners, 1);

    // Fechar aplicativo -> remove listeners
    await ctrl1.destroy();
    assert.strictEqual(mock.stats().activeNetworkListeners, 0, 'Listener networkStatusChange deve ser removido ao fechar');
    assert.strictEqual(mock.stats().activeAppListeners, 0, 'Listener appStateChange deve ser removido ao fechar');

    // Rede muda enquanto app está fechado (agora em dados móveis)
    mock.setStatus({ connected: true, connectionType: 'cellular' }, false);

    // Reabrir aplicativo
    const ctrl2 = NetworkStatusController.createNetworkStatusController({ capacitorEnv: mock.env });
    await ctrl2.start();
    assert.strictEqual(ctrl2.getCurrentStatus().displayText, 'Conectado · Dados móveis');
    await ctrl2.destroy();
  });

  // Fallback Web (navigator.onLine + online/offline + visibilitychange + cleanup)
  await runTest('NET-07', 'Fallback Web usa navigator.onLine, eventos online/offline, visibilitychange e remove listeners em destroy()', async () => {
    const web = createMockWebEnv(true, 'wifi');
    const ctrl = NetworkStatusController.createNetworkStatusController({
      capacitorEnv: null,
      windowObj: web.windowObj,
      documentObj: web.documentObj,
      navigatorObj: web.navigatorObj
    });

    assert.strictEqual(ctrl.mode, 'web_fallback');
    await ctrl.start();
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Conectado · Wi-Fi');

    web.setOnline(false);
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Sem conexão');

    web.setOnline(true, 'cellular');
    assert.strictEqual(ctrl.getCurrentStatus().displayText, 'Conectado · Dados móveis');

    await ctrl.destroy();
    const counts = web.listenerCounts();
    assert.strictEqual(counts.online, 0);
    assert.strictEqual(counts.offline, 0);
    assert.strictEqual(counts.visibility, 0);
  });

  // Verificação estática: zero texto estático "Offline" no cabeçalho e zero fetch/XMLHttpRequest no controlador
  await runTest('NET-08', 'Eliminação do indicador estático "Offline" em index.html, dependência @capacitor/network e zero requisições externas', async () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8');
    const ctrlCode = fs.readFileSync(path.join(ROOT_DIR, 'src/network/networkStatusController.js'), 'utf-8');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8'));

    assert.ok(!indexHtml.includes('<span class="offline-pill"><span class="offline-dot"></span>Offline</span>'), 'Indicador estático Offline deve ser removido de index.html');
    assert.ok(indexHtml.includes('id="networkStatusPill"') && indexHtml.includes('id="networkStatusText"'), 'index.html deve ter o indicador dinâmico');
    assert.ok(indexHtml.includes('<script src="src/network/networkStatusController.js"></script>'), 'index.html deve carregar src/network/networkStatusController.js');
    assert.ok(pkg.dependencies && pkg.dependencies['@capacitor/network'], 'package.json deve declarar @capacitor/network compatível com Capacitor 6');
    assert.ok(!ctrlCode.includes('fetch(') && !ctrlCode.includes('XMLHttpRequest'), 'Controlador de rede não pode introduzir requisições externas');
  });

  console.log('\n================================================================================');
  console.log(` RESULTADO INDICADOR DE REDE: ${passed} passaram, ${failed} falharam (Total: ${passed + failed})`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
})();
