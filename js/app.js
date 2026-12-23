/**
 * PS Lounge Manager — Main SPA Controller
 * 100% offline Vanilla JS managing dynamic screens, timestamp-based timers,
 * unified fixed pricing (default 30 EGP/hr, 15 EGP/30m), Food & Drinks ledger,
 * shift history, and localStorage persistence.
 */
(function (global) {
  'use strict';

  const PSL = (global.PSL = global.PSL || {});
  const U = PSL.utils;
  const AudioFX = PSL.audio;
  const Store = PSL.storage;

  const FIVE_MIN_MS = 5 * 60 * 1000;
  const HALF_HOUR_MS = 30 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  const DURATION_MAP = {
    '30m': HALF_HOUR_MS,
    '60m': HOUR_MS,
    open: null
  };

  /* ================= Application State ================= */
  let state = Store.loadState();
  AudioFX.setMuted(state.settings.muted);

  const ui = {
    activeView: 'dashboard',
    screenFilter: 'all',
    ledgerFilter: 'all',
    activeScreenId: null,       // Open workspace screen ID
    wsDraftType: '30m',         // Draft session type before starting
    wsOrderPayStatus: 'unpaid', // Default pay status in workspace F&B form
    wsMenuCategory: 'all',      // Active category filter in workspace quick menu
    wsSelectedMenuId: null,
    editingMenuId: null,        // Currently edited item ID in Settings -> Menu
    confirmCallback: null,
    tickTimer: null,
    cardStructureKey: ''        // Tracks when dashboard cards need full rebuild
  };

  /* ================= DOM Helper ================= */
  const $ = (id) => document.getElementById(id);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function currency() {
    return state.settings.currency || '';
  }

  function currentHourlyRate() {
    return Math.max(0, U.roundMoney(state.settings.hourlyRate ?? 30));
  }

  function currentHalfHourRate() {
    return Math.max(0, U.roundMoney(state.settings.halfHourRate ?? currentHourlyRate() / 2));
  }

  function persist() {
    const res = Store.saveState(state);
    if (!res.ok) {
      showToast('تعذّر الحفظ في التخزين المحلي! قد تكون الذاكرة ممتلئة.', 'danger', 5000);
    }
    return res.ok;
  }

  /* ================= Toast Notifications ================= */
  function showToast(message, type = 'info', duration = 3600) {
    const stack = $('toast-stack');
    if (!stack) return;

    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;
    toast.textContent = message;
    stack.appendChild(toast);

    global.setTimeout(() => {
      toast.classList.add('is-leaving');
      global.setTimeout(() => toast.remove(), 220);
    }, duration);
  }

  /* ================= Reusable Custom Confirm Modal ================= */
  function openConfirm({
    title = 'تأكيد العملية',
    message = '',
    okLabel = 'تأكيد',
    cancelLabel = 'إلغاء',
    okVariant = 'danger',
    onConfirm
  }) {
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    const okBtn = $('btn-confirm-ok');
    okBtn.textContent = okLabel;
    okBtn.className = `btn btn--${okVariant}`;
    $('btn-confirm-cancel').textContent = cancelLabel;
    ui.confirmCallback = onConfirm;
    openModal('modal-confirm');
  }

  /* ================= Modal Open / Close ================= */
  function openModal(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = true;

    if (id === 'modal-screen') {
      ui.activeScreenId = null;
    } else if (id === 'modal-confirm') {
      ui.confirmCallback = null;
    }

    const anyOpen = $$('.modal-backdrop').some((m) => !m.hidden);
    if (!anyOpen) {
      document.body.style.overflow = '';
    }
  }

  function closeTopmostModal() {
    const order = ['modal-confirm', 'modal-switch', 'modal-standalone-order', 'modal-settings', 'modal-screen'];
    for (const id of order) {
      const el = $(id);
      if (el && !el.hidden) {
        closeModal(id);
        return true;
      }
    }
    return false;
  }

  /* ================= Session Timer & Unified Billing Math ================= */
  function getScreenById(id) {
    return state.screens.find((s) => s.id === Number(id)) || null;
  }

  function getNextScreenId() {
    if (!state.screens.length) return 1;
    return Math.max(...state.screens.map((s) => s.id)) + 1;
  }

  /**
   * Computes real-time metrics strictly from persisted wall-clock timestamps
   * using one unified fixed pricing model (hourlyRate / halfHourRate).
   */
  function computeSessionMetrics(session, now = Date.now()) {
    if (!session) return null;

    const elapsedMs = session.isPaused || !session.lastResumedAt
      ? Math.max(0, Number(session.accumulatedMs) || 0)
      : Math.max(0, (Number(session.accumulatedMs) || 0) + Math.max(0, now - session.lastResumedAt));

    const isCountdown = session.durationMs !== null && session.durationMs !== undefined;
    const durationMs = isCountdown ? Math.max(0, Number(session.durationMs)) : null;
    const remainingMs = isCountdown ? Math.max(0, durationMs - elapsedMs) : null;
    const overdueMs = isCountdown ? Math.max(0, elapsedMs - durationMs) : 0;

    // Fair lounge billing: countdown caps play cost at purchased duration unless extended
    const billableMs = isCountdown ? Math.min(elapsedMs, durationMs) : elapsedMs;

    const hourlyRate = Math.max(0, Number(session.hourlyRate ?? currentHourlyRate()) || 0);
    const halfHourRate = session.halfHourRate !== undefined && session.halfHourRate !== null
      ? Math.max(0, Number(session.halfHourRate) || 0)
      : U.roundMoney(hourlyRate / 2);

    // Compute play cost accurately with custom half-hour override honored for 30m sessions
    let rawPlayCost = 0;
    if (session.type === '30m') {
      rawPlayCost = (billableMs / HALF_HOUR_MS) * halfHourRate;
    } else {
      rawPlayCost = (billableMs / HOUR_MS) * hourlyRate;
    }
    const playCost = U.roundMoney(rawPlayCost);

    const orders = Array.isArray(session.orders) ? session.orders : [];
    let unpaidFbTotal = 0;
    let paidFbTotal = 0;
    orders.forEach((o) => {
      const lineTotal = (Number(o.unitPrice) || 0) * (Number(o.qty) || 1);
      if (o.paymentStatus === 'paid') {
        paidFbTotal += lineTotal;
      } else {
        unpaidFbTotal += lineTotal;
      }
    });
    unpaidFbTotal = U.roundMoney(unpaidFbTotal);
    paidFbTotal = U.roundMoney(paidFbTotal);

    const discount = Math.max(0, U.roundMoney(session.discount || 0));
    const finalTotal = Math.max(0, U.roundMoney(playCost + unpaidFbTotal - discount));
    const totalRevenue = Math.max(0, U.roundMoney(playCost + unpaidFbTotal + paidFbTotal - discount));

    let statusKey = 'countdown';
    let statusLabel = 'جلسة محددة';
    if (session.isPaused) {
      statusKey = 'paused';
      statusLabel = 'متوقف مؤقتاً';
    } else if (isCountdown && remainingMs <= 0) {
      statusKey = 'expired';
      statusLabel = 'انتهى الوقت';
    } else if (isCountdown && remainingMs <= FIVE_MIN_MS) {
      statusKey = 'warning';
      statusLabel = 'يوشك على الانتهاء';
    } else if (!isCountdown) {
      statusKey = 'open';
      statusLabel = 'وقت مفتوح';
    }

    const progressPct = isCountdown && durationMs > 0
      ? Math.min(100, (elapsedMs / durationMs) * 100)
      : 0;

    return {
      elapsedMs,
      billableMs,
      isCountdown,
      durationMs,
      remainingMs,
      overdueMs,
      hourlyRate,
      halfHourRate,
      playCost,
      unpaidFbTotal,
      paidFbTotal,
      fbTotal: U.roundMoney(unpaidFbTotal + paidFbTotal),
      discount,
      finalTotal,
      totalRevenue,
      statusKey,
      statusLabel,
      progressPct,
      ordersCount: orders.length
    };
  }

  /**
   * Computes revenue totals for the currently active shift (archived + paid-immediately + standalone).
   */
  function computeCurrentShiftRevenue() {
    const shiftId = state.currentShift.id;
    let total = 0;
    let completedCount = 0;

    state.history.forEach((rec) => {
      if (rec.shiftId === shiftId) {
        total += Number(rec.totalRevenue) || 0;
        if (rec.recordType !== 'standalone_order') {
          completedCount += 1;
        }
      }
    });

    state.screens.forEach((scr) => {
      if (!scr.session) return;
      (scr.session.orders || []).forEach((o) => {
        if (o.paymentStatus === 'paid') {
          total += (Number(o.unitPrice) || 0) * (Number(o.qty) || 1);
        }
      });
    });

    state.standaloneOrders.forEach((o) => {
      if (o.shiftId === shiftId) {
        total += (Number(o.unitPrice) || 0) * (Number(o.qty) || 1);
      }
    });

    return { total: U.roundMoney(total), completedCount };
  }

  /* ================= Global Header & F&B Module Sync ================= */
  function syncHeaderAndModuleVisibility() {
    $('header-lounge-name').textContent = state.settings.loungeName;
    document.title = `${state.settings.loungeName} — PS Lounge Manager`;
    $('header-shift-pill').textContent = `الوردية #${state.currentShift.id}`;

    const soundBtn = $('btn-sound-toggle');
    soundBtn.classList.toggle('is-muted', AudioFX.isMuted());
    soundBtn.setAttribute('aria-pressed', String(AudioFX.isMuted()));

    // Toggle Food & Drinks UI elements cleanly
    const fbOn = state.settings.foodModuleEnabled;
    $('nav-ledger-btn').hidden = !fbOn;
    if (!fbOn && ui.activeView === 'ledger') {
      switchView('dashboard');
    }

    $('ws-fb-column').hidden = !fbOn;
    $('ws-grid-layout').classList.toggle('is-single-col', !fbOn);
    $('hist-fb-kpi-card').hidden = !fbOn;
    $('rev-legend-fb').hidden = !fbOn;
    $$('.col-fb').forEach((el) => { el.hidden = !fbOn; });

    // Unified fixed rates strip on dashboard
    const cur = U.escapeHtml(currency());
    $('rates-strip').innerHTML = `
      <span>نص ساعة: <strong class="tabular-nums">${currentHalfHourRate()}</strong> ${cur}</span>
      <span>•</span>
      <span>ساعة: <strong class="tabular-nums">${currentHourlyRate()}</strong> ${cur}</span>
    `;
  }

  /* ================= Navigation ================= */
  function switchView(viewName) {
    ui.activeView = viewName;
    $$('.nav-tab').forEach((btn) => {
      const isActive = btn.dataset.view === viewName;
      btn.classList.toggle('is-active', isActive);
      if (isActive) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    $$('.view').forEach((sec) => {
      sec.hidden = sec.id !== `view-${viewName}`;
      sec.classList.toggle('is-active', sec.id === `view-${viewName}`);
    });

    if (viewName === 'dashboard') renderDashboard();
    if (viewName === 'ledger') renderLedgerView();
    if (viewName === 'history') renderHistoryView();
  }

  /* ================= Screen Management (Add / Delete) ================= */
  function addNewScreen() {
    const input = $('add-screen-name-input');
    const customName = input ? input.value.trim() : '';
    const nextId = getNextScreenId();
    const newScreen = Store.createEmptyScreen(nextId, customName);

    state.screens.push(newScreen);
    persist();

    if (input) input.value = '';
    AudioFX.playSoftChime('info');
    showToast(`تمت إضافة "${newScreen.name}" بنجاح`, 'success');
    renderDashboard(true);
  }

  function requestDeleteScreen(screenId) {
    const scr = getScreenById(screenId);
    if (!scr) return;

    openConfirm({
      title: `حذف ${scr.name}`,
      message: 'هل أنت متأكد أنك تريد حذف هذه الشاشة؟',
      okLabel: 'نعم، احذف',
      cancelLabel: 'إلغاء',
      okVariant: 'danger',
      onConfirm: () => {
        state.screens = state.screens.filter((s) => s.id !== scr.id);
        persist();

        if (ui.activeScreenId === scr.id) {
          closeModal('modal-screen');
        }
        renderDashboard(true);
        if (ui.activeView === 'ledger') renderLedgerView();
        showToast(`تم حذف ${scr.name}`, 'info');
      }
    });
  }

  /* ================= Dashboard Rendering ================= */
  function buildDeleteButtonHtml(screenId) {
    return `
      <button type="button" class="sc-delete-btn" data-delete-screen="${screenId}" title="حذف الشاشة" aria-label="حذف الشاشة">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <polyline points="3 6 5 6 21 6" />
          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
          <path d="M10 11v6M14 11v6" />
          <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
        </svg>
      </button>
    `;
  }

  function buildScreenCardHtml(scr, metrics) {
    const numStr = U.pad2(scr.id);
    const escName = U.escapeHtml(scr.name);

    if (!metrics) {
      return `
        <div class="screen-card screen-card--available" data-screen-id="${scr.id}" role="button" tabindex="0">
          <div class="sc-top">
            <div class="sc-title-wrap">
              <span class="sc-number tabular-nums">${numStr}</span>
              <div>
                <div class="sc-name">${escName}</div>
                <div class="sc-mode-label">جاهزة للاستخدام</div>
              </div>
            </div>
            <span class="status-badge status-badge--available">متاح</span>
          </div>
          <div class="sc-timer-box">
            <div class="sc-timer">بدء جلسة جديدة</div>
          </div>
          <div class="sc-footer">
            <span class="muted tabular-nums">${U.formatMoney(currentHalfHourRate(), currency())} / نص س</span>
            <div class="sc-footer-actions">
              <span class="sc-cta">فتح ←</span>
              ${buildDeleteButtonHtml(scr.id)}
            </div>
          </div>
        </div>
      `;
    }

    const sessionTypeLabel = U.SESSION_TYPE_LABELS[scr.session.type] || 'جلسة';
    const client = scr.session.clientName ? U.escapeHtml(scr.session.clientName) : 'عميل بدون اسم';
    const timerStr = metrics.isCountdown
      ? (metrics.overdueMs > 0 ? `+${U.formatDuration(metrics.overdueMs)}` : U.formatDuration(metrics.remainingMs))
      : U.formatDuration(metrics.elapsedMs);

    const progressHtml = metrics.isCountdown
      ? `<div class="sc-progress"><div class="sc-progress-fill" style="width:${metrics.progressPct.toFixed(1)}%"></div></div>`
      : '';

    const ordersTag = state.settings.foodModuleEnabled && metrics.ordersCount > 0
      ? `<span class="sc-orders-tag tabular-nums">${metrics.ordersCount} طلب</span>`
      : '';

    return `
      <div class="screen-card screen-card--${metrics.statusKey}" data-screen-id="${scr.id}" role="button" tabindex="0">
        <div class="sc-top">
          <div class="sc-title-wrap">
            <span class="sc-number tabular-nums">${numStr}</span>
            <div>
              <div class="sc-name">${escName}</div>
              <div class="sc-mode-label">${sessionTypeLabel} • <span class="tabular-nums">${metrics.hourlyRate}</span>/س</div>
            </div>
          </div>
          <span class="status-badge status-badge--${metrics.statusKey}">${metrics.statusLabel}</span>
        </div>

        <div class="sc-timer-box">
          <div class="sc-timer tabular-nums" data-card-timer>${timerStr}</div>
          ${progressHtml}
        </div>

        <div class="sc-meta-row">
          <span class="sc-client" title="${client}">${client}</span>
          ${ordersTag}
        </div>

        <div class="sc-footer">
          <span class="sc-total tabular-nums" data-card-total>${U.formatMoney(metrics.finalTotal, currency())}</span>
          <div class="sc-footer-actions">
            <span class="sc-cta">إدارة ←</span>
            ${buildDeleteButtonHtml(scr.id)}
          </div>
        </div>
      </div>
    `;
  }

  function screenMatchesFilter(metrics, filter) {
    if (filter === 'all') return true;
    if (filter === 'available') return !metrics;
    if (filter === 'active') return Boolean(metrics);
    if (filter === 'warning') return Boolean(metrics && (metrics.statusKey === 'warning' || metrics.statusKey === 'expired'));
    return true;
  }

  function renderDashboard(forceRebuild = false) {
    const now = Date.now();
    let activeCount = 0;
    let availableCount = 0;
    let warningCount = 0;

    const entries = state.screens.map((scr) => {
      const metrics = scr.session ? computeSessionMetrics(scr.session, now) : null;
      if (metrics) {
        activeCount += 1;
        if (metrics.statusKey === 'warning' || metrics.statusKey === 'expired') {
          warningCount += 1;
        }
      } else {
        availableCount += 1;
      }
      return { scr, metrics };
    });

    $('kpi-active-count').textContent = String(activeCount);
    $('kpi-active-sub').textContent = `من إجمالي ${state.screens.length} شاشة`;
    $('kpi-available-count').textContent = String(availableCount);
    $('kpi-expiring-count').textContent = String(warningCount);

    const shiftRev = computeCurrentShiftRevenue();
    U.animateCounter($('kpi-shift-revenue'), shiftRev.total, currency());
    $('kpi-shift-sub').textContent = `${shiftRev.completedCount} جلسة مكتملة`;

    $('fc-all').textContent = String(state.screens.length);
    $('fc-active').textContent = String(activeCount);
    $('fc-available').textContent = String(availableCount);
    $('fc-warning').textContent = String(warningCount);

    const visible = entries.filter((e) => screenMatchesFilter(e.metrics, ui.screenFilter));

    const structureKey = [
      ui.screenFilter,
      state.settings.foodModuleEnabled,
      currentHourlyRate(),
      currentHalfHourRate(),
      currency(),
      visible
        .map(({ scr, metrics }) =>
          `${scr.id}:${scr.name}:${metrics ? `${metrics.statusKey}:${scr.session.type}:${metrics.hourlyRate}:${scr.session.clientName}:${metrics.ordersCount}` : 'idle'}`
        )
        .join('|')
    ].join('::');

    const grid = $('screens-grid');

    if (forceRebuild || structureKey !== ui.cardStructureKey) {
      ui.cardStructureKey = structureKey;
      if (!visible.length) {
        grid.innerHTML = `<div class="panel empty-state" style="grid-column: 1 / -1;">لا توجد شاشات مطابقة للتصفية الحالية. يمكنك إضافة شاشة جديدة من الأعلى.</div>`;
      } else {
        grid.innerHTML = visible.map(({ scr, metrics }) => buildScreenCardHtml(scr, metrics)).join('');
      }
      return;
    }

    visible.forEach(({ scr, metrics }) => {
      if (!metrics) return;
      const card = grid.querySelector(`.screen-card[data-screen-id="${scr.id}"]`);
      if (!card) return;
      const timerEl = card.querySelector('[data-card-timer]');
      if (timerEl) {
        timerEl.textContent = metrics.isCountdown
          ? (metrics.overdueMs > 0 ? `+${U.formatDuration(metrics.overdueMs)}` : U.formatDuration(metrics.remainingMs))
          : U.formatDuration(metrics.elapsedMs);
      }
      const progEl = card.querySelector('.sc-progress-fill');
      if (progEl && metrics.isCountdown) {
        progEl.style.width = `${metrics.progressPct.toFixed(1)}%`;
      }
      const totalEl = card.querySelector('[data-card-total]');
      if (totalEl) {
        totalEl.textContent = U.formatMoney(metrics.finalTotal, currency());
      }
    });
  }

  /* ================= Per-Screen Workspace ================= */
  function openScreenWorkspace(screenId) {
    const scr = getScreenById(screenId);
    if (!scr) return;

    ui.activeScreenId = scr.id;
    ui.wsMenuCategory = 'all';
    ui.wsSelectedMenuId = null;

    if (!scr.session) {
      ui.wsDraftType = '30m';
      $('ws-client-name').value = '';
      $('ws-discount-input').value = '0';
      $('ws-hourly-rate-input').value = String(currentHourlyRate());
    } else {
      $('ws-client-name').value = scr.session.clientName || '';
      $('ws-discount-input').value = String(scr.session.discount || 0);
      $('ws-hourly-rate-input').value = String(scr.session.hourlyRate ?? currentHourlyRate());
    }

    $('ws-order-item-name').value = '';
    $('ws-order-requester').value = '';
    $('ws-order-price').value = '';
    $('ws-order-qty').value = '1';

    renderWorkspaceStatic();
    updateWorkspaceLive();
    openModal('modal-screen');
  }

  function syncWorkspaceRateLabels() {
    const scr = getScreenById(ui.activeScreenId);
    const hourly = scr && scr.session
      ? (Number(scr.session.hourlyRate ?? currentHourlyRate()) || 0)
      : currentHourlyRate();
    const half = scr && scr.session && scr.session.halfHourRate !== undefined
      ? (Number(scr.session.halfHourRate) || 0)
      : currentHalfHourRate();

    $('ws-rate-currency').textContent = currency();
    $('ws-half-rate-display').textContent = U.formatMoney(half, currency());
    $('ws-type-rate-30').textContent = U.formatMoney(half, currency());
    $('ws-type-rate-60').textContent = U.formatMoney(hourly, currency());
  }

  function renderWorkspaceStatic() {
    const scr = getScreenById(ui.activeScreenId);
    if (!scr) return;

    $('ws-screen-number').textContent = U.pad2(scr.id);
    $('ws-screen-title').textContent = scr.name;

    syncWorkspaceRateLabels();

    const hasSession = Boolean(scr.session);
    $('ws-session-type-group').hidden = hasSession;
    if (!hasSession) {
      $$('#ws-session-type-group .segment-btn').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.sessionType === ui.wsDraftType);
      });
    }

    $('ws-btn-start').hidden = hasSession;
    $('ws-active-controls').hidden = !hasSession;
    $('ws-btn-settle').hidden = !hasSession;

    if (hasSession) {
      const isCountdown = scr.session.durationMs !== null;
      $('ws-btn-add15').hidden = !isCountdown;
      $('ws-btn-add30').hidden = !isCountdown;
      $('ws-pause-label').textContent = scr.session.isPaused ? 'استئناف' : 'إيقاف مؤقت';
      $('ws-started-at-label').textContent = `بدأت الساعة ${U.formatTime(scr.session.startedAt)}`;
    } else {
      $('ws-started-at-label').textContent = '';
    }

    $$('#ws-order-pay-status .segment-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.payStatus === ui.wsOrderPayStatus);
    });

    if (state.settings.foodModuleEnabled) {
      renderWorkspaceMenu();
      renderWorkspaceOrders(scr);
    }
  }

  function renderWorkspaceMenu() {
    const categories = ['all', ...new Set(state.menu.map((item) => item.category))];
    if (!categories.includes(ui.wsMenuCategory)) ui.wsMenuCategory = 'all';

    $('ws-menu-cats').innerHTML = categories
      .map((cat) => `
        <button type="button" class="cat-pill ${cat === ui.wsMenuCategory ? 'is-active' : ''}" data-ws-cat="${U.escapeHtml(cat)}">
          ${cat === 'all' ? 'الكل' : U.escapeHtml(cat)}
        </button>
      `)
      .join('');

    // Populate datalist for item dropdown/autocomplete beside requester name
    $('ws-menu-datalist').innerHTML = state.menu
      .map((item) => `<option value="${U.escapeHtml(item.name)}">${U.formatMoney(item.price, currency())}</option>`)
      .join('');

    const items = ui.wsMenuCategory === 'all'
      ? state.menu
      : state.menu.filter((i) => i.category === ui.wsMenuCategory);

    if (!items.length) {
      $('ws-quick-menu').innerHTML = `<div class="muted text-sm" style="grid-column:1/-1; padding:0.4rem 0;">لا توجد أصناف في القائمة بعد. أضفها من الإعدادات.</div>`;
      return;
    }

    $('ws-quick-menu').innerHTML = items
      .map((item) => `
        <button type="button" class="quick-item-btn ${item.id === ui.wsSelectedMenuId ? 'is-selected' : ''}" data-menu-id="${item.id}">
          <span class="quick-item-name">${U.escapeHtml(item.name)}</span>
          <span class="quick-item-price tabular-nums">${U.formatMoney(item.price, currency())}</span>
        </button>
      `)
      .join('');
  }

  function renderWorkspaceOrders(scr) {
    const orders = scr.session ? (scr.session.orders || []) : [];
    $('ws-fb-count-badge').textContent = `${orders.length} طلب`;

    if (!scr.session) {
      $('ws-orders-list').innerHTML = `<div class="panel empty-state text-sm" style="margin:0;">ابدأ الجلسة أولاً لإضافة طلبات مرتبطة بهذه الشاشة.</div>`;
      return;
    }

    if (!orders.length) {
      $('ws-orders-list').innerHTML = `<div class="panel empty-state text-sm" style="margin:0;">لا توجد طلبات مسجلة على هذه الشاشة بعد.</div>`;
      return;
    }

    $('ws-orders-list').innerHTML = orders
      .slice()
      .reverse()
      .map((o) => {
        const total = (Number(o.unitPrice) || 0) * (Number(o.qty) || 1);
        const isPaid = o.paymentStatus === 'paid';
        const requester = (o.clientName || '').trim();
        return `
          <div class="order-row">
            <div class="order-row__info">
              <div class="order-row__title">
                <span>${U.escapeHtml(o.itemName)} × <span class="tabular-nums">${o.qty}</span></span>
                ${requester ? `<span class="requester-tag">طالب الطلب: ${U.escapeHtml(requester)}</span>` : ''}
                <span class="badge ${isPaid ? 'badge--paid' : 'badge--unpaid'}">${isPaid ? 'مدفوع فوراً' : 'مضاف للفاتورة'}</span>
              </div>
              <div class="order-row__meta tabular-nums">
                ${U.formatTime(o.createdAt)} • ${U.formatMoney(o.unitPrice, currency())} / وحدة
              </div>
            </div>
            <div class="order-row__actions">
              <span class="order-row__total tabular-nums">${U.formatMoney(total)}</span>
              <button type="button" class="mini-btn" data-toggle-order-pay="${o.id}" title="تبديل حالة الدفع">
                ${isPaid ? 'إلغاء الدفع' : 'دفع الآن'}
              </button>
              <button type="button" class="mini-btn mini-btn--danger" data-delete-order="${o.id}" title="حذف الطلب">✕</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  /**
   * Updates only live numeric/status fields inside the workspace modal (never disrupts inputs).
   */
  function updateWorkspaceLive() {
    if (!ui.activeScreenId) return;
    const scr = getScreenById(ui.activeScreenId);
    if (!scr) return;

    const timerCard = $('ws-timer-card');
    const badge = $('ws-status-badge');
    const timerDigits = $('ws-timer-digits');
    const timerLabel = $('ws-timer-label');
    const timerSub = $('ws-timer-sub');
    const progressTrack = $('ws-progress-track');
    const progressFill = $('ws-progress-fill');

    if (!scr.session) {
      badge.className = 'status-badge status-badge--available';
      badge.textContent = 'متاح';
      timerCard.className = 'ws-timer-card';
      timerLabel.textContent = 'جاهز للبدء';
      timerDigits.textContent = ui.wsDraftType === '30m' ? '00:30:00' : (ui.wsDraftType === '60m' ? '01:00:00' : '00:00:00');
      const estText = ui.wsDraftType === '30m'
        ? `التسعيرة: ${U.formatMoney(currentHalfHourRate(), currency())} لنصف ساعة`
        : `التسعيرة: ${U.formatMoney(currentHourlyRate(), currency())} / ساعة`;
      timerSub.textContent = estText;
      progressTrack.hidden = true;

      $('ws-bill-play').textContent = U.formatMoney(0, currency());
      $('ws-bill-fb-unpaid').textContent = U.formatMoney(0, currency());
      $('ws-bill-fb-row').hidden = !state.settings.foodModuleEnabled;
      $('ws-bill-fb-paid-row').hidden = true;
      U.animateCounter($('ws-bill-total'), 0, currency());
      return;
    }

    const m = computeSessionMetrics(scr.session);
    badge.className = `status-badge status-badge--${m.statusKey}`;
    badge.textContent = m.statusLabel;

    timerCard.className = `ws-timer-card is-${m.statusKey}`;

    if (m.isCountdown) {
      if (m.overdueMs > 0) {
        timerLabel.textContent = 'انتهى الوقت المحدد (وقت إضافي)';
        timerDigits.textContent = `+${U.formatDuration(m.overdueMs)}`;
      } else {
        timerLabel.textContent = scr.session.isPaused ? 'الوقت المتبقي (متوقف مؤقتاً)' : 'الوقت المتبقي';
        timerDigits.textContent = U.formatDuration(m.remainingMs);
      }
      timerSub.textContent = `المدة المحجوزة: ${U.formatHoursMinutes(m.durationMs)} • المنقضي: ${U.formatDuration(m.elapsedMs)}`;
      progressTrack.hidden = false;
      progressFill.style.width = `${m.progressPct.toFixed(1)}%`;
    } else {
      timerLabel.textContent = scr.session.isPaused ? 'وقت مفتوح (متوقف مؤقتاً)' : 'وقت مفتوح (تصاعدي)';
      timerDigits.textContent = U.formatDuration(m.elapsedMs);
      timerSub.textContent = `سعر الساعة: ${U.formatMoney(m.hourlyRate, currency())} • نص ساعة: ${U.formatMoney(m.halfHourRate, currency())}`;
      progressTrack.hidden = true;
    }

    $('ws-bill-play').textContent = U.formatMoney(m.playCost, currency());
    const showFbRow = state.settings.foodModuleEnabled || m.unpaidFbTotal > 0;
    $('ws-bill-fb-row').hidden = !showFbRow;
    $('ws-bill-fb-unpaid').textContent = U.formatMoney(m.unpaidFbTotal, currency());

    $('ws-bill-fb-paid-row').hidden = m.paidFbTotal <= 0;
    $('ws-bill-fb-paid').textContent = U.formatMoney(m.paidFbTotal, currency());

    U.animateCounter($('ws-bill-total'), m.finalTotal, currency(), 'is-updated');
  }

  /* ================= Session Actions ================= */
  function startSession(screenId) {
    const scr = getScreenById(screenId);
    if (!scr || scr.session) return;

    AudioFX.unlock();
    const now = Date.now();
    const type = ui.wsDraftType;
    const durationMs = DURATION_MAP[type];
    const clientName = $('ws-client-name').value.trim();
    const discount = Math.max(0, U.roundMoney($('ws-discount-input').value));
    const hourlyRate = Math.max(0, U.roundMoney($('ws-hourly-rate-input').value));
    const halfHourRate = hourlyRate === currentHourlyRate()
      ? currentHalfHourRate()
      : U.roundMoney(hourlyRate / 2);

    scr.session = {
      id: U.uid('sess'),
      clientName,
      type,
      durationMs,
      hourlyRate,
      halfHourRate,
      startedAt: now,
      lastResumedAt: now,
      accumulatedMs: 0,
      isPaused: false,
      orders: [],
      discount,
      fiveMinAlertFired: false,
      endAlertFired: false
    };

    persist();
    AudioFX.playSoftChime('info');
    showToast(`تم بدء الجلسة على ${scr.name}`, 'success');
    renderWorkspaceStatic();
    updateWorkspaceLive();
    renderDashboard(true);
  }

  function togglePauseSession(screenId) {
    const scr = getScreenById(screenId);
    if (!scr || !scr.session) return;

    AudioFX.unlock();
    const now = Date.now();
    const sess = scr.session;

    if (!sess.isPaused) {
      sess.accumulatedMs = (Number(sess.accumulatedMs) || 0) + (sess.lastResumedAt ? Math.max(0, now - sess.lastResumedAt) : 0);
      sess.lastResumedAt = null;
      sess.isPaused = true;
      showToast(`تم إيقاف ${scr.name} مؤقتاً`, 'info');
    } else {
      sess.lastResumedAt = now;
      sess.isPaused = false;
      showToast(`تم استئناف ${scr.name}`, 'success');
    }

    persist();
    renderWorkspaceStatic();
    updateWorkspaceLive();
    renderDashboard(true);
  }

  function addTimeToSession(screenId, minutes) {
    const scr = getScreenById(screenId);
    if (!scr || !scr.session || scr.session.durationMs === null) return;

    AudioFX.unlock();
    const addMs = minutes * 60 * 1000;
    const sess = scr.session;
    const currentElapsed = computeSessionMetrics(sess).elapsedMs;

    if (currentElapsed > sess.durationMs) {
      sess.durationMs = currentElapsed + addMs;
    } else {
      sess.durationMs += addMs;
    }

    // If extended past 30 minutes, switch billing basis cleanly to hourlyRate
    if (sess.type === '30m' && sess.durationMs > HALF_HOUR_MS) {
      sess.type = '60m';
    }

    const newRemaining = Math.max(0, sess.durationMs - currentElapsed);
    if (newRemaining > FIVE_MIN_MS) sess.fiveMinAlertFired = false;
    if (newRemaining > 0) sess.endAlertFired = false;

    persist();
    AudioFX.playSoftChime('info');
    showToast(`تم إضافة +${minutes} دقيقة إلى ${scr.name}`, 'success');
    updateWorkspaceLive();
    renderDashboard(true);
  }

  /**
   * Ends & settles a session directly via clean custom confirmation (no invoice/receipt modal).
   */
  function requestSettleSession(screenId) {
    const scr = getScreenById(screenId);
    if (!scr || !scr.session) return;

    const now = Date.now();
    const m = computeSessionMetrics(scr.session, now);
    const cur = currency();

    openConfirm({
      title: `إنهاء جلسة ${scr.name}`,
      message: `الإجمالي المطلوب تحصيله: ${U.formatMoney(m.finalTotal, cur)} (اللعب: ${U.formatMoney(m.playCost, cur)}${m.unpaidFbTotal > 0 ? ` + الطلبات: ${U.formatMoney(m.unpaidFbTotal, cur)}` : ''}${m.discount > 0 ? ` - الخصم: ${U.formatMoney(m.discount, cur)}` : ''}). هل تريد تأكيد التحصيل وإغلاق الشاشة؟`,
      okLabel: 'نعم، تأكيد التحصيل',
      cancelLabel: 'إلغاء',
      okVariant: 'success',
      onConfirm: () => {
        const settleNow = Date.now();
        const finalMetrics = computeSessionMetrics(scr.session, settleNow);
        const record = {
          id: U.uid('rec'),
          recordType: 'session',
          shiftId: state.currentShift.id,
          dateKey: U.formatDateKey(settleNow),
          screenId: scr.id,
          screenName: scr.name,
          clientName: scr.session.clientName || 'عميل بدون اسم',
          sessionType: scr.session.type,
          durationSummary: U.SESSION_TYPE_LABELS[scr.session.type] || 'جلسة',
          startedAt: scr.session.startedAt,
          endedAt: settleNow,
          elapsedMs: finalMetrics.elapsedMs,
          billableMs: finalMetrics.billableMs,
          hourlyRate: finalMetrics.hourlyRate,
          orders: (scr.session.orders || []).map((o) => ({ ...o })),
          playCost: finalMetrics.playCost,
          fbUnpaidAtSettle: finalMetrics.unpaidFbTotal,
          fbPaidImmediately: finalMetrics.paidFbTotal,
          fbTotal: finalMetrics.fbTotal,
          discount: finalMetrics.discount,
          netDueAtSettle: finalMetrics.finalTotal,
          totalRevenue: finalMetrics.totalRevenue
        };

        state.history.unshift(record);
        scr.session = null;
        persist();

        AudioFX.playSoftChime('success');
        showToast(`تم تحصيل ${U.formatMoney(record.netDueAtSettle, cur)} وإغلاق ${scr.name}`, 'success', 4200);

        closeModal('modal-screen');
        renderDashboard(true);
        if (ui.activeView === 'history') renderHistoryView();
        if (ui.activeView === 'ledger') renderLedgerView();
      }
    });
  }

  /* ================= Switch Screen ================= */
  function openSwitchScreenModal(sourceScreenId) {
    const source = getScreenById(sourceScreenId);
    if (!source || !source.session) return;

    const available = state.screens.filter((s) => s.id !== source.id && !s.session);
    $('switch-desc').textContent = `اختر الشاشة المتاحة لنقل جلسة (${source.name}) وجميع الطلبات إليها:`;

    if (!available.length) {
      $('switch-targets-grid').innerHTML = `<div class="muted text-sm" style="grid-column:1/-1; text-align:center; padding:1rem 0;">لا توجد شاشات متاحة حالياً للنقل إليها.</div>`;
    } else {
      $('switch-targets-grid').innerHTML = available
        .map((target) => `
          <button type="button" class="switch-target-btn" data-switch-target="${target.id}">
            <span class="tabular-nums" style="font-size:1.15rem;">${U.pad2(target.id)}</span>
            <span class="text-sm">${U.escapeHtml(target.name)}</span>
          </button>
        `)
        .join('');
    }

    openModal('modal-switch');
  }

  function executeSwitchScreen(sourceId, targetId) {
    const source = getScreenById(sourceId);
    const target = getScreenById(targetId);
    if (!source || !source.session || !target || target.session) return;

    target.session = source.session;
    source.session = null;
    ui.activeScreenId = target.id;

    persist();
    closeModal('modal-switch');
    showToast(`تم نقل الجلسة من ${source.name} إلى ${target.name}`, 'success');
    renderWorkspaceStatic();
    updateWorkspaceLive();
    renderDashboard(true);
  }

  /* ================= Workspace Food & Drinks Orders ================= */
  function addOrderToWorkspace() {
    const scr = getScreenById(ui.activeScreenId);
    if (!scr || !scr.session) {
      showToast('يجب بدء الجلسة أولاً لإضافة طلبات على الشاشة.', 'warning');
      return;
    }

    const itemName = $('ws-order-item-name').value.trim();
    const requesterName = $('ws-order-requester').value.trim() || scr.session.clientName || '';
    const unitPrice = U.roundMoney($('ws-order-price').value);
    const qty = Math.max(1, parseInt($('ws-order-qty').value, 10) || 1);

    if (!itemName) {
      showToast('يرجى اختيار صنف أو كتابة اسمه.', 'warning');
      $('ws-order-item-name').focus();
      return;
    }
    if (unitPrice < 0) {
      showToast('سعر الوحدة غير صالح.', 'warning');
      return;
    }

    scr.session.orders = scr.session.orders || [];
    scr.session.orders.push({
      id: U.uid('ord'),
      clientName: requesterName,
      itemName,
      unitPrice,
      qty,
      paymentStatus: ui.wsOrderPayStatus,
      createdAt: Date.now()
    });

    $('ws-order-item-name').value = '';
    $('ws-order-requester').value = '';
    $('ws-order-price').value = '';
    $('ws-order-qty').value = '1';
    ui.wsSelectedMenuId = null;

    persist();
    AudioFX.playSoftChime('info');
    showToast(`تمت إضافة "${itemName}" × ${qty}${requesterName ? ` (${requesterName})` : ''}`, 'success');
    renderWorkspaceMenu();
    renderWorkspaceOrders(scr);
    updateWorkspaceLive();
    renderDashboard(true);
  }

  /* ================= Global Food & Drinks Ledger View ================= */
  function gatherActiveShiftOrders() {
    const list = [];
    state.screens.forEach((scr) => {
      if (!scr.session) return;
      (scr.session.orders || []).forEach((o) => {
        list.push({
          ...o,
          sourceType: 'screen',
          screenId: scr.id,
          sourceLabel: scr.name,
          clientName: o.clientName || scr.session.clientName || 'بدون اسم'
        });
      });
    });

    state.standaloneOrders.forEach((o) => {
      if (o.shiftId !== state.currentShift.id) return;
      list.push({
        ...o,
        sourceType: 'standalone',
        screenId: null,
        sourceLabel: 'طلب مباشر',
        clientName: o.clientName || 'عميل مباشر'
      });
    });

    let archivedFbPaid = 0;
    let archivedOrdersCount = 0;
    state.history.forEach((rec) => {
      if (rec.shiftId !== state.currentShift.id) return;
      if (rec.recordType === 'session') {
        archivedFbPaid += Number(rec.fbTotal) || 0;
        archivedOrdersCount += (rec.orders || []).length;
      }
    });

    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { list, archivedFbPaid, archivedOrdersCount };
  }

  function renderLedgerView() {
    if (!state.settings.foodModuleEnabled) return;
    const { list, archivedFbPaid, archivedOrdersCount } = gatherActiveShiftOrders();

    let unpaidSum = 0;
    let paidSum = archivedFbPaid;
    list.forEach((o) => {
      const t = (Number(o.unitPrice) || 0) * (Number(o.qty) || 1);
      if (o.paymentStatus === 'paid') paidSum += t;
      else unpaidSum += t;
    });

    $('ledger-total-orders').textContent = String(list.length + archivedOrdersCount);
    U.animateCounter($('ledger-unpaid-total'), unpaidSum, currency());
    U.animateCounter($('ledger-paid-total'), paidSum, currency());

    const filtered = list.filter((o) => {
      if (ui.ledgerFilter === 'all') return true;
      return o.paymentStatus === ui.ledgerFilter;
    });

    const tbody = $('ledger-table-body');
    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-state">لا توجد طلبات مطابقة في الوردية الحالية.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((o) => {
        const lineTotal = (Number(o.unitPrice) || 0) * (Number(o.qty) || 1);
        const isPaid = o.paymentStatus === 'paid';
        return `
          <tr>
            <td class="tabular-nums">${U.formatTime(o.createdAt)}</td>
            <td><strong>${U.escapeHtml(o.sourceLabel)}</strong></td>
            <td>${U.escapeHtml(o.clientName)}</td>
            <td>${U.escapeHtml(o.itemName)}</td>
            <td class="tabular-nums">${o.qty}</td>
            <td class="tabular-nums">${U.formatMoney(o.unitPrice, currency())}</td>
            <td class="tabular-nums"><strong>${U.formatMoney(lineTotal, currency())}</strong></td>
            <td><span class="badge ${isPaid ? 'badge--paid' : 'badge--unpaid'}">${isPaid ? 'مدفوع فوراً' : 'مضاف للفاتورة'}</span></td>
            <td>
              ${o.sourceType === 'screen'
                ? `<button type="button" class="mini-btn" data-ledger-toggle="${o.id}" data-ledger-screen="${o.screenId}">${isPaid ? 'إلغاء الدفع' : 'تحديد كمدفوع'}</button>`
                : ''
              }
              <button type="button" class="mini-btn mini-btn--danger" data-ledger-delete="${o.id}" data-ledger-screen="${o.screenId || ''}" data-ledger-source="${o.sourceType}">حذف</button>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function openStandaloneOrderModal() {
    const activeScreens = state.screens.filter((s) => s.session);
    const targetSelect = $('so-target-screen');
    targetSelect.innerHTML = [
      `<option value="">طلب مباشر (كافيتريا بدون شاشة)</option>`,
      ...activeScreens.map((s) => `<option value="${s.id}">${U.escapeHtml(s.name)} — ${U.escapeHtml(s.session.clientName || 'بدون اسم')}</option>`)
    ].join('');

    const menuSelect = $('so-menu-select');
    menuSelect.innerHTML = [
      `<option value="">— اختر من القائمة أو أدخل يدوياً —</option>`,
      ...state.menu.map((item) => `<option value="${item.id}">${U.escapeHtml(item.name)} (${U.formatMoney(item.price, currency())})</option>`)
    ].join('');

    $('so-client-name').value = '';
    $('so-item-name').value = '';
    $('so-price').value = '0';
    $('so-qty').value = '1';
    $('so-pay-status').value = 'paid';
    $('so-pay-status').disabled = true;
    openModal('modal-standalone-order');
  }

  function saveStandaloneOrder() {
    const targetScreenVal = $('so-target-screen').value;
    const itemName = $('so-item-name').value.trim();
    const unitPrice = Math.max(0, U.roundMoney($('so-price').value));
    const qty = Math.max(1, parseInt($('so-qty').value, 10) || 1);
    const payStatus = $('so-pay-status').value;
    const clientName = $('so-client-name').value.trim();

    if (!itemName) {
      showToast('يرجى إدخال اسم الصنف.', 'warning');
      return;
    }

    const order = {
      id: U.uid('ord'),
      shiftId: state.currentShift.id,
      dateKey: U.formatDateKey(Date.now()),
      clientName,
      itemName,
      unitPrice,
      qty,
      paymentStatus: targetScreenVal ? payStatus : 'paid',
      createdAt: Date.now()
    };

    if (targetScreenVal) {
      const scr = getScreenById(targetScreenVal);
      if (scr && scr.session) {
        scr.session.orders = scr.session.orders || [];
        scr.session.orders.push(order);
        showToast(`تمت إضافة الطلب إلى ${scr.name}`, 'success');
      }
    } else {
      state.standaloneOrders.unshift(order);
      showToast('تم تسجيل الطلب المباشر بنجاح', 'success');
    }

    persist();
    AudioFX.playSoftChime('info');
    closeModal('modal-standalone-order');
    renderLedgerView();
    renderDashboard(true);
  }

  /* ================= Daily Shift Summary & History View ================= */
  function renderHistoryView() {
    const shiftIds = new Set([state.currentShift.id]);
    state.history.forEach((r) => shiftIds.add(Number(r.shiftId) || 1));
    state.standaloneOrders.forEach((o) => shiftIds.add(Number(o.shiftId) || 1));

    const shiftSelect = $('history-shift-filter');
    const prevShiftVal = shiftSelect.value || 'all';
    const sortedShifts = Array.from(shiftIds).sort((a, b) => b - a);
    shiftSelect.innerHTML = [
      `<option value="all">جميع الورديات</option>`,
      ...sortedShifts.map((id) => `<option value="${id}">الوردية #${id}${id === state.currentShift.id ? ' (الحالية)' : ''}</option>`)
    ].join('');
    shiftSelect.value = sortedShifts.map(String).includes(prevShiftVal) || prevShiftVal === 'all' ? prevShiftVal : 'all';

    const dateFilter = $('history-date-filter').value;
    const shiftFilter = shiftSelect.value;
    const query = $('history-search-filter').value.trim().toLowerCase();

    const standaloneAsRows = state.standaloneOrders.map((o) => {
      const lineTotal = U.roundMoney((Number(o.unitPrice) || 0) * (Number(o.qty) || 1));
      return {
        id: o.id,
        recordType: 'standalone_order',
        shiftId: Number(o.shiftId) || state.currentShift.id,
        dateKey: o.dateKey || U.formatDateKey(o.createdAt),
        screenName: 'طلب مباشر',
        clientName: o.clientName || 'عميل مباشر',
        durationSummary: `${o.itemName} × ${o.qty}`,
        endedAt: o.createdAt,
        billableMs: 0,
        playCost: 0,
        fbTotal: lineTotal,
        discount: 0,
        totalRevenue: lineTotal
      };
    });

    const combined = [...state.history, ...standaloneAsRows].sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));

    const filtered = combined.filter((rec) => {
      if (dateFilter && rec.dateKey !== dateFilter) return false;
      if (shiftFilter !== 'all' && String(rec.shiftId) !== shiftFilter) return false;
      if (query) {
        const hay = `${rec.clientName || ''} ${rec.screenName || ''} ${rec.durationSummary || rec.playerModeSummary || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    let totalRevenue = 0;
    let gamingRevenue = 0;
    let fbRevenue = 0;
    let discountTotal = 0;
    let totalPlayMs = 0;
    let sessionsCount = 0;

    filtered.forEach((rec) => {
      totalRevenue += Number(rec.totalRevenue) || 0;
      gamingRevenue += Number(rec.playCost) || 0;
      fbRevenue += Number(rec.fbTotal) || 0;
      discountTotal += Number(rec.discount) || 0;
      totalPlayMs += Number(rec.billableMs) || 0;
      if (rec.recordType !== 'standalone_order') sessionsCount += 1;
    });

    const cur = currency();
    U.animateCounter($('hist-total-revenue'), totalRevenue, cur);
    $('hist-discount-sub').textContent = `الخصومات: ${U.formatMoney(discountTotal, cur)}`;
    U.animateCounter($('hist-gaming-revenue'), gamingRevenue, cur);
    $('hist-playtime-sub').textContent = `إجمالي الوقت: ${U.formatHoursMinutes(totalPlayMs)}`;
    U.animateCounter($('hist-fb-revenue'), fbRevenue, cur);
    $('hist-sessions-count').textContent = String(sessionsCount);
    $('hist-avg-sub').textContent = `متوسط الجلسة: ${U.formatMoney(sessionsCount ? totalRevenue / sessionsCount : 0, cur)}`;

    const grossSum = gamingRevenue + fbRevenue;
    const gPct = grossSum > 0 ? Math.round((gamingRevenue / grossSum) * 100) : 0;
    const fPct = grossSum > 0 ? 100 - gPct : 0;
    $('rev-pct-gaming').textContent = `${gPct}%`;
    $('rev-pct-fb').textContent = `${fPct}%`;
    $('rev-bar-gaming').style.width = `${gPct}%`;
    $('rev-bar-fb').style.width = `${fPct}%`;

    const tbody = $('history-table-body');
    const colCount = state.settings.foodModuleEnabled ? 9 : 8;
    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="${colCount}" class="empty-state">لا توجد جلسات مؤرشفة مطابقة للفلاتر المحددة.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((rec) => {
        const isStandalone = rec.recordType === 'standalone_order';
        const durLabel = rec.durationSummary || U.SESSION_TYPE_LABELS[rec.sessionType] || 'جلسة';
        return `
          <tr>
            <td class="tabular-nums">${U.formatDateTime(rec.endedAt)}</td>
            <td class="tabular-nums">#${rec.shiftId}</td>
            <td><strong>${U.escapeHtml(rec.screenName)}</strong></td>
            <td>${U.escapeHtml(rec.clientName)}</td>
            <td class="tabular-nums">${isStandalone ? U.escapeHtml(durLabel) : `${U.escapeHtml(durLabel)} • ${U.formatDuration(rec.billableMs)}`}</td>
            <td class="tabular-nums">${U.formatMoney(rec.playCost)}</td>
            ${state.settings.foodModuleEnabled ? `<td class="tabular-nums">${U.formatMoney(rec.fbTotal)}</td>` : ''}
            <td class="tabular-nums">${rec.discount > 0 ? `-${U.formatMoney(rec.discount)}` : '0.00'}</td>
            <td class="tabular-nums"><strong>${U.formatMoney(rec.totalRevenue, cur)}</strong></td>
          </tr>
        `;
      })
      .join('');
  }

  function handleResetShift() {
    const activeCount = state.screens.filter((s) => s.session).length;
    const warningNote = activeCount > 0
      ? ` تنبيه: يوجد حالياً ${activeCount} شاشات نشطة ستبقى مفتوحة ويمكنك تصفيتها على الوردية الجديدة.`
      : '';

    openConfirm({
      title: `إنهاء الوردية #${state.currentShift.id} وبدء وردية جديدة`,
      message: `سيتم تصفير عداد الإيرادات للوردية الحالية والبدء بالوردية #${state.currentShift.id + 1} مع الاحتفاظ الكامل بجميع السجلات السابقة في الأرشيف.${warningNote}`,
      okLabel: 'بدء وردية جديدة',
      okVariant: 'danger',
      onConfirm: () => {
        state.standaloneOrders.forEach((o) => {
          if (o.shiftId === state.currentShift.id) {
            const lineTotal = U.roundMoney((Number(o.unitPrice) || 0) * (Number(o.qty) || 1));
            state.history.unshift({
              id: U.uid('rec'),
              recordType: 'standalone_order',
              shiftId: o.shiftId,
              dateKey: o.dateKey || U.formatDateKey(o.createdAt),
              screenName: 'طلب مباشر',
              clientName: o.clientName || 'عميل مباشر',
              durationSummary: `${o.itemName} × ${o.qty}`,
              endedAt: o.createdAt,
              billableMs: 0,
              playCost: 0,
              fbTotal: lineTotal,
              fbUnpaidAtSettle: 0,
              fbPaidImmediately: lineTotal,
              discount: 0,
              totalRevenue: lineTotal
            });
          }
        });
        state.standaloneOrders = state.standaloneOrders.filter((o) => o.shiftId !== state.currentShift.id);

        state.currentShift = {
          id: state.currentShift.id + 1,
          startedAt: Date.now(),
          dateKey: U.formatDateKey(Date.now())
        };

        persist();
        syncHeaderAndModuleVisibility();
        renderDashboard(true);
        renderHistoryView();
        showToast(`تم بدء الوردية الجديدة #${state.currentShift.id}`, 'success');
      }
    });
  }

  /* ================= Settings Modal ================= */
  function openSettingsModal(initialTab = 'general') {
    $('set-lounge-name').value = state.settings.loungeName;
    $('set-currency').value = state.settings.currency;
    $('set-hourly-rate').value = String(currentHourlyRate());
    $('set-half-hour-rate').value = String(currentHalfHourRate());
    $('set-fb-enabled').checked = Boolean(state.settings.foodModuleEnabled);
    $('set-screen-summary').textContent = `لديك حالياً ${state.screens.length} شاشة. يمكنك إضافة أو حذف الشاشات مباشرة من لوحة الشاشات الرئيسية.`;

    resetMenuForm();
    renderSettingsMenuTable();
    $('storage-info-text').textContent = Store.getStorageSizeInfo();

    switchSettingsTab(initialTab);
    openModal('modal-settings');
  }

  function switchSettingsTab(tabName) {
    $$('.modal-tab[data-settings-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.settingsTab === tabName);
    });
    $$('.settings-pane[data-settings-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.settingsPane !== tabName;
      pane.classList.toggle('is-active', pane.dataset.settingsPane === tabName);
    });
  }

  function saveGeneralSettings() {
    const loungeName = $('set-lounge-name').value.trim() || 'صالة بلايستيشن برو';
    const cur = $('set-currency').value.trim();
    const hourlyRate = Math.max(0, U.roundMoney($('set-hourly-rate').value));
    const halfHourRate = Math.max(0, U.roundMoney($('set-half-hour-rate').value));
    const fbEnabled = $('set-fb-enabled').checked;

    state.settings.loungeName = loungeName;
    state.settings.currency = cur;
    state.settings.hourlyRate = hourlyRate;
    state.settings.halfHourRate = halfHourRate;
    state.settings.foodModuleEnabled = fbEnabled;

    persist();
    syncHeaderAndModuleVisibility();
    renderDashboard(true);
    if (ui.activeScreenId) {
      if (!getScreenById(ui.activeScreenId)?.session) {
        $('ws-hourly-rate-input').value = String(hourlyRate);
      }
      renderWorkspaceStatic();
      updateWorkspaceLive();
    }
    if (ui.activeView === 'history') renderHistoryView();
    showToast('تم حفظ إعدادات الصالة والتسعيرة بنجاح', 'success');
  }

  function resetMenuForm() {
    ui.editingMenuId = null;
    $('menu-form-heading').textContent = 'إضافة صنف جديد';
    $('btn-save-menu-item').textContent = 'إضافة للقائمة';
    $('btn-cancel-menu-edit').hidden = true;
    $('menu-item-name').value = '';
    $('menu-item-price').value = '';
    $('menu-item-category').value = 'مشروبات باردة';
  }

  function renderSettingsMenuTable() {
    const tbody = $('settings-menu-body');
    if (!state.menu.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="empty-state">لا توجد أصناف في القائمة بعد.</td></tr>`;
      return;
    }
    tbody.innerHTML = state.menu
      .map((item) => `
        <tr>
          <td><strong>${U.escapeHtml(item.name)}</strong></td>
          <td><span class="badge">${U.escapeHtml(item.category)}</span></td>
          <td class="tabular-nums">${U.formatMoney(item.price, currency())}</td>
          <td>
            <button type="button" class="mini-btn" data-edit-menu="${item.id}">تعديل</button>
            <button type="button" class="mini-btn mini-btn--danger" data-delete-menu="${item.id}">حذف</button>
          </td>
        </tr>
      `)
      .join('');
  }

  function saveMenuItem() {
    const name = $('menu-item-name').value.trim();
    const price = Math.max(0, U.roundMoney($('menu-item-price').value));
    const category = $('menu-item-category').value;

    if (!name) {
      showToast('يرجى إدخال اسم الصنف.', 'warning');
      $('menu-item-name').focus();
      return;
    }

    if (ui.editingMenuId) {
      const target = state.menu.find((i) => i.id === ui.editingMenuId);
      if (target) {
        target.name = name;
        target.price = price;
        target.category = category;
        showToast('تم تحديث الصنف بنجاح', 'success');
      }
    } else {
      state.menu.push({ id: U.uid('menu'), name, price, category });
      showToast('تمت إضافة الصنف للقائمة', 'success');
    }

    persist();
    resetMenuForm();
    renderSettingsMenuTable();
    if (ui.activeScreenId && state.settings.foodModuleEnabled) {
      renderWorkspaceMenu();
    }
  }

  function requestDeleteMenuItem(menuId) {
    const item = state.menu.find((i) => i.id === menuId);
    if (!item) return;

    openConfirm({
      title: `حذف ${item.name}`,
      message: 'هل أنت متأكد أنك تريد حذف هذا المنتج؟',
      okLabel: 'نعم، احذف',
      cancelLabel: 'إلغاء',
      okVariant: 'danger',
      onConfirm: () => {
        state.menu = state.menu.filter((i) => i.id !== menuId);
        if (ui.editingMenuId === menuId) resetMenuForm();
        persist();
        renderSettingsMenuTable();
        if (ui.activeScreenId && state.settings.foodModuleEnabled) {
          renderWorkspaceMenu();
        }
        showToast(`تم حذف "${item.name}" من القائمة`, 'info');
      }
    });
  }

  /* ================= Backup Import / Export ================= */
  function handleExportJson() {
    const filename = Store.exportBackup(state);
    showToast(`تم تصدير النسخة الاحتياطية: ${filename}`, 'success', 4200);
  }

  function handleImportFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const importedState = Store.parseBackupJson(String(reader.result));
        openConfirm({
          title: 'استيراد نسخة احتياطية',
          message: `هل تريد استبدال البيانات الحالية بالملف "${file.name}"؟ (${importedState.screens.length} شاشة • ${importedState.history.length} سجل مؤرشف • ${importedState.menu.length} صنف).`,
          okLabel: 'نعم، استيراد الآن',
          okVariant: 'primary',
          onConfirm: () => {
            state = importedState;
            AudioFX.setMuted(state.settings.muted);
            persist();
            syncHeaderAndModuleVisibility();
            renderDashboard(true);
            if (ui.activeView === 'history') renderHistoryView();
            if (ui.activeView === 'ledger') renderLedgerView();
            renderSettingsMenuTable();
            $('storage-info-text').textContent = Store.getStorageSizeInfo();
            showToast('تم استيراد النسخة الاحتياطية بنجاح', 'success');
          }
        });
      } catch (err) {
        showToast(err.message || 'تعذّر قراءة ملف النسخة الاحتياطية.', 'danger', 4500);
      } finally {
        $('input-import-json').value = '';
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  /* ================= Real-Time 1-Second Tick & Alerts ================= */
  function checkAlerts(now) {
    let dirty = false;
    state.screens.forEach((scr) => {
      const sess = scr.session;
      if (!sess || sess.isPaused || sess.durationMs === null) return;

      const m = computeSessionMetrics(sess, now);
      if (m.remainingMs <= FIVE_MIN_MS && m.remainingMs > 0 && !sess.fiveMinAlertFired) {
        sess.fiveMinAlertFired = true;
        dirty = true;
        AudioFX.playFiveMinWarning();
        showToast(`تنبيه: يتبقى أقل من 5 دقائق على انتهاء ${scr.name}!`, 'warning', 7000);
      }
      if (m.remainingMs <= 0 && !sess.endAlertFired) {
        sess.endAlertFired = true;
        dirty = true;
        AudioFX.playTimeUpAlert();
        showToast(`انتهى الوقت المحدد لـ ${scr.name}!`, 'danger', 8000);
      }
    });
    if (dirty) persist();
  }

  function tick() {
    const now = Date.now();
    $('header-clock').textContent = new Date(now).toLocaleTimeString('en-GB', { hour12: false });

    checkAlerts(now);

    if (ui.activeView === 'dashboard') {
      renderDashboard(false);
    }
    if (ui.activeScreenId) {
      updateWorkspaceLive();
    }
  }

  /* ================= Event Binding ================= */
  function bindEvents() {
    document.addEventListener('pointerdown', () => AudioFX.unlock(), { once: true });

    $$('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    $('btn-sound-toggle').addEventListener('click', () => {
      const nextMuted = !AudioFX.isMuted();
      AudioFX.setMuted(nextMuted);
      state.settings.muted = nextMuted;
      persist();
      syncHeaderAndModuleVisibility();
      if (!nextMuted) AudioFX.playSoftChime('info');
      showToast(nextMuted ? 'تم كتم صوت التنبيهات' : 'تم تفعيل صوت التنبيهات', 'info');
    });

    $('btn-open-settings').addEventListener('click', () => openSettingsModal('general'));
    $('btn-setup-quick').addEventListener('click', () => openSettingsModal('general'));

    // Dynamic Add Screen controls
    $('btn-add-screen').addEventListener('click', addNewScreen);
    $('add-screen-name-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addNewScreen();
      }
    });

    // Dashboard filter pills
    $$('[data-screen-filter]').forEach((pill) => {
      pill.addEventListener('click', () => {
        ui.screenFilter = pill.dataset.screenFilter;
        $$('[data-screen-filter]').forEach((p) => p.classList.toggle('is-active', p === pill));
        renderDashboard(true);
      });
    });

    // Screen grid: delete screen OR open workspace
    $('screens-grid').addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-delete-screen]');
      if (delBtn) {
        e.stopPropagation();
        requestDeleteScreen(Number(delBtn.dataset.deleteScreen));
        return;
      }
      const card = e.target.closest('.screen-card[data-screen-id]');
      if (!card) return;
      openScreenWorkspace(Number(card.dataset.screenId));
    });

    $('screens-grid').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('.screen-card[data-screen-id]');
      if (!card || e.target.closest('[data-delete-screen]')) return;
      e.preventDefault();
      openScreenWorkspace(Number(card.dataset.screenId));
    });

    // Close modals via close button or backdrop click
    document.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) {
        closeModal(closeBtn.dataset.closeModal);
        return;
      }
      if (e.target.classList && e.target.classList.contains('modal-backdrop') && e.target.id !== 'modal-confirm') {
        closeModal(e.target.id);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeTopmostModal();
      }
    });

    // Reusable confirm dialog buttons
    $('btn-confirm-cancel').addEventListener('click', () => closeModal('modal-confirm'));
    $('btn-confirm-ok').addEventListener('click', () => {
      const cb = ui.confirmCallback;
      closeModal('modal-confirm');
      if (typeof cb === 'function') cb();
    });

    // === Workspace Events ===
    $('ws-btn-delete-screen').addEventListener('click', () => {
      if (ui.activeScreenId) requestDeleteScreen(ui.activeScreenId);
    });

    $('ws-client-name').addEventListener('input', (e) => {
      const scr = getScreenById(ui.activeScreenId);
      if (scr && scr.session) {
        scr.session.clientName = e.target.value;
        persist();
      }
    });

    $('ws-discount-input').addEventListener('input', (e) => {
      const scr = getScreenById(ui.activeScreenId);
      if (scr && scr.session) {
        scr.session.discount = Math.max(0, U.roundMoney(e.target.value));
        persist();
        updateWorkspaceLive();
      }
    });

    // Editable unified hourly rate directly inside Screen Controls
    $('ws-hourly-rate-input').addEventListener('input', (e) => {
      const newHourly = Math.max(0, U.roundMoney(e.target.value));
      const newHalf = U.roundMoney(newHourly / 2);

      state.settings.hourlyRate = newHourly;
      state.settings.halfHourRate = newHalf;

      const scr = getScreenById(ui.activeScreenId);
      if (scr && scr.session) {
        scr.session.hourlyRate = newHourly;
        scr.session.halfHourRate = newHalf;
      }

      persist();
      syncHeaderAndModuleVisibility();
      syncWorkspaceRateLabels();
      updateWorkspaceLive();
      renderDashboard(true);
    });

    $$('#ws-session-type-group .segment-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.wsDraftType = btn.dataset.sessionType;
        renderWorkspaceStatic();
        updateWorkspaceLive();
      });
    });

    $('ws-btn-start').addEventListener('click', () => startSession(ui.activeScreenId));
    $('ws-btn-pause').addEventListener('click', () => togglePauseSession(ui.activeScreenId));
    $('ws-btn-add15').addEventListener('click', () => addTimeToSession(ui.activeScreenId, 15));
    $('ws-btn-add30').addEventListener('click', () => addTimeToSession(ui.activeScreenId, 30));
    $('ws-btn-switch').addEventListener('click', () => openSwitchScreenModal(ui.activeScreenId));
    $('ws-btn-settle').addEventListener('click', () => requestSettleSession(ui.activeScreenId));

    // Switch target click
    $('switch-targets-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-switch-target]');
      if (!btn) return;
      executeSwitchScreen(ui.activeScreenId, Number(btn.dataset.switchTarget));
    });

    // Workspace F&B quick menu categories & item selection
    $('ws-menu-cats').addEventListener('click', (e) => {
      const pill = e.target.closest('[data-ws-cat]');
      if (!pill) return;
      ui.wsMenuCategory = pill.dataset.wsCat;
      renderWorkspaceMenu();
    });

    $('ws-quick-menu').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-menu-id]');
      if (!btn) return;
      const item = state.menu.find((i) => i.id === btn.dataset.menuId);
      if (!item) return;
      ui.wsSelectedMenuId = item.id;
      $('ws-order-item-name').value = item.name;
      $('ws-order-price').value = String(item.price);
      renderWorkspaceMenu();
      $('ws-order-requester').focus();
    });

    // Auto-fill price when choosing an item via the datalist dropdown
    $('ws-order-item-name').addEventListener('input', (e) => {
      const val = e.target.value.trim();
      const matched = state.menu.find((i) => i.name === val);
      if (matched) {
        ui.wsSelectedMenuId = matched.id;
        $('ws-order-price').value = String(matched.price);
      } else {
        ui.wsSelectedMenuId = null;
      }
    });

    $('ws-qty-dec').addEventListener('click', () => {
      const el = $('ws-order-qty');
      el.value = String(Math.max(1, (parseInt(el.value, 10) || 1) - 1));
    });
    $('ws-qty-inc').addEventListener('click', () => {
      const el = $('ws-order-qty');
      el.value = String((parseInt(el.value, 10) || 1) + 1);
    });

    $$('#ws-order-pay-status .segment-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.wsOrderPayStatus = btn.dataset.payStatus;
        $$('#ws-order-pay-status .segment-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });

    $('ws-btn-add-order').addEventListener('click', addOrderToWorkspace);

    // Toggle pay status or delete existing order inside workspace
    $('ws-orders-list').addEventListener('click', (e) => {
      const scr = getScreenById(ui.activeScreenId);
      if (!scr || !scr.session) return;

      const toggleBtn = e.target.closest('[data-toggle-order-pay]');
      if (toggleBtn) {
        const order = (scr.session.orders || []).find((o) => o.id === toggleBtn.dataset.toggleOrderPay);
        if (order) {
          order.paymentStatus = order.paymentStatus === 'paid' ? 'unpaid' : 'paid';
          persist();
          renderWorkspaceOrders(scr);
          updateWorkspaceLive();
          renderDashboard(true);
        }
        return;
      }

      const delBtn = e.target.closest('[data-delete-order]');
      if (delBtn) {
        scr.session.orders = (scr.session.orders || []).filter((o) => o.id !== delBtn.dataset.deleteOrder);
        persist();
        renderWorkspaceOrders(scr);
        updateWorkspaceLive();
        renderDashboard(true);
        showToast('تم حذف الطلب', 'info');
      }
    });

    // === Global Ledger View ===
    $$('[data-ledger-filter]').forEach((pill) => {
      pill.addEventListener('click', () => {
        ui.ledgerFilter = pill.dataset.ledgerFilter;
        $$('[data-ledger-filter]').forEach((p) => p.classList.toggle('is-active', p === pill));
        renderLedgerView();
      });
    });

    $('btn-add-standalone-order').addEventListener('click', openStandaloneOrderModal);
    $('btn-save-standalone-order').addEventListener('click', saveStandaloneOrder);

    $('so-menu-select').addEventListener('change', (e) => {
      const item = state.menu.find((i) => i.id === e.target.value);
      if (item) {
        $('so-item-name').value = item.name;
        $('so-price').value = String(item.price);
      }
    });

    $('so-target-screen').addEventListener('change', (e) => {
      const hasScreen = Boolean(e.target.value);
      $('so-pay-status').value = hasScreen ? 'unpaid' : 'paid';
      $('so-pay-status').disabled = !hasScreen;
    });

    $('ledger-table-body').addEventListener('click', (e) => {
      const toggleBtn = e.target.closest('[data-ledger-toggle]');
      if (toggleBtn) {
        const scr = getScreenById(toggleBtn.dataset.ledgerScreen);
        if (scr && scr.session) {
          const order = (scr.session.orders || []).find((o) => o.id === toggleBtn.dataset.ledgerToggle);
          if (order) {
            order.paymentStatus = order.paymentStatus === 'paid' ? 'unpaid' : 'paid';
            persist();
            renderLedgerView();
            renderDashboard(true);
          }
        }
        return;
      }

      const delBtn = e.target.closest('[data-ledger-delete]');
      if (delBtn) {
        const source = delBtn.dataset.ledgerSource;
        const orderId = delBtn.dataset.ledgerDelete;
        if (source === 'screen') {
          const scr = getScreenById(delBtn.dataset.ledgerScreen);
          if (scr && scr.session) {
            scr.session.orders = (scr.session.orders || []).filter((o) => o.id !== orderId);
          }
        } else {
          state.standaloneOrders = state.standaloneOrders.filter((o) => o.id !== orderId);
        }
        persist();
        renderLedgerView();
        renderDashboard(true);
        showToast('تم حذف الطلب', 'info');
      }
    });

    // === History View ===
    $('history-date-filter').addEventListener('change', renderHistoryView);
    $('history-shift-filter').addEventListener('change', renderHistoryView);
    $('history-search-filter').addEventListener('input', renderHistoryView);
    $('btn-clear-history-filters').addEventListener('click', () => {
      $('history-date-filter').value = '';
      $('history-shift-filter').value = 'all';
      $('history-search-filter').value = '';
      renderHistoryView();
    });

    $('btn-export-backup-history').addEventListener('click', handleExportJson);
    $('btn-reset-shift').addEventListener('click', handleResetShift);

    $('btn-clear-all-history').addEventListener('click', () => {
      openConfirm({
        title: 'مسح السجل بالكامل',
        message: 'سيتم حذف جميع الجلسات والطلبات المؤرشفة نهائياً من هذا الجهاز. يُنصح بتصدير نسخة احتياطية أولاً.',
        okLabel: 'مسح نهائي',
        okVariant: 'danger',
        onConfirm: () => {
          state.history = [];
          state.standaloneOrders = [];
          persist();
          renderHistoryView();
          renderDashboard(true);
          showToast('تم مسح السجل بالكامل', 'info');
        }
      });
    });

    // === Settings Modal ===
    $$('.modal-tab[data-settings-tab]').forEach((tab) => {
      tab.addEventListener('click', () => switchSettingsTab(tab.dataset.settingsTab));
    });

    // Auto-recalculate half-hour rate when hourly rate changes in Settings
    $('set-hourly-rate').addEventListener('input', (e) => {
      const hourly = Math.max(0, U.roundMoney(e.target.value));
      $('set-half-hour-rate').value = String(U.roundMoney(hourly / 2));
    });

    $('btn-save-settings').addEventListener('click', saveGeneralSettings);
    $('btn-test-sound').addEventListener('click', () => {
      AudioFX.unlock();
      if (AudioFX.isMuted()) {
        showToast('الصوت مكتوم حالياً! فعّله من أيقونة السماعة بالأعلى.', 'warning');
        return;
      }
      AudioFX.playFiveMinWarning();
      showToast('تم تشغيل نغمة تنبيه الـ 5 دقائق', 'info');
    });

    $('btn-save-menu-item').addEventListener('click', saveMenuItem);
    $('btn-cancel-menu-edit').addEventListener('click', resetMenuForm);

    $('settings-menu-body').addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-menu]');
      if (editBtn) {
        const item = state.menu.find((i) => i.id === editBtn.dataset.editMenu);
        if (!item) return;
        ui.editingMenuId = item.id;
        $('menu-form-heading').textContent = 'تعديل صنف';
        $('btn-save-menu-item').textContent = 'حفظ التعديل';
        $('btn-cancel-menu-edit').hidden = false;
        $('menu-item-name').value = item.name;
        $('menu-item-price').value = String(item.price);
        $('menu-item-category').value = item.category;
        $('menu-item-name').focus();
        return;
      }

      const delBtn = e.target.closest('[data-delete-menu]');
      if (delBtn) {
        requestDeleteMenuItem(delBtn.dataset.deleteMenu);
      }
    });

    // Backup import / export
    $('btn-export-json').addEventListener('click', handleExportJson);
    $('btn-trigger-import').addEventListener('click', () => $('input-import-json').click());
    $('input-import-json').addEventListener('change', (e) => handleImportFile(e.target.files[0]));
  }

  /* ================= Boot ================= */
  function init() {
    syncHeaderAndModuleVisibility();
    bindEvents();
    renderDashboard(true);
    tick();
    ui.tickTimer = global.setInterval(tick, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
