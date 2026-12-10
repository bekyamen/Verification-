/* ── Paycheck Mini App — app.js ───────────────────────────────────────────────
 * Vanilla JS, no build step required.
 * All API calls go through /api/* (same origin).
 */


'use strict';

// ── Telegram WebApp SDK ─────────────────────────────────────────────────────
const tg = window.Telegram?.WebApp ?? null;
if (tg) {
  tg.ready();
  tg.expand();
  try { tg.enableClosingConfirmation(); } catch (e) {}
}



// ── State ────────────────────────────────────────────────────────────────────
let _token         = localStorage.getItem('cf_token') || null;
let _tgInitData    = tg?.initData || '';
let _tgUser        = tg?.initDataUnsafe?.user || null;
let _profile       = null;
let _accounts      = [];
let _cashiers      = [];
let _currentNav    = 'home';
let _currentScreen = 'loading';
let _navStack      = [];
let _handlingPop   = false;

const _onTgBackClick = () => {
  if (typeof window.handleAppBack === 'function') window.handleAppBack(false);
};
if (tg?.BackButton) {
  try { tg.BackButton.onClick(_onTgBackClick); } catch (_) {}
}

window.addEventListener('popstate', () => {
  const modalOpen = Boolean(document.getElementById('camera-scanner-modal')?.classList.contains('show'));
  const sheetOpen = Boolean(document.querySelector('.modal-overlay.show'));
  const rootTab = isAdminRole() ? 'home' : 'verify';
  const isAuth = (_currentScreen === 'register' || _currentScreen === 'login' || _currentScreen === 'loading');
  if (modalOpen || sheetOpen || (!isAuth && (_navStack.length > 0 || _currentScreen !== rootTab))) {
    window.handleAppBack(true);
  }
});

// ── API helpers ──────────────────────────────────────────────────────────────
async function api(method, path, body, isFormData = false) {
  const headers = {};
  if (!isFormData) headers['Content-Type'] = 'application/json';
  if (_token) headers['Authorization'] = `Bearer ${_token}`;

  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers,
      cache: method === 'GET' ? 'no-store' : 'default',
      body: isFormData ? body : (body !== undefined ? JSON.stringify(body) : undefined),
    });
  } catch (err) {
    return { ok: false, status: 0, data: { error: 'Network error. Please check your connection.' } };
  }

  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ── Toast ────────────────────────────────────────────────────────────────────
let _toastTimeout;
function toast(msg, durationMs) {
  const el = document.getElementById('toast');
  if (!el) return;
  const text = String(msg || '');
  const resolvedMs =
    typeof durationMs === 'number' && durationMs > 0
      ? durationMs
      : Math.min(12000, Math.max(4000, 2500 + text.length * 60));
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(_toastTimeout);
  _toastTimeout = setTimeout(() => el.classList.remove('show'), resolvedMs);
}

// ── Haptic feedback ──────────────────────────────────────────────────────────
function haptic(type = 'light') {
  if (!tg?.HapticFeedback) return;
  if (type === 'success' || type === 'error' || type === 'warning') {
    tg.HapticFeedback.notificationOccurred(type);
  } else if (type === 'selection') {
    tg.HapticFeedback.selectionChanged();
  } else {
    tg.HapticFeedback.impactOccurred(type);
  }
}

// ── Role helpers ─────────────────────────────────────────────────────────────
function isAdminRole() {
  if (!_profile) return false;
  return _profile.isAdmin ?? ['OWNER', 'MANAGER', 'ADMIN'].includes(_profile.role);
}

// ── Screen routing & Back navigation ─────────────────────────────────────────
window.pushBackHistoryState = function (tag) {
  if (_handlingPop) return;
  try {
    history.pushState({ cfTag: tag }, '');
  } catch (_) {}
};

window.syncTelegramBackButton = function () {
  const scannerOpen = Boolean(document.getElementById('camera-scanner-modal')?.classList.contains('show'));
  const sheetOpen = Boolean(document.querySelector('.modal-overlay.show'));
  const isAuthScreen = (_currentScreen === 'register' || _currentScreen === 'login' || _currentScreen === 'loading');
  const rootTab = isAdminRole() ? 'home' : 'verify';
  const canGoBackScreen = !isAuthScreen && (_navStack.length > 0 || _currentScreen !== rootTab);

  // Sync optional visible Back button on Verify top bar
  const vpBackBtn = document.getElementById('vp-back-btn');
  if (vpBackBtn) {
    vpBackBtn.style.display = (_currentScreen === 'verify' && canGoBackScreen) ? 'inline-flex' : 'none';
  }

  if (tg?.BackButton) {
    try {
      if (scannerOpen || sheetOpen || canGoBackScreen) {
        tg.BackButton.show();
      } else {
        tg.BackButton.hide();
      }
    } catch (_) {}
  }
};

window.handleAppBack = function (fromPopState = false) {
  const scannerModal = document.getElementById('camera-scanner-modal');
  if (scannerModal && scannerModal.classList.contains('show')) {
    const scStep = typeof window.getScannerStep === 'function' ? window.getScannerStep() : 'camera';
    if (scStep === 'preview' && typeof window.retakeScannerPhoto === 'function') {
      window.retakeScannerPhoto();
      if (fromPopState) window.pushBackHistoryState('scanner');
    } else if (typeof window.closeCameraScanner === 'function') {
      window.closeCameraScanner();
    }
    return;
  }

  const openSheets = document.querySelectorAll('.modal-overlay.show');
  if (openSheets.length > 0) {
    openSheets.forEach((m) => m.classList.remove('show'));
    window.syncTelegramBackButton();
    return;
  }

  const isAuthScreen = (_currentScreen === 'register' || _currentScreen === 'login' || _currentScreen === 'loading');
  if (isAuthScreen) return;

  const rootTab = isAdminRole() ? 'home' : 'verify';
  const prevTab = _navStack.length > 0 ? _navStack.pop() : (_currentScreen !== rootTab ? rootTab : null);
  if (prevTab) {
    _handlingPop = fromPopState;
    navTo(prevTab, { isBack: true }).finally(() => {
      _handlingPop = false;
    });
  } else {
    window.syncTelegramBackButton();
  }
};

function showScreen(name) {
  _currentScreen = name;
  if (name !== 'verify' && document.getElementById('camera-scanner-modal')?.classList.contains('show')) {
    if (typeof window.closeCameraScanner === 'function') window.closeCameraScanner();
  }
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const target = document.getElementById(`screen-${name}`);
  if (target) target.classList.add('active');

  const isAuthScreen = (name === 'register' || name === 'login' || name === 'loading');
  const nav = document.getElementById('bottom-nav');
  if (nav) nav.classList.toggle('visible', !isAuthScreen);

  if (!isAuthScreen) {
    updateBottomNavVisibility();
  }

  window.syncTelegramBackButton();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function updateBottomNavVisibility() {
  const isAdmin = isAdminRole();
  const homeTab = document.getElementById('nav-home');
  const accountsTab = document.getElementById('nav-accounts');
  const cashiersTab = document.getElementById('nav-cashiers');

  if (homeTab) homeTab.style.display = isAdmin ? 'flex' : 'none';
  if (accountsTab) accountsTab.style.display = isAdmin ? 'flex' : 'none';
  if (cashiersTab) cashiersTab.style.display = isAdmin ? 'flex' : 'none';
}

// ── Nav tabs ─────────────────────────────────────────────────────────────────
async function navTo(tab, opts = {}) {
  const isAdmin = isAdminRole();

  // If cashier tries to open admin tabs, guard it
  if (!isAdmin && (tab === 'home' || tab === 'accounts' || tab === 'cashiers' || tab === 'reports')) {
    haptic('warning');
    showScreen('forbidden');
    return;
  }

  // Always make verify screen the root / first open page for fast verification
  const rootTab = 'verify';
  if (!opts.isBack) {
    if (tab === rootTab) {
      _navStack = [];
    } else if (_currentNav && _currentNav !== tab && _currentScreen !== 'loading' && _currentScreen !== 'login' && _currentScreen !== 'register') {
      if (_navStack[_navStack.length - 1] !== _currentNav) {
        _navStack.push(_currentNav);
      }
      window.pushBackHistoryState(tab);
    } else if (tab !== rootTab) {
      window.pushBackHistoryState(tab);
    }
  }

  _currentNav = tab;
  haptic('selection');
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  const navBtn = document.getElementById(`nav-${tab}`);
  if (navBtn) navBtn.classList.add('active');

  showScreen(tab);

  if (tab === 'home')     loadHomeScreen();
  if (tab === 'verify')   initVerifyScreen();
  if (tab === 'accounts') loadAccounts();
  if (tab === 'cashiers') loadCashiers();
  if (tab === 'reports')  initReportsScreen();
  if (tab === 'profile')  loadProfile();
}

// ── PIN widget ───────────────────────────────────────────────────────────────
function initPin(areaId, dotsId, inputId) {
  const area  = document.getElementById(areaId);
  const input = document.getElementById(inputId);
  if (!area || !input) return;

  function render() {
    const val = input.value.slice(0, 4);
    const dots = document.getElementById(dotsId);
    if (dots) {
      dots.innerHTML = [0,1,2,3].map(i =>
        `<div class="pin-dot ${i < val.length ? 'filled' : ''}"></div>`
      ).join('');
    }
  }

  area.addEventListener('click', () => { input.focus(); area.classList.add('focused'); });
  input.addEventListener('focus', () => area.classList.add('focused'));
  input.addEventListener('blur',  () => area.classList.remove('focused'));
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 4);
    render();
  });

  render();
}

// ── Init ─────────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', async () => {
  if (document.getElementById('reg-pin-area')) initPin('reg-pin-area', 'reg-pin-dots', 'reg-pin-input');
  if (document.getElementById('reg-pin2-area')) initPin('reg-pin2-area', 'reg-pin2-dots', 'reg-pin2-input');
  if (document.getElementById('login-pin-area')) initPin('login-pin-area', 'login-pin-dots', 'login-pin-input');

  // Pre-fill name from Telegram user if available
  if (_tgUser?.first_name) {
    const fullName = [_tgUser.first_name, _tgUser.last_name].filter(Boolean).join(' ');
    const regNameEl = document.getElementById('reg-name');
    if (regNameEl) regNameEl.value = fullName;
  }

  // Pre-fill verified phone from sessionStorage if available
  const prefill = sessionStorage.getItem('prefill_phone');
  if (prefill) {
    const regPhoneEl = document.getElementById('reg-phone');
    if (regPhoneEl) regPhoneEl.value = prefill;
  }

  validateRegForm();

  await bootApp();
});

// ── Boot: validate existing JWT or initData ──────────────────────────────────
async function bootApp() {
  showScreen('loading');

  // Check if the user manually signed out
  const isManualLogout =
    localStorage.getItem('manual_logout') === 'true' ||
    localStorage.getItem('cf_logged_out') === 'true';

  if (isManualLogout) {
    _token = null;
    _profile = null;
    localStorage.removeItem('cf_token');
    showScreen('login');
    return;
  }

  if (_token) {
    const { ok, data } = await api('GET', '/auth/me');
    if (ok && data.user) {
      _profile = data.user;
      await navTo('verify');
      return;
    }
    // Token invalid or expired
    _token = null;
    localStorage.removeItem('cf_token');
  }

  // Telegram initData auto-login check (only if not explicitly logged out)
  if (_tgInitData) {
    const { ok, data } = await api('POST', '/miniapp/auth', { initData: _tgInitData });
    if (ok && data.token && data.user) {
      _token = data.token;
      _profile = data.user;
      localStorage.removeItem('manual_logout');
      localStorage.removeItem('cf_logged_out');
      localStorage.setItem('cf_token', _token);
      await navTo('verify');
      return;
    }
    if (ok && data.needsRegistration) {
      showScreen('register');
      return;
    }
  }

  showScreen('login');
}

// ── REGISTRATION STATE & HELPERS ─────────────────────────────────────────────
function setRegAccountType(type) {
  haptic('selection');
  const btnBiz = document.getElementById('reg-type-business');
  const btnPer = document.getElementById('reg-type-personal');
  const hiddenType = document.getElementById('reg-type');
  const bizFields = document.getElementById('reg-business-fields');

  if (type === 'business') {
    if (btnBiz) btnBiz.classList.add('active');
    if (btnPer) btnPer.classList.remove('active');
    if (hiddenType) hiddenType.value = 'business';
    if (bizFields) bizFields.style.display = 'block';
  } else {
    if (btnBiz) btnBiz.classList.remove('active');
    if (btnPer) btnPer.classList.add('active');
    if (hiddenType) hiddenType.value = 'personal';
    if (bizFields) {
      bizFields.style.display = 'none';
      const bizNameEl = document.getElementById('reg-biz-name');
      if (bizNameEl) bizNameEl.value = '';
      const branchCountEl = document.getElementById('reg-branch-count');
      if (branchCountEl) branchCountEl.value = '1';
      clearErrors(['reg-biz-name-err', 'reg-branch-count-err']);
    }
  }
  validateRegForm();
}

function validateRegForm() {
  const nameEl = document.getElementById('reg-name');
  const phoneEl = document.getElementById('reg-phone');
  const typeEl = document.getElementById('reg-type');
  const bizNameEl = document.getElementById('reg-biz-name');
  const branchCountEl = document.getElementById('reg-branch-count');
  const submitBtn = document.getElementById('reg-btn') || document.getElementById('reg-submit-btn');

  const fullName = nameEl ? nameEl.value.trim() : '';
  const phone = phoneEl ? phoneEl.value.trim().replace(/[\s\-()]/g, '') : '';
  const accountType = typeEl ? typeEl.value : 'business';
  const bizName = bizNameEl ? bizNameEl.value.trim() : '';
  const branches = branchCountEl ? parseInt(branchCountEl.value, 10) : 1;

  let valid = true;

  if (!fullName || fullName.length < 2 || fullName.length > 60) {
    valid = false;
  }
  if (!phone || !/^(?:\+251|0)?[97]\d{8}$/.test(phone)) {
    valid = false;
  }
  if (accountType === 'business') {
    if (!bizName || bizName.length < 2 || bizName.length > 80) {
      valid = false;
    }
    if (isNaN(branches) || branches < 1 || branches > 500) {
      valid = false;
    }
  }

  if (submitBtn) {
    submitBtn.disabled = !valid;
  }
  return valid;
}

