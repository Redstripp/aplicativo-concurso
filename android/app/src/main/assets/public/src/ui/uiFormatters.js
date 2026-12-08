/**
 * src/ui/uiFormatters.js
 * ============================================================================
 * MÓDULO DE FORMATAÇÃO VISUAL E PROTEÇÃO HTML (EXTRAÍDO DE src/ui/app.js)
 * ============================================================================
 * Funções puras e reutilizáveis para exibição de tempo, datas locais e escape XSS.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.UIFormatters = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function formatSecondsMMSS(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) return hrs + ':' + String(mins).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
    return String(mins).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
  }

  function formatDurationHuman(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) return hrs + 'h ' + mins + 'm';
    if (mins > 0) return mins + 'm ' + String(rem).padStart(2, '0') + 's';
    return rem + 's';
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getLocalDateISO(dateObj = new Date()) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  return {
    formatSecondsMMSS,
    formatDurationHuman,
    escapeHtml,
    getLocalDateISO
  };
});
