/**
 * src/network/networkStatusController.js
 * ============================================================================
 * INDICADOR DINÂMICO DE CONECTIVIDADE DE REDE (ANDROID/CAPACITOR + WEB)
 * ============================================================================
 * Regras de engenharia:
 * 1. Usa @capacitor/network (Capacitor.Plugins.Network) no Android/Capacitor
 *    para detectar Wi-Fi, dados móveis e ausência de rede em tempo real.
 * 2. Fallback Web compatível usando navigator.onLine e eventos online/offline.
 * 3. Atualiza automaticamente ao retornar do segundo plano (appStateChange + visibilitychange).
 * 4. Remove todos os listeners em destroy() para evitar vazamento de memória.
 * 5. Diferencia explicitamente conectividade de rede de acesso garantido à internet
 *    e NÃO faz requisições externas obrigatórias (100% compatível com uso offline/modo avião).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NetworkStatusController = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function normalizeConnectionType(rawType, connected) {
    if (!connected) return 'none';
    const t = String(rawType || 'unknown').toLowerCase();
    if (t === 'wifi') return 'wifi';
    if (t === 'cellular' || t === '2g' || t === '3g' || t === '4g' || t === '5g') return 'cellular';
    if (t === 'none') return 'none';
    return 'unknown';
  }

  function formatNetworkPresentation(rawStatus) {
    if (!rawStatus || rawStatus.checking === true || typeof rawStatus.connected !== 'boolean') {
      return {
        state: 'checking',
        connected: null,
        connectionType: 'unknown',
        label: 'Verificando...',
        detailLabel: '',
        displayText: 'Verificando...',
        tooltip: 'Verificando conectividade de rede do dispositivo. O aplicativo funciona normalmente offline.'
      };
    }

    const connected = Boolean(rawStatus.connected);
    const connectionType = normalizeConnectionType(rawStatus.connectionType, connected);

    if (!connected || connectionType === 'none') {
      return {
        state: 'disconnected',
        connected: false,
        connectionType: 'none',
        label: 'Sem conexão',
        detailLabel: '',
        displayText: 'Sem conexão',
        tooltip: 'Sem conexão de rede detectada (Wi-Fi/dados móveis desligados ou modo avião). Todos os recursos de estudo continuam operando normalmente offline.'
      };
    }

    if (connectionType === 'wifi') {
      return {
        state: 'connected',
        connected: true,
        connectionType: 'wifi',
        label: 'Conectado',
        detailLabel: 'Wi-Fi',
        displayText: 'Conectado · Wi-Fi',
        tooltip: 'Conectado a uma rede Wi-Fi (indica conectividade de rede local; não garante acesso externo à internet). O aplicativo funciona integralmente offline.'
      };
    }

    if (connectionType === 'cellular') {
      return {
        state: 'connected',
        connected: true,
        connectionType: 'cellular',
        label: 'Conectado',
        detailLabel: 'Dados móveis',
        displayText: 'Conectado · Dados móveis',
        tooltip: 'Conectado via rede de dados móveis (indica conectividade de rede; não garante acesso externo à internet). O aplicativo funciona integralmente offline.'
      };
    }

    return {
      state: 'connected',
      connected: true,
      connectionType: 'unknown',
      label: 'Conectado',
      detailLabel: '',
      displayText: 'Conectado',
      tooltip: 'Conectividade de rede detectada pelo sistema (indica presença de rede; não garante acesso externo à internet). O aplicativo funciona integralmente offline.'
    };
  }

  function createNetworkStatusController({
    capacitorEnv = null,
    windowObj = (typeof window !== 'undefined' ? window : null),
    navigatorObj = (typeof navigator !== 'undefined' ? navigator : null),
    documentObj = (typeof document !== 'undefined' ? document : null),
    onChange = null
  } = {}) {
    const cap = capacitorEnv || (windowObj && windowObj.Capacitor) || null;
    const networkPlugin = (cap && cap.Plugins && cap.Plugins.Network && typeof cap.Plugins.Network.getStatus === 'function')
      ? cap.Plugins.Network
      : null;
    const appPlugin = (cap && cap.Plugins && cap.Plugins.App && typeof cap.Plugins.App.addListener === 'function')
      ? cap.Plugins.App
      : null;

    let current = formatNetworkPresentation({ checking: true });
    let started = false;
    let destroyed = false;
    let nativeNetworkListenerHandle = null;
    let nativeAppStateListenerHandle = null;
    let webOnlineHandler = null;
    let webOfflineHandler = null;
    let webConnChangeHandler = null;
    let visibilityHandler = null;

    function emit(nextPresentation) {
      current = nextPresentation;
      if (!destroyed && typeof onChange === 'function') {
        try {
          onChange(current);
        } catch (err) {
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('Erro no callback de atualização do indicador de rede:', err && err.message ? err.message : err);
          }
        }
      }
      return current;
    }

    function readWebStatus() {
      const online = navigatorObj ? Boolean(navigatorObj.onLine) : false;
      const rawConnType = (navigatorObj && navigatorObj.connection && navigatorObj.connection.type)
        ? navigatorObj.connection.type
        : (online ? 'unknown' : 'none');
      return {
        connected: online,
        connectionType: online ? rawConnType : 'none'
      };
    }

    async function refresh() {
      if (destroyed) return current;
      if (networkPlugin) {
        try {
          const st = await networkPlugin.getStatus();
          return emit(formatNetworkPresentation({
            connected: Boolean(st && st.connected),
            connectionType: st ? st.connectionType : 'unknown'
          }));
        } catch (err) {
          // Em caso de falha inesperada do plugin, recorre ao estado passivo do navegador sem quebrar o app
          return emit(formatNetworkPresentation(readWebStatus()));
        }
      }
      return emit(formatNetworkPresentation(readWebStatus()));
    }

    async function start() {
      if (started) return current;
      started = true;
      destroyed = false;

      // 1. Estado inicial explícito antes da consulta assíncrona
      emit(formatNetworkPresentation({ checking: true }));

      // 2. Consulta estado inicial real
      await refresh();
      if (destroyed) return current;

      // 3. Registra listeners nativos (@capacitor/network) ou fallback Web
      if (networkPlugin && typeof networkPlugin.addListener === 'function') {
        try {
          nativeNetworkListenerHandle = await networkPlugin.addListener('networkStatusChange', (st) => {
            if (destroyed) return;
            emit(formatNetworkPresentation({
              connected: Boolean(st && st.connected),
              connectionType: st ? st.connectionType : 'unknown'
            }));
          });
        } catch (err) {
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('Não foi possível registrar listener networkStatusChange:', err && err.message ? err.message : err);
          }
        }
      } else if (windowObj && typeof windowObj.addEventListener === 'function') {
        webOnlineHandler = () => { if (!destroyed) refresh(); };
        webOfflineHandler = () => { if (!destroyed) refresh(); };
        windowObj.addEventListener('online', webOnlineHandler);
        windowObj.addEventListener('offline', webOfflineHandler);
        if (navigatorObj && navigatorObj.connection && typeof navigatorObj.connection.addEventListener === 'function') {
          webConnChangeHandler = () => { if (!destroyed) refresh(); };
          navigatorObj.connection.addEventListener('change', webConnChangeHandler);
        }
      }

      // 4. Revalida conectividade ao retornar do segundo plano / desbloquear tela
      if (appPlugin) {
        try {
          nativeAppStateListenerHandle = await appPlugin.addListener('appStateChange', ({ isActive }) => {
            if (!destroyed && isActive) refresh();
          });
        } catch (err) {
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('Não foi possível registrar appStateChange para rede:', err && err.message ? err.message : err);
          }
        }
      }

      if (documentObj && typeof documentObj.addEventListener === 'function') {
        visibilityHandler = () => {
          if (!destroyed && documentObj.visibilityState === 'visible') {
            refresh();
          }
        };
        documentObj.addEventListener('visibilitychange', visibilityHandler);
      }

      return current;
    }

    async function destroy() {
      destroyed = true;
      started = false;

      if (nativeNetworkListenerHandle && typeof nativeNetworkListenerHandle.remove === 'function') {
        try { await nativeNetworkListenerHandle.remove(); } catch (e) {}
      }
      nativeNetworkListenerHandle = null;

      if (nativeAppStateListenerHandle && typeof nativeAppStateListenerHandle.remove === 'function') {
        try { await nativeAppStateListenerHandle.remove(); } catch (e) {}
      }
      nativeAppStateListenerHandle = null;

      if (windowObj && typeof windowObj.removeEventListener === 'function') {
        if (webOnlineHandler) windowObj.removeEventListener('online', webOnlineHandler);
        if (webOfflineHandler) windowObj.removeEventListener('offline', webOfflineHandler);
      }
      webOnlineHandler = null;
      webOfflineHandler = null;

      if (navigatorObj && navigatorObj.connection && typeof navigatorObj.connection.removeEventListener === 'function' && webConnChangeHandler) {
        navigatorObj.connection.removeEventListener('change', webConnChangeHandler);
      }
      webConnChangeHandler = null;

      if (documentObj && typeof documentObj.removeEventListener === 'function' && visibilityHandler) {
        documentObj.removeEventListener('visibilitychange', visibilityHandler);
      }
      visibilityHandler = null;
    }

    return {
      mode: networkPlugin ? 'capacitor_network' : 'web_fallback',
      start,
      refresh,
      destroy,
      getCurrentStatus: () => current
    };
  }

  return {
    normalizeConnectionType,
    formatNetworkPresentation,
    createNetworkStatusController
  };
});