// ── REGISTER (PASSWORDLESS) ──────────────────────────────────────────────────
async function submitRegister() {
  clearErrors(['reg-name-err', 'reg-phone-err', 'reg-biz-name-err', 'reg-branch-count-err']);

  const nameEl = document.getElementById('reg-name');
  const phoneEl = document.getElementById('reg-phone');
  const typeEl = document.getElementById('reg-type');
  const bizNameEl = document.getElementById('reg-biz-name');
  const branchCountEl = document.getElementById('reg-branch-count');

  const fullName = nameEl ? nameEl.value.trim() : '';
  const phone = phoneEl ? phoneEl.value.trim().replace(/[\s\-()]/g, '') : '';
  const accountType = typeEl ? typeEl.value : 'business';
  const bizName = bizNameEl ? bizNameEl.value.trim() : '';
  const branches = branchCountEl ? parseInt(branchCountEl.value, 10) : 1;

  let hasErr = false;
  if (!fullName || fullName.length < 2 || fullName.length > 60) {
    showErr('reg-name-err', 'Full name must be between 2 and 60 characters');
    hasErr = true;
  }
  if (!phone || !/^(?:\+251|0)?[97]\d{8}$/.test(phone)) {
    showErr('reg-phone-err', 'Please enter a valid Ethiopian phone number (e.g. 0912345678)');
    hasErr = true;
  }
  if (accountType === 'business') {
    if (!bizName || bizName.length < 2 || bizName.length > 80) {
      showErr('reg-biz-name-err', 'Business name must be between 2 and 80 characters');
      hasErr = true;
    }
    if (isNaN(branches) || branches < 1 || branches > 500) {
      showErr('reg-branch-count-err', 'Number of branches must be an integer between 1 and 500');
      hasErr = true;
    }
  }

  if (hasErr) {
    haptic('error');
    return;
  }

  const btn = document.getElementById('reg-btn') || document.getElementById('reg-submit-btn');
  if (btn) btn.disabled = true;

  const payload = {
    initData: _tgInitData || 'dev_bypass',
    fullName,
    phone,
    accountType,
  };

  if (accountType === 'business') {
    payload.businessName = bizName;
    payload.branchCount = branches;
  }

  const { ok, data } = await api('POST', '/auth/register', payload);
  if (btn) btn.disabled = false;

  if (!ok) {
    haptic('error');
    const msg = data?.error || 'Registration failed';
    if (msg.includes('already exists') || msg.includes('sign in')) {
      showErr('reg-phone-err', 'Account already exists. Please sign in.');
      toast('Account already exists. Please sign in.');
    } else if (msg.toLowerCase().includes('business name')) {
      showErr('reg-biz-name-err', msg);
    } else if (msg.toLowerCase().includes('branch')) {
      showErr('reg-branch-count-err', msg);
    } else if (msg.toLowerCase().includes('phone')) {
      showErr('reg-phone-err', msg);
    } else {
      toast('❌ ' + msg);
    }
    return;
  }

  // Success: clear manual_logout, store token & profile
  localStorage.removeItem('manual_logout');
  localStorage.removeItem('cf_logged_out');
  sessionStorage.removeItem('prefill_phone');

  _token = data.token;
  _profile = data.user;
  localStorage.setItem('cf_token', _token);

  if (_tgInitData && _token) {
    await api('POST', '/miniapp/link', { initData: _tgInitData });
  }

  haptic('success');
  toast('✅ Account created successfully!');

  // Route by role: business -> admin dashboard, personal -> user dashboard
  if (_profile.role === 'OWNER' || _profile.isAdmin) {
    await navTo('home');
    if (_profile.needsBranchSetup) {
      const decl = _profile.declaredBranchCount || _profile.branchCount || 1;
      const descEl = document.getElementById('modal-branch-setup-desc');
      if (descEl) {
        descEl.textContent = `You stated your business has ${decl} ${decl === 1 ? 'branch' : 'branches'}. Add them now or skip and set them up anytime in Profile → Branches.`;
      }
      openModal('modal-branch-setup');
    }
  } else {
    await navTo('verify');
  }
}

// ── LOGIN SWITCH & SUBMISSIONS ───────────────────────────────────────────────
function switchLoginMode(mode) {
  haptic('selection');
  const adminTab = document.getElementById('login-tab-admin');
  const cashierTab = document.getElementById('login-tab-cashier');
  const adminForm = document.getElementById('login-form-admin');
  const cashierForm = document.getElementById('login-form-cashier');

  if (mode === 'admin') {
    adminTab.classList.add('active');
    cashierTab.classList.remove('active');
    adminForm.style.display = 'block';
    cashierForm.style.display = 'none';
  } else {
    adminTab.classList.remove('active');
    cashierTab.classList.add('active');
    adminForm.style.display = 'none';
    cashierForm.style.display = 'block';
  }
}

async function submitAdminLogin() {
  clearErrors(['login-phone-err', 'login-pin-err']);

  const phone = document.getElementById('login-phone').value.trim();
  const pin   = document.getElementById('login-pin-input').value;

  let valid = true;
  if (!phone) { showErr('login-phone-err', 'Phone number is required'); valid = false; }
  if (pin.length !== 4) { showErr('login-pin-err', 'PIN must be exactly 4 digits'); valid = false; }
  if (!valid) {
    haptic('error');
    return;
  }

  setLoading('login-admin-btn', true);

  const { ok, data } = await api('POST', '/auth/login', {
    phone,
    pinCode: pin,
    initData: _tgInitData || undefined,
  });

  setLoading('login-admin-btn', false);

  if (!ok) {
    haptic('error');
    const msg = data.error || 'Invalid phone or PIN';
    showErr('login-pin-err', msg);
    toast('❌ ' + msg);
    return;
  }

  _token = data.token;
  _profile = data.user;
  localStorage.removeItem('manual_logout');
  localStorage.removeItem('cf_logged_out');
  localStorage.setItem('cf_token', _token);

  if (_tgInitData && _token) {
    await api('POST', '/miniapp/link', { initData: _tgInitData });
  }

  haptic('success');
  toast(`Welcome back, ${_profile.fullName.split(' ')[0]}!`);
  await navTo('verify');
}

async function submitCashierLogin() {
  clearErrors(['login-cashier-pwd-err']);

  const password = document.getElementById('login-cashier-pwd').value;
  if (!password.trim()) {
    showErr('login-cashier-pwd-err', 'Password is required');
    haptic('error');
    return;
  }

  setLoading('login-cashier-btn', true);

  const { ok, data } = await api('POST', '/auth/cashier-login', {
    password,
    initData: _tgInitData || undefined,
  });

  setLoading('login-cashier-btn', false);

  if (!ok) {
    haptic('error');
    const msg = data.error || 'Wrong password, try again.';
    showErr('login-cashier-pwd-err', msg);
    toast('❌ ' + msg);
    return;
  }

  _token = data.token;
  _profile = data.cashier || data.user;
  localStorage.removeItem('manual_logout');
  localStorage.removeItem('cf_logged_out');
  localStorage.setItem('cf_token', _token);

  haptic('success');
  toast(`Welcome, ${_profile.fullName}!`);
  await navTo('verify');
}

// ── HOME SCREEN ──────────────────────────────────────────────────────────────
async function loadHomeScreen() {
  if (!_profile) return;
  const firstName = _profile.fullName ? _profile.fullName.split(' ')[0] : 'Bereket';
  const hour = new Date().getHours();
  let greetingTime = 'GOOD EVENING,';
  if (hour >= 5 && hour < 12) greetingTime = 'GOOD MORNING,';
  else if (hour >= 12 && hour < 17) greetingTime = 'GOOD AFTERNOON,';

  const timeEl = document.getElementById('home-greeting-time');
  if (timeEl) timeEl.textContent = greetingTime;

  const nameEl = document.getElementById('home-greeting-name');
  if (nameEl) nameEl.innerHTML = `${firstName} <span style="font-size: 24px;">👋</span>`;

  const orgEl = document.getElementById('home-org-name');
  if (orgEl) orgEl.textContent = _profile.organizationName || "Business Dashboard";

  const roleEl = document.getElementById('home-role-badge');
  if (roleEl) roleEl.textContent = _profile.role;

  // Refresh counts from profile
  const { ok, data } = await api('GET', '/auth/me');
  if (ok && data.user) {
    _profile = data.user;
    const accEl = document.getElementById('home-stat-accounts');
    if (accEl) accEl.textContent = _profile.accountsCount ?? '2';
    const cashEl = document.getElementById('home-stat-cashiers');
    if (cashEl) cashEl.textContent = _profile.cashiersCount ?? '1';
  }
}

// ── VERIFY PAYMENT SCREEN ────────────────────────────────────────────────────
let _activeVerifyTab = 'photo';
let _refSubMode = 'manual';
let _manualProvider = '';
let _verifyRange = 'today';

const VERIFY_RANGE_LABELS = {
  today: { btn: 'Today', caption: 'Verified today' },
  week: { btn: 'Last 7 days', caption: 'Verified (7d)' },
  month: { btn: 'Last 30 days', caption: 'Verified (30d)' },
  all: { btn: 'All time', caption: 'Verified total' },
};

document.addEventListener('click', (e) => {
  const menu = document.getElementById('vp-date-menu');
  const wrap = document.querySelector('.vp-date-wrap');
  if (menu && menu.classList.contains('open') && wrap && !wrap.contains(e.target)) {
    menu.classList.remove('open');
  }
});

function toggleVerifyRangeMenu(e) {
  if (e) e.stopPropagation();
  const menu = document.getElementById('vp-date-menu');
  if (menu) menu.classList.toggle('open');
}

function selectVerifyRange(range) {
  _verifyRange = VERIFY_RANGE_LABELS[range] ? range : 'today';
  haptic('selection');

  const menu = document.getElementById('vp-date-menu');
  if (menu) menu.classList.remove('open');

  const meta = VERIFY_RANGE_LABELS[_verifyRange];
  const lbl = document.getElementById('vp-date-label');
  const cap = document.getElementById('vp-ring-caption');
  if (lbl) lbl.textContent = meta.btn;
  if (cap) cap.textContent = meta.caption;

  document.querySelectorAll('.vp-date-opt').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.range === _verifyRange);
  });

  loadVerifyHistory();
}

function initVerifyScreen() {
  const lbl = document.getElementById('verify-cashier-label');
  if (lbl && _profile) {
    lbl.textContent = _profile.fullName ? _profile.fullName.split(' ')[0] : 'Verify';
  }
  switchVerifyTab(_activeVerifyTab || 'photo');
  switchRefSubMode(_refSubMode || 'manual');
  loadVerifyHistory();
}

function switchVerifyTab(tab) {
  _activeVerifyTab = tab === 'ref' ? 'ref' : 'photo';
  haptic('selection');
  const btnPhoto = document.getElementById('vtab-photo');
  const btnRef = document.getElementById('vtab-ref');
  const formPhoto = document.getElementById('vform-photo');
  const formRef = document.getElementById('vform-ref');

  if (btnPhoto) btnPhoto.classList.toggle('active', _activeVerifyTab === 'photo');
  if (btnRef) btnRef.classList.toggle('active', _activeVerifyTab === 'ref');
  if (formPhoto) formPhoto.style.display = _activeVerifyTab === 'photo' ? 'block' : 'none';
  if (formRef) formRef.style.display = _activeVerifyTab === 'ref' ? 'block' : 'none';
}

function switchRefSubMode(mode) {
  _refSubMode = mode === 'sms' ? 'sms' : 'manual';
  haptic('selection');
  const btnManual = document.getElementById('vref-sub-manual');
  const btnSms = document.getElementById('vref-sub-sms');
  const panManual = document.getElementById('vref-panel-manual');
  const panSms = document.getElementById('vref-panel-sms');

  if (btnManual) btnManual.classList.toggle('active', _refSubMode === 'manual');
  if (btnSms) btnSms.classList.toggle('active', _refSubMode === 'sms');
  if (panManual) panManual.style.display = _refSubMode === 'manual' ? 'block' : 'none';
  if (panSms) panSms.style.display = _refSubMode === 'sms' ? 'block' : 'none';
}

function selectManualProvider(p) {
  const upper = String(p || '').toUpperCase();
  _manualProvider = ['CBE', 'CBE_BIRR', 'TELEBIRR', 'AWASH', 'DASHEN', 'BOA'].includes(upper) ? upper : '';
  haptic('selection');
  clearErrors(['vmanual-provider-err']);
  const sel = document.getElementById('vmanual-provider');
  if (sel && sel.value !== _manualProvider) sel.value = _manualProvider;

  const refLabel = document.getElementById('vmanual-ref-label');
  const refInput = document.getElementById('vmanual-ref');
  const boaWrap = document.getElementById('vmanual-boa-suffix-wrap');
  const amtLabel = document.getElementById('vmanual-amount-label');
  if (boaWrap) boaWrap.style.display = _manualProvider === 'BOA' ? 'block' : 'none';
  if (refLabel) {
    refLabel.innerHTML =
      _manualProvider === 'AWASH'
        ? 'Awash Receipt Link (HTTPS) <span class="req">*</span>'
        : _manualProvider === 'BOA'
        ? 'BOA Reference or Slip Link <span class="req">*</span>'
        : 'Transaction Reference <span class="req">*</span>';
  }
  if (refInput) {
    refInput.placeholder =
      _manualProvider === 'AWASH'
        ? 'https://awashpay.awashbank.com:8225/-2KG6Z...'
        : _manualProvider === 'BOA'
        ? 'e.g. FT262597FRJ6 or https://cs.bankofabyssinia.com/...'
        : _manualProvider === 'TELEBIRR'
        ? 'e.g. DA83...'
        : 'e.g. FT26286ZF0XC or DA83...';
  }
  if (amtLabel) {
    amtLabel.innerHTML =
      _manualProvider === 'AWASH' || _manualProvider === 'BOA'
        ? 'Expected Amount (ETB) <span style="font-weight:400;text-transform:none;">(optional)</span>'
        : 'Amount (ETB) <span class="req">*</span>';
  }
}

