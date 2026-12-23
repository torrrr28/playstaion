/**
 * PS Lounge Manager — LocalStorage Persistence & JSON Backup Engine
 * Ensures timestamp-accurate sessions survive reloads, tab closes, and browser restarts.
 */
(function (global) {
  'use strict';

  const PSL = (global.PSL = global.PSL || {});
  const { uid, roundMoney, formatDateKey } = PSL.utils;

  const STORAGE_KEY = 'ps_lounge_manager_state_v2';
  const LEGACY_STORAGE_KEYS = ['ps_lounge_manager_state_v1'];
  const SCHEMA_VERSION = 2;

  function createDefaultMenu() {
    return [
      { id: uid('menu'), name: 'قهوة تركي', price: 25, category: 'مشروبات ساخنة' },
      { id: uid('menu'), name: 'شاي', price: 15, category: 'مشروبات ساخنة' },
      { id: uid('menu'), name: 'نسكافيه', price: 30, category: 'مشروبات ساخنة' },
      { id: uid('menu'), name: 'بيبسي / كولا', price: 20, category: 'مشروبات باردة' },
      { id: uid('menu'), name: 'مياه معدنية', price: 10, category: 'مشروبات باردة' },
      { id: uid('menu'), name: 'عصير طبيعي', price: 35, category: 'مشروبات باردة' },
      { id: uid('menu'), name: 'مشروب طاقة', price: 45, category: 'مشروبات باردة' },
      { id: uid('menu'), name: 'شيبسي', price: 15, category: 'سناكس' },
      { id: uid('menu'), name: 'إندومي', price: 30, category: 'سناكس' }
    ];
  }

  function createEmptyScreen(number, customName = '') {
    return {
      id: number,
      name: String(customName || '').trim() || `شاشة ${number}`,
      session: null
    };
  }

  function createDefaultState() {
    const screenCount = 8;
    const screens = [];
    for (let i = 1; i <= screenCount; i += 1) {
      screens.push(createEmptyScreen(i));
    }

    return {
      version: SCHEMA_VERSION,
      settings: {
        loungeName: 'صالة بلايستيشن برو',
        currency: 'ج.م',
        hourlyRate: 30,
        halfHourRate: 15,
        foodModuleEnabled: true,
        muted: false
      },
      currentShift: {
        id: 1,
        startedAt: Date.now(),
        dateKey: formatDateKey(Date.now())
      },
      screens,
      menu: createDefaultMenu(),
      standaloneOrders: [], // Walk-in / counter F&B orders tied to currentShift
      history: []           // Completed session records across shifts
    };
  }

  /**
   * Normalizes and defends against partial or older (v1) backup files.
   */
  function normalizeState(raw) {
    const fallback = createDefaultState();
    if (!raw || typeof raw !== 'object') return fallback;

    const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};

    // Migrate cleanly to unified hourly/half-hour pricing (default 30 / 15 EGP)
    const hourlyRate = Math.max(0, roundMoney(rawSettings.hourlyRate ?? fallback.settings.hourlyRate));
    const halfHourRate = rawSettings.halfHourRate !== undefined && rawSettings.halfHourRate !== null
      ? Math.max(0, roundMoney(rawSettings.halfHourRate))
      : roundMoney(hourlyRate / 2);

    const settings = {
      loungeName: String(rawSettings.loungeName || fallback.settings.loungeName).trim() || fallback.settings.loungeName,
      currency: String(rawSettings.currency ?? fallback.settings.currency).trim(),
      hourlyRate,
      halfHourRate,
      foodModuleEnabled: typeof rawSettings.foodModuleEnabled === 'boolean' ? rawSettings.foodModuleEnabled : true,
      muted: Boolean(rawSettings.muted)
    };

    // Preserve dynamic screens list exactly as user added/deleted them
    const screens = Array.isArray(raw.screens)
      ? raw.screens
          .filter((s) => s && Number.isFinite(parseInt(s.id, 10)) && parseInt(s.id, 10) >= 1)
          .map((s) => {
            const id = parseInt(s.id, 10);
            let session = s.session && typeof s.session === 'object' ? { ...s.session } : null;
            if (session) {
              // Ensure legacy v1 sessions carry unified pricing fields
              if (session.hourlyRate === undefined) session.hourlyRate = hourlyRate;
              if (session.halfHourRate === undefined) session.halfHourRate = halfHourRate;
            }
            return {
              id,
              name: String(s.name || `شاشة ${id}`).trim() || `شاشة ${id}`,
              session
            };
          })
      : fallback.screens;

    const currentShiftRaw = raw.currentShift && typeof raw.currentShift === 'object' ? raw.currentShift : {};
    const startedAt = Number(currentShiftRaw.startedAt) || Date.now();
    const currentShift = {
      id: Math.max(1, parseInt(currentShiftRaw.id, 10) || 1),
      startedAt,
      dateKey: currentShiftRaw.dateKey || formatDateKey(startedAt)
    };

    const menu = Array.isArray(raw.menu)
      ? raw.menu
          .filter((item) => item && typeof item.name === 'string' && item.name.trim())
          .map((item) => ({
            id: item.id || uid('menu'),
            name: item.name.trim(),
            price: Math.max(0, roundMoney(item.price)),
            category: String(item.category || 'أخرى').trim()
          }))
      : createDefaultMenu();

    const standaloneOrders = Array.isArray(raw.standaloneOrders) ? raw.standaloneOrders : [];
    const history = Array.isArray(raw.history) ? raw.history : [];

    return {
      version: SCHEMA_VERSION,
      settings,
      currentShift,
      screens,
      menu,
      standaloneOrders,
      history
    };
  }

  function loadState() {
    try {
      let json = global.localStorage.getItem(STORAGE_KEY);
      if (!json) {
        for (const legacyKey of LEGACY_STORAGE_KEYS) {
          const legacyJson = global.localStorage.getItem(legacyKey);
          if (legacyJson) {
            json = legacyJson;
            break;
          }
        }
      }
      if (!json) return createDefaultState();
      return normalizeState(JSON.parse(json));
    } catch (err) {
      console.error('Failed to load state from localStorage:', err);
      return createDefaultState();
    }
  }

  function saveState(state) {
    try {
      const serialized = JSON.stringify(state);
      global.localStorage.setItem(STORAGE_KEY, serialized);
      return { ok: true, bytes: serialized.length };
    } catch (err) {
      console.error('Failed to save state to localStorage:', err);
      return { ok: false, error: err };
    }
  }

  function getStorageSizeInfo() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY) || '';
      const kb = (raw.length * 2) / 1024;
      return `${kb.toFixed(1)} KB محفوظة محلياً`;
    } catch {
      return 'التخزين المحلي متاح';
    }
  }

  /**
   * Triggers a clean offline JSON file download.
   */
  function exportBackup(state) {
    const payload = {
      app: 'PS Lounge Manager',
      exportedAt: new Date().toISOString(),
      version: SCHEMA_VERSION,
      data: state
    };
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    const stamp = formatDateKey(Date.now());
    a.href = url;
    a.download = `ps-lounge-backup-${stamp}-shift${state.currentShift.id}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    global.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return a.download;
  }

  /**
   * Validates and normalizes an uploaded JSON backup string.
   */
  function parseBackupJson(jsonText) {
    const parsed = JSON.parse(jsonText);
    const candidate = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    if (!candidate || typeof candidate !== 'object') {
      throw new Error('ملف النسخة الاحتياطية غير صالح.');
    }
    if (!candidate.settings && !Array.isArray(candidate.screens) && !Array.isArray(candidate.history)) {
      throw new Error('الملف لا يحتوي على بيانات صالة صالحة.');
    }
    return normalizeState(candidate);
  }

  PSL.storage = {
    STORAGE_KEY,
    createEmptyScreen,
    createDefaultState,
    normalizeState,
    loadState,
    saveState,
    getStorageSizeInfo,
    exportBackup,
    parseBackupJson
  };
})(window);
