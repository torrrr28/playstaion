/**
 * PS Lounge Manager — Shared Utilities
 * Pure offline helpers: formatting, sanitization, IDs, and smooth number animation.
 */
(function (global) {
  'use strict';

  const PSL = (global.PSL = global.PSL || {});

  const SESSION_TYPE_LABELS = {
    '30m': '30 دقيقة',
    '60m': 'ساعة واحدة',
    open: 'وقت مفتوح'
  };

  function uid(prefix = 'id') {
    const rand = Math.random().toString(36).slice(2, 8);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function roundMoney(amount) {
    const num = Number(amount);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100) / 100;
  }

  function formatMoney(amount, currency = '') {
    const value = roundMoney(amount);
    const formatted = value.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
    return currency ? `${formatted} ${currency}` : formatted;
  }

  function pad2(n) {
    return String(Math.floor(Math.max(0, n))).padStart(2, '0');
  }

  /**
   * Formats milliseconds as HH:MM:SS (always tabular LTR friendly).
   */
  function formatDuration(ms) {
    const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }

  /**
   * Formats milliseconds compactly as HH:MM.
   */
  function formatHoursMinutes(ms) {
    const totalMinutes = Math.floor(Math.max(0, ms) / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${pad2(hours)}:${pad2(minutes)}`;
  }

  /**
   * Local YYYY-MM-DD key (avoids UTC timezone shifts).
   */
  function formatDateKey(timestamp) {
    const d = new Date(timestamp || Date.now());
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function formatTime(timestamp, withSeconds = false) {
    if (!timestamp) return '--:--';
    const d = new Date(timestamp);
    return d.toLocaleTimeString('ar-EG', {
      hour: '2-digit',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {})
    });
  }

  function formatDateTime(timestamp) {
    if (!timestamp) return '--';
    const d = new Date(timestamp);
    return `${formatDateKey(timestamp)} • ${d.toLocaleTimeString('ar-EG', {
      hour: '2-digit',
      minute: '2-digit'
    })}`;
  }

  function prefersReducedMotion() {
    return (
      typeof global.matchMedia === 'function' &&
      global.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  /**
   * Smoothly animates a numeric total element while respecting reduced motion.
   */
  function animateCounter(el, targetValue, currency = '', pulseClass = '') {
    if (!el) return;
    const next = roundMoney(targetValue);
    const prev = Number(el.dataset.numericValue);

    if (!Number.isFinite(prev) || prev === next || prefersReducedMotion()) {
      el.dataset.numericValue = String(next);
      el.textContent = formatMoney(next, currency);
      return;
    }

    el.dataset.numericValue = String(next);
    if (pulseClass) {
      el.classList.remove(pulseClass);
      void el.offsetWidth;
      el.classList.add(pulseClass);
      global.setTimeout(() => el.classList.remove(pulseClass), 260);
    }

    const duration = 220;
    const startTime = performance.now();

    function step(now) {
      const progress = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = prev + (next - prev) * eased;
      el.textContent = formatMoney(current, currency);
      if (progress < 1) {
        global.requestAnimationFrame(step);
      } else {
        el.textContent = formatMoney(next, currency);
      }
    }

    global.requestAnimationFrame(step);
  }

  PSL.utils = {
    SESSION_TYPE_LABELS,
    uid,
    escapeHtml,
    roundMoney,
    formatMoney,
    pad2,
    formatDuration,
    formatHoursMinutes,
    formatDateKey,
    formatTime,
    formatDateTime,
    prefersReducedMotion,
    animateCounter
  };
})(window);