function formatEtbAmount(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0.00';
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatRecentDate(isoStr) {
  if (!isoStr) return { dateText: '—', agoText: '' };
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return { dateText: '—', agoText: '' };
  const dateText = d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const diffMin = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
  let agoText = 'Just now';
  if (diffMin >= 1440) {
    const days = Math.floor(diffMin / 1440);
    const hrs = Math.floor((diffMin % 1440) / 60);
    agoText = `${days}d ${hrs}h ago`;
  } else if (diffMin >= 60) {
    const hrs = Math.floor(diffMin / 60);
    const mins = diffMin % 60;
    agoText = `${hrs}h ${mins}m ago`;
  } else if (diffMin >= 1) {
    agoText = `${diffMin}m ago`;
  }
  return { dateText, agoText };
}

function renderVerifyRing(summary) {
  const totalAmount = Number(summary?.totalAmount || 0);
  const totalCount = Number(summary?.totalCount || 0);
  const byProvider = summary?.byProvider || {};

  const amtEl = document.getElementById('vp-ring-amount');
  const cntEl = document.getElementById('vp-ring-count');
  const svg = document.getElementById('vp-ring-svg');

  if (amtEl) amtEl.textContent = `ETB ${formatEtbAmount(totalAmount)}`;
  if (cntEl) cntEl.textContent = `${totalCount} ${totalCount === 1 ? 'payment' : 'payments'}`;
  if (!svg) return;

  const r = 88;
  const C = 2 * Math.PI * r;
  const arcSpan = C * (344 / 360);

  if (totalAmount <= 0 || totalCount <= 0) {
    svg.innerHTML = `<circle cx="110" cy="110" r="${r}" fill="none" stroke="#6c7179" stroke-width="17" stroke-linecap="round" stroke-dasharray="${arcSpan.toFixed(2)} ${C.toFixed(2)}" transform="rotate(-82 110 110)"></circle>`;
    return;
  }

  const colors = { TELEBIRR: '#00a6fb', CBE: '#f59e0b', CBE_BIRR: '#10b981', DASHEN: '#3b82f6', BOA: '#a855f7' };
  const entries = Object.entries(byProvider).filter(([, v]) => Number(v?.amount || 0) > 0);

  let html = `<circle cx="110" cy="110" r="${r}" fill="none" stroke="rgba(255,255,255,0.09)" stroke-width="17" stroke-linecap="round" stroke-dasharray="${arcSpan.toFixed(2)} ${C.toFixed(2)}" transform="rotate(-82 110 110)"></circle>`;
  let offset = 0;

  for (const [prov, info] of entries) {
    const share = Number(info.amount) / totalAmount;
    const segLen = Math.max(8, arcSpan * share);
    const col = colors[prov] || '#30d158';
    html += `<circle cx="110" cy="110" r="${r}" fill="none" stroke="${col}" stroke-width="17" stroke-linecap="round" stroke-dasharray="${segLen.toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-82 110 110)"></circle>`;
    offset += segLen;
  }
  svg.innerHTML = html;
}

function getProviderSvg(provider) {
  if (provider === 'TELEBIRR') {
    return `<img src="images/telebirr-logo.png" alt="Telebirr" style="width:24px;height:24px;object-fit:contain;" />`;
  }
  if (provider === 'CBE') {
    return `<img src="images/cbe-logo.png" alt="CBE" style="width:24px;height:24px;object-fit:contain;" />`;
  }
  if (provider === 'CBE_BIRR') {
    return `<img src="images/cbe-birr-logo.png" alt="CBE Birr" style="width:24px;height:24px;object-fit:contain;border-radius:5px;" />`;
  }
  if (provider === 'AWASH') {
    return `<img src="images/awash-logo.png" alt="Awash Bank" style="width:24px;height:24px;object-fit:contain;border-radius:50%;" />`;
  }
  if (provider === 'DASHEN') {
    return `<img src="images/dashen-logo.png" alt="Dashen Bank" style="width:24px;height:24px;object-fit:contain;border-radius:5px;" />`;
  }
  if (provider === 'BOA') {
    return `<img src="images/boa-logo.png" alt="BOA" style="width:24px;height:24px;object-fit:contain;" />`;
  }
  return `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2.2">
    <path d="M3 10h18M5 10v8M10 10v8M14 10v8M19 10v8M2 20h20M12 3l10 5H2l10-5z"/>
  </svg>`;
}

function renderRecentTransactions(items) {
  const list = document.getElementById('vp-recent-list');
  if (!list) return;

  if (!Array.isArray(items) || items.length === 0) {
    list.innerHTML = `<div class="vp-tx-card" style="justify-content:center;color:#8c96a6;font-size:13px;">No recent verifications yet. Scan or upload a receipt above.</div>`;
    return;
  }

  list.innerHTML = items.map((tx) => {
    const prov = String(tx.provider || 'CBE').toUpperCase();
    const status = String(tx.status || 'VERIFIED');
    let badgeClass = 'verified';
    let badgeText = 'Verified';
    let dotColor = '#22c55e';

    if (status === 'FLAGGED_DUPLICATE') {
      badgeClass = 'duplicate';
      badgeText = 'Duplicate';
      dotColor = '#ef4444';
    } else if (status === 'AMOUNT_MISMATCH') {
      badgeClass = 'mismatch';
      badgeText = 'Mismatch';
      dotColor = '#f59e0b';
    } else if (status !== 'VERIFIED') {
      badgeClass = 'failed';
      badgeText = 'Failed';
      dotColor = '#ef4444';
    }

    const sub = tx.payerName || (tx.receivingAccount ? `To ${tx.receivingAccount}` : 'Receipt check');
    const { dateText, agoText } = formatRecentDate(tx.verifiedAt || tx.createdAt);

    return `<div class="vp-tx-card">
      <div class="vp-tx-icon">
        ${getProviderSvg(prov)}
        <span class="vp-tx-dot" style="background:${dotColor};"></span>
      </div>
      <div class="vp-tx-main">
        <div class="vp-tx-prov">${escHtml(prov)}</div>
        <div class="vp-tx-sub">${escHtml(sub)}</div>
        <span class="vp-tx-badge ${badgeClass}">${badgeText}</span>
      </div>
      <div class="vp-tx-right">
        <div class="vp-tx-amt">ETB ${formatEtbAmount(tx.amount)}</div>
        <div class="vp-tx-ref">${escHtml(tx.txnReference || tx.reference || '—')}</div>
        <div class="vp-tx-date">${escHtml(dateText)}</div>
        ${agoText ? `<div class="vp-tx-ago">${escHtml(agoText)}</div>` : ''}
      </div>
    </div>`;
  }).join('');
}

let _verifySummary = { totalAmount: 0, totalCount: 0, byProvider: {} };
let _recentHistoryItems = [];
let _hasLoadedHistory = false;

function upsertRecentVerificationInstant(result) {
  if (!result || !result.status) return;
  const prov = String(result.provider || '').toUpperCase();
  const ref = (result.txnReference || result.reference) ? String(result.txnReference || result.reference) : '';
  // Skip purely unreadable failed OCR without reference/provider, OR record valid/duplicate/mismatch/failed checks with ref
  if (!ref && result.status !== 'VERIFIED') return;

  const existingIdx = _recentHistoryItems.findIndex(
    (item) =>
      (result.id && item.id === result.id) ||
      (ref && item.txnReference === ref && String(item.provider).toUpperCase() === (prov || 'CBE'))
  );
  const existingItem = existingIdx >= 0 ? _recentHistoryItems[existingIdx] : null;
  const wasAlreadyVerified = Boolean(existingItem && existingItem.status === 'VERIFIED');

  const nowIso = new Date().toISOString();
  const amountNum = Number(result.amount || 0);
  const nextItem = {
    id: result.id || existingItem?.id || `local-${Date.now()}`,
    provider: prov && prov !== 'UNKNOWN' ? prov : (existingItem?.provider || 'CBE'),
    txnReference: ref || existingItem?.txnReference || '—',
    amount: Number.isFinite(amountNum) ? amountNum : 0,
    expectedAmount: result.expectedAmount !== undefined && result.expectedAmount !== null ? Number(result.expectedAmount) : null,
    payerName: result.payerName || existingItem?.payerName || null,
    payerPhone: result.payerPhone || existingItem?.payerPhone || null,
    receivingAccount: result.receivingAccount || existingItem?.receivingAccount || null,
    status: result.status,
    verifiedAt: result.verifiedAt || (result.status === 'VERIFIED' ? nowIso : existingItem?.verifiedAt || null),
    createdAt: existingItem?.createdAt || nowIso,
  };

  const nextList = _recentHistoryItems.filter((_, idx) => idx !== existingIdx);
  nextList.unshift(nextItem);
  _recentHistoryItems = nextList.slice(0, 15);
  _hasLoadedHistory = true;

  if (result.status === 'VERIFIED' && !wasAlreadyVerified && nextItem.amount > 0) {
    const pKey = nextItem.provider;
    const prevProv = _verifySummary.byProvider?.[pKey] || { amount: 0, count: 0 };
    _verifySummary = {
      totalAmount: Number(_verifySummary.totalAmount || 0) + nextItem.amount,
      totalCount: Number(_verifySummary.totalCount || 0) + 1,
      byProvider: {
        ...(_verifySummary.byProvider || {}),
        [pKey]: {
          amount: Number(prevProv.amount || 0) + nextItem.amount,
          count: Number(prevProv.count || 0) + 1,
        },
      },
    };
  }

  renderVerifyRing(_verifySummary);
  renderRecentTransactions(_recentHistoryItems);
}

async function loadVerifyHistory() {
  const { ok, data } = await api(
    'GET',
    `/verify/history?range=${encodeURIComponent(_verifyRange)}&limit=15&_t=${Date.now()}`
  );
  if (!ok || !data) {
    if (!_hasLoadedHistory) renderRecentTransactions([]);
    return;
  }

  const serverRecent = Array.isArray(data.recent) ? data.recent : [];
  _hasLoadedHistory = true;

  // Reconcile server data while never dropping an optimistic verification just recorded seconds ago
  const serverKeys = new Set(
    serverRecent.map((item) => `${String(item.provider).toUpperCase()}:${item.txnReference}`)
  );
  const pendingLocal = _recentHistoryItems.filter(
    (item) =>
      String(item.id).startsWith('local-') &&
      Date.now() - new Date(item.createdAt).getTime() < 60000 &&
      !serverKeys.has(`${String(item.provider).toUpperCase()}:${item.txnReference}`)
  );

  _recentHistoryItems = [...pendingLocal, ...serverRecent].slice(0, 15);
  _verifySummary = data.summary || { totalAmount: 0, totalCount: 0, byProvider: {} };

  if (pendingLocal.length > 0) {
    for (const p of pendingLocal) {
      if (p.status === 'VERIFIED' && p.amount > 0) {
        _verifySummary.totalAmount = Number(_verifySummary.totalAmount || 0) + p.amount;
        _verifySummary.totalCount = Number(_verifySummary.totalCount || 0) + 1;
      }
    }
  }

  renderVerifyRing(_verifySummary);
  renderRecentTransactions(_recentHistoryItems);
}

function dismissVerifyResult() {
  const card = document.getElementById('vresult-card');
  if (card) card.style.display = 'none';
}

// Live camera scanner implementation lives in scanner.js (window.openCameraScanner, etc.)

function renderVerifyResult(result) {
  const card = document.getElementById('vresult-card');
  const icon = document.getElementById('vresult-icon');
  const title = document.getElementById('vresult-title');
  const desc = document.getElementById('vresult-desc');
  const details = document.getElementById('vresult-details');
  const hint = document.getElementById('vresult-hint');
  if (!card) return;

  card.style.display = 'block';

  let borderCol = '#30d158';
  let bgCol = 'rgba(48, 209, 88, 0.1)';
  let iconText = '✅';
  let titleText = 'Payment Verified!';
  let descText = 'Legitimate payment received in your designated account.';

  const isQuotaExceeded = Boolean(
    result.status === 'QUOTA_EXCEEDED' || result.code === 'QUOTA_EXCEEDED'
  );

  const isSubscriptionExpired = Boolean(
    !isQuotaExceeded &&
    (result.code === 'SUBSCRIPTION_EXPIRED' ||
    /subscription.*expired|credits?.*finished|renew.*subscription/i.test(result.message || ''))
  );

  const isReceiptTooOld = Boolean(
    result.code === 'RECEIPT_TOO_OLD' ||
    /older than \d+ hours|receipt.*expired|የደረሰኝ ጊዜ አልፏል/i.test(result.message || '')
  );

  const isWrongReceiver = Boolean(
    !isSubscriptionExpired &&
    !isReceiptTooOld &&
    /wrong receiver|receiver account mismatch|receiver mismatch|not to your registered/i.test(result.message || '')
  );

  const isNeedsInput = Boolean(
    result.status === 'NEEDS_INPUT' || result.code === 'NEEDS_SENDER_SUFFIX'
  );

  const isPendingUpstream = Boolean(
    !isSubscriptionExpired &&
    !isReceiptTooOld &&
    !isNeedsInput &&
    (result.status === 'FAILED_UPSTREAM' || result.status === 'PENDING')
  );

  const isUnreadable = Boolean(
    !isSubscriptionExpired &&
    !isReceiptTooOld &&
    !isWrongReceiver &&
    !isPendingUpstream &&
    !isNeedsInput &&
    (result.status === 'FAILED' || result.status === 'INVALID_RECEIPT' || result.status === 'UNKNOWN' ||
      /could not detect|unreadable|blurry|invalid format|cannot read|no text found/i.test(result.message || ''))
  );

  if (hint) {
    hint.style.display = isUnreadable ? 'block' : 'none';
  }
  const boaBox = document.getElementById('vresult-boa-suffix-box');
  const boaRefEl = document.getElementById('vresult-boa-ref');
  const boaInEl = document.getElementById('vresult-boa-suffix-input');
  if (boaBox) {
    const showBoaBox = isNeedsInput && Boolean(result.txnReference || result.reference);
    boaBox.style.display = showBoaBox ? 'block' : 'none';
    if (showBoaBox && boaRefEl) {
      boaRefEl.textContent = result.txnReference || result.reference || '';
    }
    if (showBoaBox && boaInEl) {
      boaInEl.value = '';
    }
  }

  if (result.status === 'VERIFIED') {
    borderCol = '#30d158';
    bgCol = 'rgba(48, 209, 88, 0.1)';
    iconText = '✅';
    titleText = 'Payment Verified!';
    descText = result.message || 'Legitimate payment received in your designated account.';
    haptic('success');
  } else if (result.status === 'FLAGGED_DUPLICATE') {
    borderCol = '#ff453a';
    bgCol = 'rgba(255, 69, 58, 0.15)';
    iconText = '🚨';
    titleText = 'Duplicate Receipt! / የተደገመ ደረሰኝ';
    descText = result.message || 'Warning: This receipt was already verified! Do NOT release goods.';
    if (desc) desc.style.whiteSpace = 'pre-line';
    haptic('error');
  } else if (isQuotaExceeded) {
    borderCol = '#ff453a';
    bgCol = 'rgba(255, 69, 58, 0.14)';
    iconText = '⛔';
    titleText = 'Limit Reached / ገደብ አልቋል';
    descText = result.message || 'Verification limit reached. Upgrade your plan or buy a top-up pack.';
    if (desc) desc.style.whiteSpace = 'pre-line';
    haptic('error');
  } else if (isSubscriptionExpired) {
    borderCol = '#ff9f0a';
    bgCol = 'rgba(255, 159, 10, 0.15)';
    iconText = '💳';
    titleText = 'Telebirr Service Paused';
    descText = result.message || 'Telebirr verification subscription/credits have finished. Please renew your Telebirr verification plan or contact support.';
    haptic('warning');
  } else if (isReceiptTooOld) {
    borderCol = '#ff9f0a';
    bgCol = 'rgba(255, 159, 10, 0.15)';
    iconText = '⏱️';
    titleText = 'Receipt Expired / ጊዜው አልፏል';
    descText = result.message || 'This receipt is older than allowed limit (72 hours). Please request a recent receipt.';
    haptic('warning');
  } else if (isNeedsInput) {
    borderCol = '#ff9f0a';
    bgCol = 'rgba(255, 159, 10, 0.15)';
    iconText = '✏️';
    titleText = 'Last 5 Sender Digits Required';
    descText = result.message || 'Enter the last 5 digits of the sender\'s BOA account to complete verification (no credit was deducted).';
    haptic('warning');
  } else if (isPendingUpstream) {
    borderCol = '#ff9f0a';
    bgCol = 'rgba(255, 159, 10, 0.15)';
    iconText = '⏳';
    titleText = 'Pending Verification — Retry';
    descText = result.message || 'Could not reach Ethio Telecom right now. Saved as pending — please retry shortly.';
    haptic('warning');
  } else if (result.status === 'AMOUNT_MISMATCH') {
    borderCol = '#ff9f0a';
    bgCol = 'rgba(255, 159, 10, 0.15)';
    iconText = '⚠️';
    titleText = 'Amount Mismatch';
    descText = result.message || 'Amount differs from bank confirmation.';
    haptic('warning');
  } else if (isWrongReceiver) {
    borderCol = '#ff9f0a';
    bgCol = 'rgba(255, 159, 10, 0.15)';
    iconText = '⚠️';
    titleText = 'Wrong Receiver — Not Accepted';
    descText = result.message || 'Payment was sent to another person\'s account, not to your business. Do NOT release goods.';
    haptic('warning');
  } else if (isUnreadable && result.code !== 'UNSUPPORTED_BANK') {
    borderCol = '#ff453a';
    bgCol = 'rgba(255, 69, 58, 0.1)';
    iconText = '❌';
    titleText = "Couldn't read the receipt — ደረሰኙን ማንበብ አልቻልንም";
    descText =
      "We couldn't read the payment details from this receipt. Upload a clearer photo showing the amount, date, and transaction ID — or forward the SMS text.\n\n" +
      "የክፍያ ዝርዝሩን ከዚህ ደረሰኝ ማንበብ አልቻልንም። መጠኑ፣ ቀኑ እና የግብይት ቁጥሩ የሚታዩበት ግልጽ ፎቶ ይላኩ — ወይም የSMS ጽሑፉን ያስተላልፉ።";
    if (desc) desc.style.whiteSpace = 'pre-line';
    haptic('error');
  } else {
    borderCol = '#ff453a';
    bgCol = 'rgba(255, 69, 58, 0.1)';
    iconText = '❌';
    titleText = 'Verification Failed';
    descText = result.message || 'Payment could not be verified.';
    haptic('error');
  }

  card.style.borderColor = borderCol;
  card.style.background = bgCol;
  icon.textContent = iconText;
  title.textContent = titleText;
  title.style.color = borderCol;
  desc.textContent = descText;

  let html = '';
  if (result.amount !== undefined && result.amount !== null) {
    const formattedAmount = !isNaN(Number(result.amount)) ? Number(result.amount).toFixed(2) : String(result.amount);
    html += `<div style="display:flex;justify-content:space-between">
      <span style="color:var(--hint)">Amount:</span>
      <strong style="color:${borderCol};font-size:16px">${formattedAmount} ETB</strong>
    </div>`;
  }
  const refVal = result.txnReference || result.reference;
  if (refVal) {
    html += `<div style="display:flex;justify-content:space-between">
      <span style="color:var(--hint)">Reference:</span>
      <code>${escHtml(refVal)}</code>
    </div>`;
  }
  if (result.payerName) {
    html += `<div style="display:flex;justify-content:space-between">
      <span style="color:var(--hint)">Payer:</span>
      <span>${escHtml(result.payerName)}</span>
    </div>`;
  }
  if (result.payerPhone) {
    html += `<div style="display:flex;justify-content:space-between">
      <span style="color:var(--hint)">Payer Phone:</span>
      <span>${escHtml(result.payerPhone)}</span>
    </div>`;
  }
  if (result.receivingAccount) {
    html += `<div style="display:flex;justify-content:space-between">
      <span style="color:var(--hint)">Paid To:</span>
      <span>${escHtml(result.receivingAccount)}</span>
    </div>`;
  }
  if (result.provider) {
    html += `<div style="display:flex;justify-content:space-between">
      <span style="color:var(--hint)">Provider:</span>
      <span>${escHtml(result.provider)}</span>
    </div>`;
  }
  const rawDate = result.transactionDate || result.verifiedAt;
  if (rawDate) {
    const d = new Date(rawDate);
    if (!isNaN(d.getTime())) {
      const dateStr = d.toLocaleString('en-GB', { timeZone: 'Africa/Addis_Ababa', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
      html += `<div style="display:flex;justify-content:space-between">
        <span style="color:var(--hint)">Date:</span>
        <span>${escHtml(dateStr)}</span>
      </div>`;
    }
  }

  details.innerHTML = html;
  upsertRecentVerificationInstant(result);
  loadVerifyHistory();
}

let _stagedGalleryFile = null;
let _stagedGalleryUrl = null;
let _stagedVerifying = false;
let _qrScanToken = 0;

function triggerQuickUpload() {
  const input = document.getElementById('vimage-file');
  if (input) input.click();
}

let _stagedClientProvider = null;
let _stagedClientQrPayload = null;

function classifyClientQrPayload(raw) {
  const trimmed = String(raw || '').trim();
  _stagedClientQrPayload = trimmed || null;
  if (/awashpay\.awashbank\.com|awashbank/i.test(trimmed)) {
    _stagedClientProvider = 'AWASH';
    return 'Awash Bank QR detected — link will be verified directly.';
  }
  if (/cs\.bankofabyssinia\.com|bankofabyssinia/i.test(trimmed)) {
    _stagedClientProvider = 'BOA';
    return 'Bank of Abyssinia QR detected — link will be verified directly.';
  }
  if (
    trimmed.length >= 64 &&
    trimmed.length <= 512 &&
    trimmed.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
  ) {
    _stagedClientProvider = 'BOA';
    return 'Bank of Abyssinia receipt QR detected — tap Verify to check payment.';
  }
  if (/cbepay1\.cbe\.com\.et\/aureceipt|cbe\s*birr|cbebirr/i.test(trimmed)) {
    _stagedClientProvider = 'CBE_BIRR';
    return 'CBE Birr QR detected — receipt will be verified via PayProof.';
  }
  if (/dashensuperapp\.com|dashenbank|dashen\s*bank/i.test(trimmed)) {
    _stagedClientProvider = 'DASHEN';
    return 'Dashen Bank QR detected — receipt will be verified via PayProof.';
  }
  if (/cbe\.com\.et|apps\.cbe|mbreceipt|\bFT[A-Z0-9]{8,16}\b/i.test(trimmed)) {
    _stagedClientProvider = 'CBE';
    return 'CBE QR detected — reference will be taken from QR.';
  }
  if (/ethiotelecom\.et|transactioninfo|telebirr/i.test(trimmed)) {
    _stagedClientProvider = 'TELEBIRR';
    return 'Telebirr QR detected — reference will be taken from QR.';
  }
  _stagedClientProvider = null;
  return 'QR code detected — reference will be taken from QR.';
}

function scanCanvasForQr(jsQR, img, sx, sy, sw, sh, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(sw, sh, 1));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  const imgData = ctx.getImageData(0, 0, dw, dh);
  const hit = jsQR(imgData.data, dw, dh, { inversionAttempts: 'attemptBoth' });
  return hit && hit.data ? String(hit.data).trim() : null;
}

async function detectClientQrCaption(file, objectUrl) {
  if (file.type === 'application/pdf') {
    return 'PDF receipt selected — tap Verify to check payment.';
  }
  const img = await new Promise((resolve) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = objectUrl;
  });
  if (!img || !img.naturalWidth || !img.naturalHeight) {
    return 'Receipt selected — tap Verify to scan and check payment.';
  }


  if (typeof window.BarcodeDetector === 'function') {
    try {
      const supported = typeof window.BarcodeDetector.getSupportedFormats === 'function'
        ? await window.BarcodeDetector.getSupportedFormats()
        : ['qr_code'];
      if (supported.includes('qr_code')) {
        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        const results = await detector.detect(img);
        const raw = results?.[0]?.rawValue?.trim();
        if (raw) return classifyClientQrPayload(raw);
      }
    } catch (_) {}
  }

  if (typeof window.jsQR === 'function') {
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    const fullHit = scanCanvasForQr(window.jsQR, img, 0, 0, natW, natH, 1000);
    if (fullHit) return classifyClientQrPayload(fullHit);
    if (natH > 700) {
      const cropY = Math.floor(natH * 0.25);
      const lowerHit = scanCanvasForQr(window.jsQR, img, 0, cropY, natW, Math.max(1, natH - cropY), 1000);
      if (lowerHit) return classifyClientQrPayload(lowerHit);
    }
  }

  return 'Receipt selected — tap Verify to scan and check payment.';
}

function clearStagedGalleryFile() {
  if (_stagedVerifying) return;
  _qrScanToken += 1;
  _stagedClientProvider = null;
  _stagedClientQrPayload = null;
  if (_stagedGalleryUrl) {
    URL.revokeObjectURL(_stagedGalleryUrl);
    _stagedGalleryUrl = null;
  }
  _stagedGalleryFile = null;

  const idleRow = document.getElementById('vform-photo-idle');
  const stagedWrap = document.getElementById('vform-photo-staged');
  const thumbImg = document.getElementById('vimage-thumb-img');
  const thumbPdf = document.getElementById('vimage-thumb-pdf');
  const noteEl = document.getElementById('vimage-staged-note');
  const fileInput = document.getElementById('vimage-file');

  if (thumbImg) { thumbImg.src = ''; thumbImg.style.display = 'none'; }
  if (thumbPdf) thumbPdf.style.display = 'none';
  if (noteEl) noteEl.textContent = '';
  if (stagedWrap) stagedWrap.style.display = 'none';
  if (idleRow) idleRow.style.display = 'flex';
  if (fileInput) fileInput.value = '';
}

function setStagedVerifyLoading(isLoading) {
  _stagedVerifying = isLoading;
  const verifyBtn = document.getElementById('vimage-verify-btn');
  const clearBtn = document.getElementById('vimage-clear-btn');
  if (clearBtn) clearBtn.disabled = isLoading;
  if (verifyBtn) {
    verifyBtn.disabled = isLoading;
    verifyBtn.innerHTML = isLoading
      ? '<span class="vp-spinner-dark"></span><span>Verifying...</span>'
      : '<span>Verify</span>';
  }
}

async function handleQuickUploadFile(event) {
  const fileInput = event?.target || document.getElementById('vimage-file');
  const file = fileInput?.files?.[0];
  if (!file) return;

  haptic('selection');
  if (_stagedGalleryUrl) {
    URL.revokeObjectURL(_stagedGalleryUrl);
    _stagedGalleryUrl = null;
  }

  _stagedGalleryFile = file;
  const isPdf = file.type === 'application/pdf';
  _stagedGalleryUrl = isPdf ? null : URL.createObjectURL(file);

  const idleRow = document.getElementById('vform-photo-idle');
  const stagedWrap = document.getElementById('vform-photo-staged');
  const thumbImg = document.getElementById('vimage-thumb-img');
  const thumbPdf = document.getElementById('vimage-thumb-pdf');
  const noteEl = document.getElementById('vimage-staged-note');

  if (thumbImg) {
    if (_stagedGalleryUrl) {
      thumbImg.src = _stagedGalleryUrl;
      thumbImg.style.display = 'block';
    } else {
      thumbImg.src = '';
      thumbImg.style.display = 'none';
    }
  }
  if (thumbPdf) thumbPdf.style.display = isPdf ? 'inline-block' : 'none';
  if (noteEl) noteEl.textContent = isPdf ? 'PDF receipt selected — tap Verify to check payment.' : 'Checking receipt for QR code…';
  if (idleRow) idleRow.style.display = 'none';
  if (stagedWrap) stagedWrap.style.display = 'block';
  if (fileInput) fileInput.value = '';

  const token = ++_qrScanToken;
  try {
    const caption = await detectClientQrCaption(file, _stagedGalleryUrl || '');
    if (_qrScanToken === token && noteEl) {
      noteEl.textContent = caption;
    }
  } catch (_) {
    if (_qrScanToken === token && noteEl) {
      noteEl.textContent = 'Receipt selected — tap Verify to scan and check payment.';
    }
  }
}

async function verifyStagedGalleryFile() {
  if (!_stagedGalleryFile || _stagedVerifying) return;
  const file = _stagedGalleryFile;
  haptic('selection');
  setStagedVerifyLoading(true);
  toast('Scanning & verifying receipt…');

  const isPdf = file.type === 'application/pdf';
  const payloadBlob = isPdf
    ? file
    : (typeof compressImageClient === 'function' ? await compressImageClient(file, 1400, 0.85) : file);

  const fd = new FormData();
  fd.append('receipt', payloadBlob, isPdf ? (file.name || 'receipt.pdf') : 'receipt.jpg');
  if (_stagedClientProvider) {
    fd.append('provider', _stagedClientProvider);
  }
  if (_stagedClientQrPayload) {
    fd.append('qrPayload', _stagedClientQrPayload);
  }

  const { ok, status, data } = await api('POST', '/verify/image', fd, true);
  setStagedVerifyLoading(false);

  if (status !== 0) {
    clearStagedGalleryFile();
  }

  if (!ok) {
    toast('❌ ' + (data?.error || 'Image verification failed'));
    renderVerifyResult({ status: 'FAILED', message: data?.error || 'Image verification failed' });
    return;
  }

  renderVerifyResult(data);
}

async function submitVerifyManual() {
  clearErrors(['vmanual-provider-err']);
  const provider = document.getElementById('vmanual-provider')?.value || '';
  const txnReference = document.getElementById('vmanual-ref').value.trim();
  const amountStr = document.getElementById('vmanual-amount').value.trim();
  const amount = parseFloat(amountStr);

  if (!provider) {
    showErr('vmanual-provider-err', 'Please select a provider');
    toast('Please select a provider');
    haptic('error');
    return;
  }
  if (!txnReference) {
    toast('Please enter a transaction reference');
    haptic('error');
    return;
  }
  const boaSuffix = (document.getElementById('vmanual-boa-suffix')?.value || '').replace(/\D/g, '').trim();
  const isOptionalAmount = provider === 'AWASH' || provider === 'BOA';
  if (!isOptionalAmount && (isNaN(amount) || amount <= 0)) {
    toast('Please enter a valid amount');
    haptic('error');
    return;
  }
  if (provider === 'BOA' && boaSuffix && boaSuffix.length !== 5) {
    toast('Sender BOA suffix must be exactly 5 digits');
    haptic('error');
    return;
  }

  setLoading('vmanual-btn', true);
  const payload = { provider, txnReference };
  if (provider === 'BOA' && boaSuffix.length === 5) {
    payload.senderAccount = boaSuffix;
  }
  if (!isNaN(amount) && amount > 0) {
    if (isOptionalAmount) payload.expectedAmount = amount;
    else payload.amount = amount;
  }
  const { ok, data } = await api('POST', '/verify/manual', payload);
  setLoading('vmanual-btn', false);

  if (!ok) {
    toast('❌ ' + (data.error || data.message || 'Verification failed'));
    renderVerifyResult(data && data.status ? data : { status: 'FAILED', message: data.error || data.message });
    return;
  }

  renderVerifyResult(data);
}

async function submitBoaResultSuffix() {
  const ref = (document.getElementById('vresult-boa-ref')?.textContent || '').trim();
  const suffix = (document.getElementById('vresult-boa-suffix-input')?.value || '').replace(/\D/g, '').trim();
  if (!ref || suffix.length !== 5) {
    toast('Enter the last 5 digits of the sender\'s BOA account');
    haptic('error');
    return;
  }
  setLoading('vresult-boa-submit-btn', true);
  const { ok, data } = await api('POST', '/verify/manual', {
    provider: 'BOA',
    txnReference: ref,
    senderAccount: suffix,
  });
  setLoading('vresult-boa-submit-btn', false);
  if (!ok) {
    toast('❌ ' + (data.error || data.message || 'BOA verification failed'));
    renderVerifyResult(data && data.status ? data : { status: 'FAILED', message: data.error || data.message });
    return;
  }
  renderVerifyResult(data);
}

async function submitVerifySms() {
  const rawText = document.getElementById('vsms-text')?.value.trim() || '';
  const amtStr = document.getElementById('vsms-amount')?.value.trim() || '';
  const expectedAmount = amtStr ? parseFloat(amtStr) : undefined;

  if (!rawText || rawText.length < 5) {
    toast('Please paste the SMS confirmation or receipt link');
    haptic('error');
    return;
  }

  setLoading('vsms-btn', true);
  const isPureUrl = /^https:\/\/\S+$/i.test(rawText);
  const payload = isPureUrl
    ? { receiptUrl: rawText, ...(expectedAmount && expectedAmount > 0 ? { expectedAmount } : {}) }
    : { rawText, ...(expectedAmount && expectedAmount > 0 ? { expectedAmount } : {}) };

  const { ok, data } = await api('POST', isPureUrl ? '/verify/url' : '/verify/text', payload);
  setLoading('vsms-btn', false);

  if (!ok) {
    toast('❌ ' + (data.error || data.message || 'Verification failed'));
    renderVerifyResult(data && data.status ? data : { status: 'FAILED', message: data.error || data.message || 'Verification failed' });
    return;
  }

  renderVerifyResult(data);
}

// ── RECEIVING ACCOUNTS (ADMIN) ────────────────────────────────────────────────
async function loadAccounts() {
  const container = document.getElementById('accounts-list');
  container.innerHTML = `<div style="text-align:center;padding:30px 0"><div class="spinner" style="margin:auto"></div></div>`;

  const { ok, data } = await api('GET', '/settings/accounts');
  if (!ok) {
    toast('Failed to load receiving accounts');
    container.innerHTML = `<div style="text-align:center;padding:20px;color:var(--destructive)">Could not load accounts.</div>`;
    return;
  }

  _accounts = data.accounts || [];
  renderAccounts();
}

function renderAccounts() {
  const container = document.getElementById('accounts-list');

  if (_accounts.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:50px 20px;">
        <div style="font-size:48px;margin-bottom:12px;">🏦</div>
        <strong style="font-size:18px;display:block;">No accounts yet</strong>
        <p style="font-size:14px;color:var(--hint);margin:6px 0 20px;">
          Add your first CBE account or Telebirr number so verified customer payments deposit directly to your business.
        </p>
        <button class="btn" onclick="openAddAccountModal()" style="max-width:220px;margin:auto;">+ Add Account</button>
      </div>`;
    return;
  }

  // Group by bank (CBE, CBE Birr, Telebirr, Awash, Dashen, BOA prioritized)
  const grouped = { CBE: [], CBE_BIRR: [], TELEBIRR: [], AWASH: [], DASHEN: [], BOA: [] };
  for (const acc of _accounts) {
    const b = acc.bankName || 'CBE';
    if (!grouped[b]) grouped[b] = [];
    grouped[b].push(acc);
  }

  const bankMetaMap = {
    CBE: { icon: '<img src="images/cbe-logo.png" alt="CBE" style="width:18px;height:18px;object-fit:contain;vertical-align:middle;" />', label: 'Commercial Bank of Ethiopia (CBE)' },
    CBE_BIRR: { icon: '<img src="images/cbe-birr-logo.png" alt="CBE Birr" style="width:18px;height:18px;object-fit:contain;border-radius:4px;vertical-align:middle;" />', label: 'CBE Birr' },
    TELEBIRR: { icon: '<img src="images/telebirr-logo.png" alt="Telebirr" style="width:18px;height:18px;object-fit:contain;vertical-align:middle;" />', label: 'Telebirr' },
    AWASH: { icon: '<img src="images/awash-logo.png" alt="Awash Bank" style="width:18px;height:18px;object-fit:contain;border-radius:50%;vertical-align:middle;" />', label: 'Awash Bank (Beta)' },
    DASHEN: { icon: '<img src="images/dashen-logo.png" alt="Dashen Bank" style="width:18px;height:18px;object-fit:contain;border-radius:4px;vertical-align:middle;" />', label: 'Dashen Bank' },
    BOA: { icon: '<img src="images/boa-logo.png" alt="BOA" style="width:18px;height:18px;object-fit:contain;vertical-align:middle;" />', label: 'Bank of Abyssinia (BOA)' },
  };

  let html = '';
  for (const [bank, list] of Object.entries(grouped)) {
    if (list.length === 0) continue;
    const meta = bankMetaMap[bank] || { icon: '🏦', label: bank };
    const icon = meta.icon;
    const label = meta.label;

    html += `<div class="section-label">${icon} ${label} (${list.length})</div>`;
    html += `<div class="card">`;
    for (const a of list) {
      html += `
        <div class="card-row no-tap">
          <div class="row-icon ${a.isActive ? 'green' : 'orange'}">${icon}</div>
          <div class="row-body">
            <strong>${escHtml(a.accountHolderName)}</strong>
            <span>${escHtml(a.accountNumber)}</span>
          </div>
          <span class="badge ${a.isActive ? 'active' : 'inactive'}">${a.isActive ? 'Active' : 'Disabled'}</span>
          <div class="row-actions">
            <button class="icon-btn" title="Toggle Active" onclick="toggleAccount('${a.id}', ${a.isActive})">
              ${a.isActive ? '⏸' : '▶'}
            </button>
            <button class="icon-btn" title="Edit Holder Name" onclick="openEditHolderModal('${a.id}', '${escHtml(a.accountHolderName)}')">✏️</button>
            <button class="icon-btn danger" title="Delete" onclick="openConfirmDeleteAccount('${a.id}', '${escHtml(a.accountNumber)}')">🗑</button>
          </div>
        </div>`;
    }
    html += `</div>`;
  }

  container.innerHTML = html;
}

function openAddAccountModal() {
  clearErrors(['modal-add-bank-err', 'modal-add-accnum-err', 'modal-add-holder-err']);
  const bankEl = document.getElementById('modal-add-bank');
  if (bankEl) bankEl.value = '';
  document.getElementById('modal-add-accnum').value = '';
  document.getElementById('modal-add-holder').value = '';
  openModal('modal-add-account');
}

async function submitAddAccountModal() {
  clearErrors(['modal-add-bank-err', 'modal-add-accnum-err', 'modal-add-holder-err']);
  const bankName = document.getElementById('modal-add-bank').value;
  const accountNumber = document.getElementById('modal-add-accnum').value.trim();
  const accountHolderName = document.getElementById('modal-add-holder').value.trim();

  let valid = true;
  if (!bankName) {
    showErr('modal-add-bank-err', 'Please select a provider');
    toast('Please select a provider');
    valid = false;
  }
  if (!accountNumber) {
    showErr('modal-add-accnum-err', 'Account number or phone is required');
    valid = false;
  }
  if (!accountHolderName) {
    showErr('modal-add-holder-err', 'Account holder name is required');
    valid = false;
  }
  if (!valid) {
    haptic('error');
    return;
  }

  setLoading('modal-add-acc-btn', true);
  const { ok, data } = await api('POST', '/settings/accounts', {
    bankName,
    accountNumber,
    accountHolderName,
  });
  setLoading('modal-add-acc-btn', false);

  if (!ok) {
    haptic('error');
    const msg = data.error || 'Failed to add receiving account';
    if (msg.toLowerCase().includes('number')) showErr('modal-add-accnum-err', msg);
    else toast('❌ ' + msg);
    return;
  }

  closeModal('modal-add-account');
  haptic('success');
  toast('✅ Receiving account added!');
  await loadAccounts();
}

let _editingAccountId = null;
function openEditHolderModal(id, currentName) {
  _editingAccountId = id;
  clearErrors(['modal-edit-holder-err']);
  document.getElementById('modal-edit-holder-input').value = currentName;
  openModal('modal-edit-holder');
}

async function submitEditHolderModal() {
  const name = document.getElementById('modal-edit-holder-input').value.trim();
  if (!name || name.length < 2) {
    showErr('modal-edit-holder-err', 'Name must be at least 2 characters');
    haptic('error');
    return;
  }

  setLoading('modal-edit-holder-btn', true);
  const { ok, data } = await api('PATCH', `/settings/accounts/${_editingAccountId}`, {
    accountHolderName: name,
  });
  setLoading('modal-edit-holder-btn', false);

  if (!ok) {
    haptic('error');
    toast('❌ ' + (data.error || 'Update failed'));
    return;
  }

  closeModal('modal-edit-holder');
  haptic('success');
  toast('✅ Account holder updated!');
  await loadAccounts();
}

async function toggleAccount(id, isCurrentlyActive) {
  const { ok, data } = await api('PATCH', `/settings/accounts/${id}/toggle`, {
    isActive: !isCurrentlyActive,
  });
  if (!ok) {
    haptic('error');
    toast('❌ ' + (data.error || 'Failed to update'));
    return;
  }
  haptic('light');
  toast(!isCurrentlyActive ? 'Account enabled ✓' : 'Account disabled');
  await loadAccounts();
}

function openConfirmDeleteAccount(id, num) {
  document.getElementById('modal-confirm-title').textContent = 'Delete Receiving Account?';
  document.getElementById('modal-confirm-desc').textContent = `Are you sure you want to remove account "${num}"? Customers will no longer be able to verify payments made to this account.`;
  document.getElementById('modal-confirm-ok-btn').onclick = async () => {
    closeModal('modal-confirm-delete');
    const { ok, data } = await api('DELETE', `/settings/accounts/${id}`);
    if (!ok) {
      haptic('error');
      toast('❌ ' + (data.error || 'Delete failed'));
      return;
    }
    haptic('success');
    toast('Account deleted ✓');
    await loadAccounts();
  };
  openModal('modal-confirm-delete');
}

// ── CASHIERS MANAGEMENT (ADMIN) ──────────────────────────────────────────────
let _cashierBranches = [];

async function loadCashiers() {
  const container = document.getElementById('cashiers-list');
  container.innerHTML = `<div style="text-align:center;padding:30px 0"><div class="spinner" style="margin:auto"></div></div>`;

  const [cashierRes, branchRes] = await Promise.all([
    api('GET', '/cashiers'),
    api('GET', '/branches').catch(() => ({ ok: false, data: null })),
  ]);
  const { ok, data } = cashierRes;
  if (!ok) {
    toast('Failed to load cashiers');
    container.innerHTML = `<div style="text-align:center;padding:20px;color:var(--destructive)">Could not load cashiers.</div>`;
    return;
  }

  _cashiers = data.cashiers || [];
  _cashierBranches = branchRes.ok && Array.isArray(branchRes.data?.branches) ? branchRes.data.branches : [];
  renderCashiers();
}

function renderCashiers() {
  const container = document.getElementById('cashiers-list');

  if (_cashiers.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:50px 20px;">
        <div style="font-size:48px;margin-bottom:12px;">👥</div>
        <strong style="font-size:18px;display:block;">No cashiers yet</strong>
        <p style="font-size:14px;color:var(--hint);margin:6px 0 20px;">
          Create staff cashier logins with a simple password so they can verify payments at the counter.
        </p>
        <button class="btn" onclick="openAddCashierModal()" style="max-width:220px;margin:auto;background:#30d158;color:#000;">+ Create Cashier</button>
      </div>`;
    return;
  }

  let html = `<div class="section-label">Active Cashiers (${_cashiers.length})</div>`;
  html += `<div class="card">`;
  for (const c of _cashiers) {
    html += `
      <div class="card-row no-tap">
        <div class="row-icon ${c.isActive ? 'green' : 'orange'}">👤</div>
        <div class="row-body">
          <strong>${escHtml(c.fullName)}</strong>
          <span>${c.branchName ? `Branch: ${escHtml(c.branchName)}` : 'No branch assigned'}</span>
        </div>
        <span class="badge ${c.isActive ? 'active' : 'inactive'}">${c.isActive ? 'Active' : 'Disabled'}</span>
        <div class="row-actions">
          <button class="icon-btn" title="Toggle Status" onclick="toggleCashier('${c.id}', ${c.isActive})">
            ${c.isActive ? '⏸' : '▶'}
          </button>
          <button class="icon-btn" title="Edit / Reset Password" onclick="openEditCashierModal('${c.id}', '${escHtml(c.fullName)}', '${escHtml(c.branchId || '')}')">✏️</button>
          <button class="icon-btn danger" title="Delete Cashier" onclick="openConfirmDeleteCashier('${c.id}', '${escHtml(c.fullName)}')">🗑</button>
        </div>
      </div>`;
  }
  html += `</div>`;

  container.innerHTML = html;
}

function openAddCashierModal() {
  clearErrors(['modal-add-cashier-name-err', 'modal-add-cashier-pwd-err', 'modal-add-cashier-branch-err']);
  document.getElementById('modal-add-cashier-name').value = '';
  document.getElementById('modal-add-cashier-pwd').value = '';

  const branchWrap = document.getElementById('modal-add-cashier-branch-wrap');
  const branchSelect = document.getElementById('modal-add-cashier-branch');
  if (branchWrap && branchSelect) {
    if (_cashierBranches.length > 1) {
      branchSelect.innerHTML =
        '<option value="">Select a branch...</option>' +
        _cashierBranches
          .map((b) => `<option value="${b.id}">${escHtml(b.name)}${b.location ? ` (${escHtml(b.location)})` : ''}</option>`)
          .join('');
      branchWrap.style.display = 'block';
    } else {
      branchSelect.innerHTML = '';
      branchWrap.style.display = 'none';
    }
  }
  openModal('modal-add-cashier');
}

async function submitAddCashierModal() {
  clearErrors(['modal-add-cashier-name-err', 'modal-add-cashier-pwd-err', 'modal-add-cashier-branch-err']);
  const fullName = document.getElementById('modal-add-cashier-name').value.trim();
  const password = document.getElementById('modal-add-cashier-pwd').value;
  const branchSelect = document.getElementById('modal-add-cashier-branch');
  const selectedBranchId = branchSelect ? branchSelect.value : '';

  let valid = true;
  if (!fullName || fullName.length < 2) {
    showErr('modal-add-cashier-name-err', 'Full name must be at least 2 characters');
    valid = false;
  }
  if (!password || password.length < 4) {
    showErr('modal-add-cashier-pwd-err', 'Password must be at least 4 characters');
    valid = false;
  }
  if (_cashierBranches.length > 1 && !selectedBranchId) {
    showErr('modal-add-cashier-branch-err', 'Please select a branch');
    valid = false;
  }
  if (!valid) {
    haptic('error');
    return;
  }

  const branchId =
    _cashierBranches.length > 1
      ? selectedBranchId
      : _cashierBranches.length === 1
      ? _cashierBranches[0].id
      : undefined;

  setLoading('modal-add-cashier-btn', true);
  const { ok, status, data } = await api('POST', '/cashiers', {
    fullName,
    password,
    ...(branchId ? { branchId } : {}),
  });
  setLoading('modal-add-cashier-btn', false);

  if (!ok) {
    haptic('error');
    const msg = data.error || 'Failed to create cashier';
    if (status === 409 || msg.toLowerCase().includes('already in use')) {
      showErr('modal-add-cashier-pwd-err', 'That password is already in use by another cashier in this branch. Please choose a different one.');
    } else {
      toast('❌ ' + msg);
    }
    return;
  }

  closeModal('modal-add-cashier');
  haptic('success');
  toast('✅ Cashier created successfully!');
  await loadCashiers();
}

let _editingCashierId = null;
function openEditCashierModal(id, fullName, currentBranchId) {
  _editingCashierId = id;
  clearErrors(['modal-edit-cashier-name-err', 'modal-edit-cashier-pwd-err']);
  document.getElementById('modal-edit-cashier-name').value = fullName;
  document.getElementById('modal-edit-cashier-pwd').value = '';

  const branchWrap = document.getElementById('modal-edit-cashier-branch-wrap');
  const branchSelect = document.getElementById('modal-edit-cashier-branch');
  if (branchWrap && branchSelect) {
    if (_cashierBranches.length > 1) {
      branchSelect.innerHTML =
        '<option value="">Select a branch...</option>' +
        _cashierBranches
          .map((b) => `<option value="${b.id}">${escHtml(b.name)}${b.location ? ` (${escHtml(b.location)})` : ''}</option>`)
          .join('');
      branchSelect.value = currentBranchId || '';
      branchWrap.style.display = 'block';
    } else {
      branchSelect.innerHTML = '';
      branchWrap.style.display = 'none';
    }
  }
  openModal('modal-edit-cashier');
}

async function submitEditCashierModal() {
  clearErrors(['modal-edit-cashier-name-err', 'modal-edit-cashier-pwd-err']);
  const fullName = document.getElementById('modal-edit-cashier-name').value.trim();
  const password = document.getElementById('modal-edit-cashier-pwd').value;
  const branchSelect = document.getElementById('modal-edit-cashier-branch');

  if (!fullName || fullName.length < 2) {
    showErr('modal-edit-cashier-name-err', 'Full name must be at least 2 characters');
    haptic('error');
    return;
  }

  const payload = { fullName };
  if (password.trim()) payload.password = password;
  if (_cashierBranches.length > 1 && branchSelect && branchSelect.value) {
    payload.branchId = branchSelect.value;
  }

  setLoading('modal-edit-cashier-btn', true);
  const { ok, status, data } = await api('PATCH', `/cashiers/${_editingCashierId}`, payload);
  setLoading('modal-edit-cashier-btn', false);

  if (!ok) {
    haptic('error');
    const msg = data.error || 'Failed to update cashier';
    if (status === 409 || msg.toLowerCase().includes('already in use')) {
      showErr('modal-edit-cashier-pwd-err', 'That password is already in use by another cashier in this branch. Please choose a different one.');
    } else {
      toast('❌ ' + msg);
    }
    return;
  }

  closeModal('modal-edit-cashier');
  haptic('success');
  toast('✅ Cashier updated!');
  await loadCashiers();
}

async function toggleCashier(id, isCurrentlyActive) {
  const { ok, data } = await api('PATCH', `/cashiers/${id}/status`, {
    isActive: !isCurrentlyActive,
  });
  if (!ok) {
    haptic('error');
    toast('❌ ' + (data.error || 'Failed to update cashier status'));
    return;
  }
  haptic('light');
  toast(!isCurrentlyActive ? 'Cashier enabled ✓' : 'Cashier disabled');
  await loadCashiers();
}

function openConfirmDeleteCashier(id, name) {
  document.getElementById('modal-confirm-title').textContent = 'Delete Cashier Account?';
  document.getElementById('modal-confirm-desc').textContent = `Are you sure you want to remove cashier "${name}"? They will no longer be able to log in or verify payments.`;
  document.getElementById('modal-confirm-ok-btn').onclick = async () => {
    closeModal('modal-confirm-delete');
    const { ok, data } = await api('DELETE', `/cashiers/${id}`);
    if (!ok) {
      haptic('error');
      toast('❌ ' + (data.error || 'Failed to delete cashier'));
      return;
    }
    haptic('success');
    toast('Cashier removed ✓');
    await loadCashiers();
  };
  openModal('modal-confirm-delete');
}

// ── PROFILE SCREEN ───────────────────────────────────────────────────────────
async function loadProfile() {
  const { ok, data } = await api('GET', '/auth/me');
  if (ok && data.user) _profile = data.user;
  if (!_profile) return;

  const isAdmin = isAdminRole();
  const avatarEl = document.getElementById('pf-avatar');
  if (avatarEl) {
    avatarEl.textContent = _profile.fullName?.[0]?.toUpperCase() ?? '?';
    avatarEl.style.background = isAdmin
      ? 'linear-gradient(135deg, #0a84ff, #5e5ce6)'
      : 'linear-gradient(135deg, #30d158, #0a84ff)';
  }

  document.getElementById('profile-name').textContent = _profile.fullName;
  const roleBadge = document.getElementById('profile-role-badge');
  if (roleBadge) {
    roleBadge.textContent = isAdmin ? 'Business Admin' : 'Staff Cashier';
    roleBadge.style.color = isAdmin ? '#0a84ff' : '#30d158';
  }

  document.getElementById('pf-role-subtitle').textContent = _profile.organizationName || 'Account Details';

  // Toggle rows based on role
  const rowPhone = document.getElementById('pf-row-phone');
  const rowType = document.getElementById('pf-row-type');
  const rowAccs = document.getElementById('pf-row-accounts');
  const rowCash = document.getElementById('pf-row-cashiers');

  if (rowPhone) rowPhone.style.display = _profile.phone ? 'flex' : 'none';
  if (rowType)  rowType.style.display  = _profile.accountType ? 'flex' : 'none';
  if (rowAccs)  rowAccs.style.display  = isAdmin ? 'flex' : 'none';
  if (rowCash)  rowCash.style.display  = isAdmin ? 'flex' : 'none';

  document.getElementById('pf-phone').textContent    = _profile.phone || '—';
  document.getElementById('pf-org').textContent      = _profile.organizationName || '—';
  document.getElementById('pf-branch').textContent   = _profile.branchName || 'Not set';
  document.getElementById('pf-type').textContent     = _profile.accountType || '—';
  document.getElementById('pf-accounts').textContent = `${_profile.accountsCount ?? 0} configured`;
  document.getElementById('pf-cashiers').textContent = `${_profile.cashiersCount ?? 0} active`;
  document.getElementById('pf-tg').textContent       = _profile.telegramLinked ? '🔗 Linked' : 'Not linked';

  const branchSec = document.getElementById('pf-branches-section');
  if (branchSec) {
    branchSec.style.display = isAdmin ? 'block' : 'none';
    if (isAdmin) {
      await loadMiniappBranches();
    }
  }
}

// ── PROFILE BRANCHES MANAGEMENT ─────────────────────────────────────────────
let _branches = [];
let _editingBranchId = null;
let _deletingBranchState = null;

async function goSetupBranchesFromPrompt() {
  closeModal('modal-branch-setup');
  await navTo('profile');
  openAddBranchModal();
}

async function loadMiniappBranches() {
  const listEl = document.getElementById('pf-branches-list');
  const sumEl = document.getElementById('pf-branches-summary');
  if (!listEl) return;

  const { ok, data } = await api('GET', '/branches');
  if (!ok) {
    listEl.innerHTML = `<div class="card"><div class="card-row no-tap"><div class="row-body"><span>Could not load branches</span></div></div></div>`;
    return;
  }

  _branches = Array.isArray(data?.branches) ? data.branches : [];
  const declared = data?.declaredBranchCount ?? _profile?.declaredBranchCount ?? null;
  const maxAllowed = data?.maxBranchesAllowed ?? null;
  if (_profile) _profile.branchCount = data?.branchCount ?? _branches.length;

  if (sumEl) {
    const parts = [`${_branches.length} ${_branches.length === 1 ? 'branch' : 'branches'} created`];
    if (declared !== null) parts.push(`Declared: ${declared}`);
    if (maxAllowed !== null) parts.push(`Plan limit: ${maxAllowed}`);
    sumEl.textContent = parts.join(' · ');
  }

  if (_branches.length === 0) {
    listEl.innerHTML = `<div class="card"><div class="card-row no-tap"><div class="row-body"><strong>No branches yet</strong><span>Tap + Add Branch to set up your first branch.</span></div></div></div>`;
    return;
  }

  let html = '<div class="card">';
  for (const b of _branches) {
    const isActive = b.status !== 'INACTIVE';
    html += `
      <div class="card-row no-tap">
        <div class="row-icon ${isActive ? 'blue' : 'orange'}">🏪</div>
        <div class="row-body">
          <strong>${escHtml(b.name)}</strong>
          <span>${escHtml(b.location || 'No location')} · ${isActive ? 'Active' : 'Inactive'}</span>
        </div>
        <div class="row-actions">
          <button class="icon-btn" title="Edit Branch" onclick="openEditBranchModal('${b.id}')">✏️</button>
          <button class="icon-btn danger" title="Delete Branch" onclick="openDeleteBranchModal('${b.id}')">🗑</button>
        </div>
      </div>`;
  }
  html += '</div>';
  listEl.innerHTML = html;
}

function openAddBranchModal() {
  _editingBranchId = null;
  clearErrors(['modal-branch-name-err']);
  document.getElementById('modal-branch-title').textContent = 'Add Branch';
  document.getElementById('modal-branch-name').value = '';
  document.getElementById('modal-branch-location').value = '';
  document.getElementById('modal-branch-phone').value = '';
  document.getElementById('modal-branch-email').value = '';
  document.getElementById('modal-branch-status').value = 'ACTIVE';
  openModal('modal-branch-form');
}

function openEditBranchModal(branchId) {
  const b = _branches.find((x) => x.id === branchId);
  if (!b) return;
  _editingBranchId = branchId;
  clearErrors(['modal-branch-name-err']);
  document.getElementById('modal-branch-title').textContent = 'Edit Branch';
  document.getElementById('modal-branch-name').value = b.name || '';
  document.getElementById('modal-branch-location').value = b.location || '';
  document.getElementById('modal-branch-phone').value = b.phone || '';
  document.getElementById('modal-branch-email').value = b.email || '';
  document.getElementById('modal-branch-status').value = b.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  openModal('modal-branch-form');
}

async function submitBranchFormModal() {
  clearErrors(['modal-branch-name-err']);
  const name = document.getElementById('modal-branch-name').value.trim();
  const location = document.getElementById('modal-branch-location').value.trim() || null;
  const phone = document.getElementById('modal-branch-phone').value.trim() || null;
  const email = document.getElementById('modal-branch-email').value.trim() || null;
  const status = document.getElementById('modal-branch-status').value || 'ACTIVE';

  if (name.length < 2) {
    showErr('modal-branch-name-err', 'Branch name must be at least 2 characters.');
    return;
  }

  setLoading('modal-branch-save-btn', true);
  const method = _editingBranchId ? 'PATCH' : 'POST';
  const url = _editingBranchId ? `/branches/${_editingBranchId}` : '/branches';
  const { ok, data } = await api(method, url, { name, location, phone, email, status });
  setLoading('modal-branch-save-btn', false);

  if (!ok) {
    showErr('modal-branch-name-err', data?.error || 'Could not save branch');
    haptic('error');
    return;
  }

  closeModal('modal-branch-form');
  haptic('success');
  toast(_editingBranchId ? '✅ Branch updated' : '✅ Branch created');
  await loadMiniappBranches();
}

function openDeleteBranchModal(branchId) {
  const b = _branches.find((x) => x.id === branchId);
  if (!b) return;
  _deletingBranchState = { branchId, branch: b, confirmArchive: false };
  document.getElementById('modal-branch-del-title').textContent = 'Delete Branch?';
  document.getElementById('modal-branch-del-desc').textContent = `Are you sure you want to delete "${b.name}"?`;
  document.getElementById('modal-branch-reassign-wrap').style.display = 'none';
  document.getElementById('modal-branch-del-confirm-btn').textContent = 'Confirm Delete';
  openModal('modal-branch-delete');
}

async function confirmDeleteBranchModal() {
  if (!_deletingBranchState) return;
  const { branchId, branch, confirmArchive } = _deletingBranchState;
  const selectEl = document.getElementById('modal-branch-reassign-select');
  const reassignToBranchId = selectEl && selectEl.offsetParent !== null ? selectEl.value : '';

  setLoading('modal-branch-del-confirm-btn', true);
  const { ok, status, data } = await api('DELETE', `/branches/${branchId}`, {
    ...(confirmArchive ? { confirmArchive: true } : {}),
    ...(reassignToBranchId ? { reassignToBranchId } : {}),
  });
  setLoading('modal-branch-del-confirm-btn', false);

  if (!ok && status === 409 && data?.code === 'BRANCH_HAS_LINKED_DATA') {
    _deletingBranchState.confirmArchive = true;
    document.getElementById('modal-branch-del-title').textContent = 'Branch Has Linked Data';
    document.getElementById('modal-branch-del-desc').textContent =
      `"${branch.name}" has ${data.staffCount ?? 0} staff member(s) and ${data.verificationCount ?? 0} verification(s). Archive (soft-delete) to keep history, or reassign first:`;
    const others = _branches.filter((x) => x.id !== branchId);
    const wrap = document.getElementById('modal-branch-reassign-wrap');
    if (others.length > 0 && wrap && selectEl) {
      selectEl.innerHTML =
        '<option value="">Archive without reassigning</option>' +
        others.map((o) => `<option value="${o.id}">${escHtml(o.name)}</option>`).join('');
      wrap.style.display = 'block';
    }
    document.getElementById('modal-branch-del-confirm-btn').textContent = 'Archive Branch';
    haptic('warning');
    return;
  }

  if (!ok) {
    toast('❌ ' + (data?.error || 'Could not delete branch'));
    return;
  }

  closeModal('modal-branch-delete');
  haptic('success');
  toast('Branch archived');
  await loadMiniappBranches();
}

// ── LOGOUT ────────────────────────────────────────────────────────────────────
async function logout() {
  haptic('medium');
  try { await api('POST', '/auth/logout'); } catch (e) {}
  _token = null;
  _profile = null;
  _navStack = [];
  _recentHistoryItems = [];
  _verifySummary = { totalAmount: 0, totalCount: 0, byProvider: {} };
  _hasLoadedHistory = false;
  // Mark manual logout flag so mini-app will not blindly auto-login on startup
  localStorage.setItem('manual_logout', 'true');
  localStorage.setItem('cf_logged_out', 'true');
  localStorage.removeItem('cf_token');
  localStorage.removeItem('cf_user');
  try { sessionStorage.clear(); } catch (e) {}
  try {
    document.cookie.split(';').forEach((c) => {
      document.cookie = c.replace(/^ +/, '').replace(/=.*/, '=;expires=' + new Date(0).toUTCString() + ';path=/');
    });
  } catch (e) {}
  const cashierPwdEl = document.getElementById('login-cashier-pwd');
  if (cashierPwdEl) cashierPwdEl.value = '';
  const tgBanner = document.getElementById('tg-not-found-banner');
  if (tgBanner) tgBanner.style.display = 'none';
  if (typeof switchLoginMode === 'function') switchLoginMode('admin');
  toast('Signed out successfully');
  showScreen('login');
}

// ── PASSWORDLESS TELEGRAM PHONE SIGN IN ────────────────────────────────────────
let _unregisteredDetectedPhone = '';

async function signInWithTelegramPhone() {
  localStorage.removeItem('manual_logout');
  localStorage.removeItem('cf_logged_out');

  const banner = document.getElementById('tg-not-found-banner');
  if (banner) banner.style.display = 'none';

  const spinner = document.getElementById('tg-login-spinner');
  const icon = document.getElementById('tg-login-icon');
  const text = document.getElementById('tg-login-text');
  const btn = document.getElementById('btn-tg-phone-login');

  const resetBtn = () => {
    if (spinner) spinner.style.display = 'none';
    if (icon) icon.style.display = 'inline';
    if (text) text.textContent = 'Sign In with Telegram';
    if (btn) btn.disabled = false;
  };

  if (spinner) spinner.style.display = 'inline-block';
  if (icon) icon.style.display = 'none';
  if (text) text.textContent = 'Signing in...';
  if (btn) btn.disabled = true;

  try {
    const res = await api('POST', '/auth/telegram-login', {
      initData: _tgInitData || 'dev_bypass',
    });

    if (!res.ok) {
      resetBtn();
      haptic('error');
      if (res.status === 404 || res.data?.notFound) {
        if (banner) {
          const msgEl = document.getElementById('tg-not-found-msg');
          if (msgEl) msgEl.textContent = 'Account not found. Please register first.';
          banner.style.display = 'block';
        }
        toast('Account not found. Please register first.');
      } else {
        toast('❌ ' + (res.data?.error || 'Telegram sign-in failed'));
      }
      return;
    }

    _token = res.data.token;
    _profile = res.data.user;
    localStorage.removeItem('manual_logout');
    localStorage.removeItem('cf_logged_out');
    localStorage.setItem('cf_token', _token);

    resetBtn();
    haptic('success');
    toast(`Welcome back, ${_profile.fullName.split(' ')[0]}!`);
    await navTo('verify');
  } catch (err) {
    resetBtn();
    haptic('error');
    toast('❌ Connection error during sign-in');
  }
}

function goToRegisterFromNotFound() {
  showScreen('register');
}

// ── MODAL HELPERS ─────────────────────────────────────────────────────────────
function openModal(id) {
  haptic('light');
  const m = document.getElementById(id);
  if (m) m.classList.add('show');
  if (typeof window.pushBackHistoryState === 'function') window.pushBackHistoryState(id);
  if (typeof window.syncTelegramBackButton === 'function') window.syncTelegramBackButton();
}

function closeModal(id) {
  const m = document.getElementById(id);
  if (m) m.classList.remove('show');
  if (typeof window.syncTelegramBackButton === 'function') window.syncTelegramBackButton();
}

function closeModalOnBg(e, id) {
  if (e.target && e.target.id === id) {
    closeModal(id);
  }
}

// ── UTILITY HELPERS ───────────────────────────────────────────────────────────
function showErr(id, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.classList.add('visible');
}

function clearErrors(ids) {
  ids.forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.textContent = ''; el.classList.remove('visible'); }
  });
}

function setLoading(btnId, loading) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.disabled = loading;
  if (loading) {
    btn._orig = btn.textContent;
    btn.textContent = '⏳ Please wait…';
  } else {
    btn.textContent = btn._orig || btn.textContent;
  }
}

function escHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ── OWNER TRANSACTION REPORT ─────────────────────────────────────────────────
const _reportState = {
  range: '7d',
  branchId: 'all',
  cashierId: 'all',
  provider: 'ALL',
  status: 'ALL',
  loading: false,
  data: null,
};

function fmtReportEtb(amount) {
  return Number(amount || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function fmtReportDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return d.toLocaleString('en-US', {
      timeZone: 'Africa/Addis_Ababa',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch (_) {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function reportStatusBadge(status) {
  switch (String(status || '').toUpperCase()) {
    case 'VERIFIED':
      return { bg: 'rgba(16,185,129,0.18)', color: '#34d399', label: 'Verified' };
    case 'FLAGGED_DUPLICATE':
      return { bg: 'rgba(245,158,11,0.18)', color: '#fbbf24', label: 'Duplicate' };
    case 'AMOUNT_MISMATCH':
      return { bg: 'rgba(249,115,22,0.18)', color: '#fb923c', label: 'Mismatch' };
    case 'FAILED_UPSTREAM':
      return { bg: 'rgba(148,163,184,0.18)', color: '#cbd5e1', label: 'Unverifiable' };
    default:
      return { bg: 'rgba(239,68,68,0.18)', color: '#f87171', label: 'Rejected' };
  }
}

function syncReportRangePills() {
  ['today', '7d', '30d', 'all', 'custom'].forEach((r) => {
    const btn = document.getElementById(`rep-range-${r}`);
    if (btn) btn.classList.toggle('active', _reportState.range === r);
  });
  const customBox = document.getElementById('rep-custom-dates');
  if (customBox) {
    customBox.style.display = _reportState.range === 'custom' ? 'grid' : 'none';
  }
}

function initReportsScreen() {
  const startEl = document.getElementById('rep-start-date');
  const endEl = document.getElementById('rep-end-date');
  const todayStr = new Date().toISOString().slice(0, 10);
  if (startEl && !startEl.value) startEl.value = todayStr;
  if (endEl && !endEl.value) endEl.value = todayStr;
  syncReportRangePills();
  loadOwnerReports(false);
}

function setReportRange(range) {
  haptic('selection');
  _reportState.range = range;
  syncReportRangePills();
  loadOwnerReports(false);
}

function onReportBranchChange(branchId) {
  haptic('selection');
  _reportState.branchId = branchId || 'all';
  _reportState.cashierId = 'all';
  loadOwnerReports(false);
}

function onReportStatusChange(status) {
  haptic('selection');
  _reportState.status = status || 'ALL';
  loadOwnerReports(false);
}

function toggleReportProvider(provider) {
  haptic('selection');
  _reportState.provider = _reportState.provider === provider ? 'ALL' : provider;
  loadOwnerReports(false);
}

function selectReportCashier(cashierId) {
  haptic('selection');
  _reportState.cashierId = _reportState.cashierId === cashierId ? 'all' : cashierId;
  loadOwnerReports(false);
}

function clearReportFilters() {
  haptic('selection');
  _reportState.cashierId = 'all';
  _reportState.provider = 'ALL';
  _reportState.status = 'ALL';
  const statusEl = document.getElementById('rep-status-select');
  if (statusEl) statusEl.value = 'ALL';
  loadOwnerReports(false);
}

async function loadOwnerReports(isRefresh) {
  if (!isAdminRole()) return;
  const btn = document.getElementById('rep-refresh-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = isRefresh ? 'Refreshing…' : 'Loading…';
  }

  const sp = new URLSearchParams();
  sp.set('range', _reportState.range);
  if (_reportState.range === 'custom') {
    const startVal = document.getElementById('rep-start-date')?.value;
    const endVal = document.getElementById('rep-end-date')?.value;
    if (startVal) sp.set('startDate', startVal);
    if (endVal) sp.set('endDate', endVal);
  }
  if (_reportState.branchId && _reportState.branchId !== 'all') {
    sp.set('branchId', _reportState.branchId);
  }
  if (_reportState.cashierId && _reportState.cashierId !== 'all') {
    sp.set('cashierId', _reportState.cashierId);
  }
  if (_reportState.provider && _reportState.provider !== 'ALL') {
    sp.set('provider', _reportState.provider);
  }
  if (_reportState.status && _reportState.status !== 'ALL') {
    sp.set('status', _reportState.status);
  }
  sp.set('limit', '60');
  sp.set('_t', String(Date.now()));

  const { ok, data } = await api('GET', `/reports/transactions?${sp.toString()}`);
  if (btn) {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }

  if (!ok) {
    toast('❌ ' + (data?.error || 'Failed to load transaction report'));
    return;
  }

  _reportState.data = data;
  renderOwnerReport(data);
}

function renderOwnerReport(data) {
  const subtitleEl = document.getElementById('rep-window-subtitle');
  if (subtitleEl) {
    if (data.window?.range === 'all') {
      subtitleEl.textContent = 'All recorded activity';
    } else if (data.window?.startDate && data.window?.endDate) {
      subtitleEl.textContent =
        data.window.startDate === data.window.endDate
          ? `EAT · ${data.window.startDate}`
          : `EAT · ${data.window.startDate} → ${data.window.endDate}`;
    } else {
      subtitleEl.textContent = 'Per-cashier & branch breakdown';
    }
  }

  // Branch selector
  const branchSelect = document.getElementById('rep-branch-select');
  const filtersRow = document.getElementById('rep-filters-row');
  const branches = Array.isArray(data.branches) ? data.branches : [];
  if (branchSelect && filtersRow) {
    if (branches.length > 1) {
      branchSelect.style.display = 'block';
      filtersRow.style.gridTemplateColumns = '1fr 1fr';
      branchSelect.innerHTML =
        `<option value="all">All Branches (${branches.length})</option>` +
        branches
          .map(
            (b) =>
              `<option value="${escHtml(b.id)}" ${b.id === _reportState.branchId ? 'selected' : ''}>${escHtml(b.name)}</option>`
          )
          .join('');
    } else {
      branchSelect.style.display = 'none';
      filtersRow.style.gridTemplateColumns = '1fr';
    }
  }

  // Summary Grid
  const s = data.summary || {};
  const issueTotal =
    Number(s.duplicateCount || 0) +
    Number(s.mismatchCount || 0) +
    Number(s.failedCount || 0) +
    Number(s.unverifiableCount || 0);
  const summaryEl = document.getElementById('rep-summary-grid');
  if (summaryEl) {
    summaryEl.innerHTML = `
      <div style="background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.26);border-radius:15px;padding:12px 13px;">
        <div style="font-size:10.5px;color:#6ee7b7;font-weight:700;text-transform:uppercase;">Verified Volume</div>
        <div style="font-size:18px;font-weight:800;color:#fff;margin-top:4px;">${fmtReportEtb(s.verifiedAmountEtb)} <span style="font-size:11px;color:#94a3b8;">ETB</span></div>
        <div style="font-size:11px;color:#94a3b8;margin-top:3px;">${Number(s.verifiedCount || 0)} verified receipts</div>
      </div>
      <div style="background:rgba(56,189,248,0.1);border:1px solid rgba(56,189,248,0.26);border-radius:15px;padding:12px 13px;">
        <div style="font-size:10.5px;color:#7dd3fc;font-weight:700;text-transform:uppercase;">Success Rate</div>
        <div style="font-size:18px;font-weight:800;color:#fff;margin-top:4px;">${Number(s.successRatePct || 0)}%</div>
        <div style="font-size:11px;color:#94a3b8;margin-top:3px;">${Number(s.verifiedCount || 0)} / ${Number(s.totalRequests || 0)} checks</div>
      </div>
      <div style="background:rgba(245,158,11,0.09);border:1px solid rgba(245,158,11,0.24);border-radius:15px;padding:11px 13px;">
        <div style="font-size:10.5px;color:#fcd34d;font-weight:700;text-transform:uppercase;">Flagged / Issues</div>
        <div style="font-size:16px;font-weight:800;color:#fff;margin-top:3px;">${issueTotal}</div>
        <div style="font-size:11px;color:#94a3b8;margin-top:2px;">${Number(s.duplicateCount || 0)} dup · ${Number(s.mismatchCount || 0)} mismatch</div>
      </div>
      <div style="background:rgba(168,85,247,0.09);border:1px solid rgba(168,85,247,0.24);border-radius:15px;padding:11px 13px;">
        <div style="font-size:10.5px;color:#d8b4fe;font-weight:700;text-transform:uppercase;">Active Cashiers</div>
        <div style="font-size:16px;font-weight:800;color:#fff;margin-top:3px;">${Number(s.activeCashiersCount || 0)} / ${Number(s.totalCashiersCount || 0)}</div>
        <div style="font-size:11px;color:#94a3b8;margin-top:2px;">Active in window</div>
      </div>
    `;
  }

  // Provider breakdown
  const provWrap = document.getElementById('rep-providers-wrap');
  const provList = document.getElementById('rep-providers-list');
  const providers = Array.isArray(data.byProvider) ? data.byProvider : [];
  if (provWrap && provList) {
    if (providers.length === 0) {
      provWrap.style.display = 'none';
    } else {
      provWrap.style.display = 'block';
      provList.innerHTML = providers
        .map((p) => {
          const active = _reportState.provider === p.provider;
          return `
            <button onclick="toggleReportProvider('${escHtml(p.provider)}')" style="flex-shrink:0;text-align:left;padding:10px 12px;border-radius:12px;background:${active ? 'rgba(56,189,248,0.18)' : 'rgba(10,18,36,0.78)'};border:${active ? '1px solid rgba(56,189,248,0.55)' : '1px solid rgba(255,255,255,0.08)'};color:#fff;cursor:pointer;min-width:118px;">
              <div style="font-size:12px;font-weight:700;color:${active ? '#7dd3fc' : '#e2e8f0'};">${escHtml(p.label)}</div>
              <div style="font-size:13.5px;font-weight:800;margin-top:3px;">${fmtReportEtb(p.verifiedAmountEtb)} <span style="font-size:10px;color:#94a3b8;">ETB</span></div>
              <div style="font-size:11px;color:#94a3b8;margin-top:2px;">${p.verifiedCount} ok · ${p.totalRequests} total</div>
            </button>
          `;
        })
        .join('');
    }
  }

  // Per-cashier breakdown
  const cashiers = Array.isArray(data.cashiers) ? data.cashiers : [];
  const cashLabel = document.getElementById('rep-cashiers-label');
  const clearCashierBtn = document.getElementById('rep-clear-cashier-btn');
  const cashList = document.getElementById('rep-cashiers-list');
  if (cashLabel) cashLabel.textContent = `Per-Cashier Breakdown (${cashiers.length})`;
  if (clearCashierBtn) clearCashierBtn.style.display = _reportState.cashierId !== 'all' ? 'inline-block' : 'none';

  if (cashList) {
    if (cashiers.length === 0) {
      cashList.innerHTML = `<div class="card" style="padding:18px;text-align:center;color:var(--hint);font-size:13px;">No cashier activity found for this period.</div>`;
    } else {
      cashList.innerHTML = cashiers
        .map((c) => {
          const isSelected = _reportState.cashierId === c.cashierId;
          const issues =
            Number(c.duplicateCount || 0) +
            Number(c.mismatchCount || 0) +
            Number(c.unverifiableCount || 0) +
            Number(c.failedCount || 0);
          const barW = Math.min(100, Math.max(c.verifiedAmountEtb > 0 ? 4 : 0, Number(c.amountSharePct || 0)));
          const roleBg = c.role === 'OWNER' || c.role === 'MANAGER' ? 'rgba(168,85,247,0.2)' : 'rgba(56,189,248,0.16)';
          const roleColor = c.role === 'OWNER' || c.role === 'MANAGER' ? '#d8b4fe' : '#7dd3fc';
          const provChips = (c.byProvider || [])
            .slice(0, 3)
            .map((bp) => `<span style="padding:2px 7px;border-radius:999px;background:rgba(255,255,255,0.06);color:#cbd5e1;">${escHtml(bp.label)}: ${bp.verifiedCount}</span>`)
            .join('');

          return `
            <button onclick="selectReportCashier('${escHtml(c.cashierId)}')" style="width:100%;text-align:left;background:${isSelected ? 'rgba(16,185,129,0.15)' : 'rgba(10,18,36,0.78)'};border:${isSelected ? '1.5px solid rgba(16,185,129,0.55)' : '1px solid rgba(255,255,255,0.08)'};border-radius:16px;padding:13px 14px;color:#fff;cursor:pointer;margin-bottom:10px;display:block;">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div style="min-width:0;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong style="font-size:14.5px;color:#fff;">${escHtml(c.fullName)}</strong>
                    <span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:6px;background:${roleBg};color:${roleColor};">${escHtml(c.role)}</span>
                    ${!c.isActive && c.role !== 'API' ? '<span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:6px;background:rgba(239,68,68,0.16);color:#fca5a5;">Inactive</span>' : ''}
                  </div>
                  <div style="font-size:11.5px;color:#94a3b8;margin-top:3px;">${escHtml(c.branchName)} · Last active ${escHtml(fmtReportDateTime(c.lastActiveAt))}</div>
                </div>
                <div style="text-align:right;flex-shrink:0;">
                  <div style="font-size:14.5px;font-weight:800;color:#34d399;">${fmtReportEtb(c.verifiedAmountEtb)} <span style="font-size:10.5px;color:#94a3b8;">ETB</span></div>
                  <div style="font-size:11px;color:#94a3b8;margin-top:2px;">${c.verifiedCount} ok / ${c.totalRequests} (${c.successRatePct}%)</div>
                </div>
              </div>
              <div style="margin-top:8px;height:5px;border-radius:999px;background:rgba(255,255,255,0.07);overflow:hidden;">
                <div style="width:${barW}%;height:100%;border-radius:999px;background:${isSelected ? '#34d399' : 'linear-gradient(90deg,#10b981,#38bdf8)'};"></div>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px;font-size:11px;color:#cbd5e1;">
                <span style="color:#94a3b8;">${c.amountSharePct}% share</span>
                ${issues > 0 ? `<span style="color:#fbbf24;">· ${c.duplicateCount} dup · ${c.mismatchCount} mismatch · ${c.failedCount + c.unverifiableCount} fail</span>` : ''}
                ${provChips}
              </div>
            </button>
          `;
        })
        .join('');
    }
  }

  // Transactions feed
  const txs = Array.isArray(data.transactions) ? data.transactions : [];
  const selectedCashierObj =
    _reportState.cashierId !== 'all'
      ? cashiers.find((c) => c.cashierId === _reportState.cashierId)
      : null;
  const txLabel = document.getElementById('rep-txs-label');
  const clearFiltersBtn = document.getElementById('rep-clear-filters-btn');
  const txList = document.getElementById('rep-txs-list');

  if (txLabel) {
    txLabel.textContent = selectedCashierObj
      ? `${selectedCashierObj.fullName}'s Transactions (${data.transactionsTotalMatched || 0})`
      : `Transactions (${data.transactionsTotalMatched || 0})`;
  }
  if (clearFiltersBtn) {
    const hasFilter =
      _reportState.cashierId !== 'all' ||
      _reportState.provider !== 'ALL' ||
      _reportState.status !== 'ALL';
    clearFiltersBtn.style.display = hasFilter ? 'inline-block' : 'none';
  }

  if (txList) {
    if (txs.length === 0) {
      txList.innerHTML = `<div class="card" style="padding:18px;text-align:center;color:var(--hint);font-size:13px;">No transactions match your filters.</div>`;
    } else {
      txList.innerHTML = txs
        .map((tx) => {
          const badge = reportStatusBadge(tx.status);
          return `
            <div style="background:rgba(10,18,36,0.78);border:1px solid rgba(255,255,255,0.08);border-radius:14px;padding:12px 13px;margin-bottom:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <div style="display:flex;align-items:center;gap:7px;min-width:0;">
                  <span style="font-size:13.5px;font-weight:700;color:#fff;">${escHtml(tx.providerLabel)}</span>
                  <span style="font-size:10.5px;font-weight:700;padding:2px 7px;border-radius:999px;background:${badge.bg};color:${badge.color};">${escHtml(badge.label)}</span>
                </div>
                <div style="font-size:14px;font-weight:800;color:#fff;flex-shrink:0;">${fmtReportEtb(tx.amount)} ETB</div>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:5px;font-size:12px;color:#94a3b8;">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">👤 ${escHtml(tx.cashierName)} · ${escHtml(tx.branchName)}</span>
                <span style="flex-shrink:0;">${escHtml(fmtReportDateTime(tx.createdAt))}</span>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;font-size:11.5px;color:#64748b;">
                <span style="font-family:monospace;">Ref: ${escHtml(tx.txnReference)}</span>
                ${tx.payerName ? `<span>Payer: ${escHtml(tx.payerName)}</span>` : ''}
              </div>
              ${tx.mismatchReason && tx.status !== 'VERIFIED' ? `<div style="margin-top:5px;font-size:11.5px;color:#fbbf24;background:rgba(245,158,11,0.08);padding:5px 8px;border-radius:8px;">${escHtml(tx.mismatchReason)}</div>` : ''}
            </div>
          `;
        })
        .join('');
    }
  }
}
