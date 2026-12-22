import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, createUserWithEmailAndPassword } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getDatabase, ref, onValue, get, set, update, push, query, orderByChild, equalTo, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyBqLKqQvUGhLiM6qs2jGMEQlY-y-Dxqdqs",
  authDomain: "mall-onlin.firebaseapp.com",
  databaseURL: "https://mall-onlin-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "mall-onlin",
  storageBucket: "mall-onlin.firebasestorage.app",
  messagingSenderId: "935652380519",
  appId: "1:935652380519:web:1b947295815462c599e9c2"
};
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

/*
  ڕێکخستنی داتا لە Realtime Database:
  users/{uid}                       : {name,email,role,active,createdAt}
  stores/{storeId}                  : زانیاری گشتی دوکان (name,category,status,hasDiscount,discountPercent,assignedStaffId,ownerUid)
  storePrivate/{storeId}            : تەنها Admin (owner,phone,commissionPercent,firebase)
  products/{storeId}/{productId}    : هەموو کاڵاکان (pending/approved/rejected)
  publicProducts/{productId}        : کۆپیی کاڵا پەسەندکراوەکان بۆ مۆڵ (shop.html)
  sales/{storeId}/{saleId}          : فرۆشتنەکان
  featured                          : {topProducts:[], topStores:[]}
*/


let state = { staff: [], stores: [], products: [], orders: [], topProducts: [], topStores: [] };
let raw = { stores: [], priv: {}, pbs: {}, sbs: {}, obs: {}, categories: {} };   // obs = داواکاری بەپێی دوکان
let seenOrders = new Set();
let orderFilter = 'new';   // pbs/sbs = کاڵا و فرۆشتن بەپێی دوکان
let me = null;
let unsubs = [];
let storeSubs = {};
let activeRole = 'admin';
let activeTab = 'dashboard';
let approvalFilter = 'pending';
let currentReportId = null;
let pendingLoginError = '';

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function pImgs(p) {
  const a = Array.isArray(p.images) ? p.images : Object.values(p.images || {});
  const l = a.filter(Boolean);
  return l.length ? l : (p.image ? [p.image] : []);
}
function waNumber(phone) {
  let d = String(phone || '').replace(/[^0-9]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = '964' + d.slice(1);
  return d;
}
function genKey() {
  const a = new Uint8Array(18); crypto.getRandomValues(a);
  return Array.from(a, b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
}
function errText(err) {
  const map = {
    'auth/invalid-credential': 'ئیمەیڵ یان پاسوۆرد هەڵەیە',
    'auth/invalid-email': 'ئیمەیڵەکە دروست نییە',
    'auth/too-many-requests': 'هەوڵی زۆر دراوە، تکایە دواتر هەوڵبدەرەوە',
    'auth/email-already-in-use': 'ئەم ئیمەیڵە پێشتر بەکارهاتووە',
    'auth/weak-password': 'پاسوۆرد لانی کەم ٦ پیت/ژمارە بێت',
    'PERMISSION_DENIED': 'دەسەڵاتت نییە بۆ ئەم کارە',
    'permission-denied': 'دەسەڵاتت نییە بۆ ئەم کارە'
  };
  if (/permission[_ -]denied/i.test(err?.code || '') || /permission[_ -]denied/i.test(err?.message || '')) return map.PERMISSION_DENIED;
  return map[err?.code] || ('هەڵە: ' + (err?.code || err?.message || 'نەزانراو'));
}

// snapshot -> [{id, ...val}]
function toList(snap) {
  const out = [];
  snap.forEach(c => { out.push({ id: c.key, ...c.val() }); });
  return out;
}

// ---------- چوونەژوورەوە ----------
function showLogin() {
  document.getElementById('appShell').classList.add('hidden');
  document.getElementById('loginScreen').classList.remove('hidden');
  const el = document.getElementById('loginError');
  el.textContent = pendingLoginError; pendingLoginError = '';
}
function showApp() {
  document.getElementById('loginScreen').classList.add('hidden');
  document.getElementById('appShell').classList.remove('hidden');
}
async function doLogin(e) {
  e.preventDefault();
  const btn = document.getElementById('loginBtn');
  btn.disabled = true;
  document.getElementById('loginError').textContent = '';
  try {
    await signInWithEmailAndPassword(auth, document.getElementById('loginEmail').value.trim(), document.getElementById('loginPassword').value);
  } catch (err) { document.getElementById('loginError').textContent = errText(err); }
  btn.disabled = false;
}
function logout() { signOut(auth); }

function stopListening() {
  unsubs.forEach(u => u()); unsubs = [];
  Object.values(storeSubs).forEach(list => list.forEach(u => u())); storeSubs = {};
  raw = { stores: [], priv: {}, pbs: {}, sbs: {}, obs: {} };
  state = { staff: [], stores: [], products: [], orders: [], topProducts: [], topStores: [] };
  seenOrders = new Set();
}

function rebuild() {
  if (!me) return;
  const flat = by => Object.entries(by).flatMap(([sid, list]) => list.map(x => ({ ...x, storeId: sid })));
  const products = flat(raw.pbs);
  const sales = flat(raw.sbs);
  const stores = me.role === 'admin' ? raw.stores : raw.stores.filter(s => s.assignedStaffId === me.uid);
  state.orders = flat(raw.obs);
  // فرۆشتنی داواکارییەکانی کڕیار (هەڵوەشاوەکان حساب ناکرێن) + فرۆشتنە دەستییەکان
  const orderSales = state.orders.filter(o => o.status !== 'cancelled').flatMap(o => (o.items || []).map(i => ({
    item: i.name, qty: Number(i.qty) || 0, price: Number(i.unit) || 0,
    date: ymd(typeof o.createdAt === 'number' ? new Date(o.createdAt) : new Date()), storeId: o.storeId, fromOrder: true
  })));
  state.stores = stores.map(s => {
    const discounted = products.filter(p => p.storeId === s.id && p.status === 'approved' && Number(p.discountPrice) > 0 && Number(p.discountPrice) < Number(p.price));
    return { ...s, ...(raw.priv[s.id] || {}), approvedDiscountCount: discounted.length, hasDiscount: discounted.length >= 3,
      discountPercent: discounted.length >= 3 ? Math.max(...discounted.map(p => Math.round((1-Number(p.discountPrice)/Number(p.price))*100))) : 0,
      sales: [...sales, ...orderSales].filter(x => x.storeId === s.id) };
  });
  state.products = products;
  renderAll();
  const modal = document.getElementById('reportModal');
  if (currentReportId && !modal.classList.contains('hidden')) openReportModal(currentReportId);
}

// کارمەند: بۆ هەر دوکانێکی بەستراو بە خۆی، کاڵا و فرۆشتنەکانی بە جیا دەخوێنێتەوە
function syncStaffSubs() {
  const ids = new Set(raw.stores.filter(s => s.assignedStaffId === me.uid).map(s => s.id));
  for (const id of Object.keys(storeSubs)) {
    if (!ids.has(id)) { storeSubs[id].forEach(u => u()); delete storeSubs[id]; delete raw.pbs[id]; delete raw.sbs[id]; delete raw.obs[id]; }
  }
  for (const id of ids) {
    if (storeSubs[id]) continue;
    const onErr = err => { console.error(err); showToast(errText(err), 'error'); };
    storeSubs[id] = [
      onValue(ref(db, `products/${id}`), snap => { raw.pbs[id] = toList(snap); rebuild(); }, onErr),
      onValue(ref(db, `sales/${id}`), snap => { raw.sbs[id] = toList(snap); rebuild(); }, onErr),
      onValue(ref(db, `storeOrders/${id}`), snap => {
        const first = !(id in raw.obs);
        raw.obs[id] = toList(snap);
        noteOrders(raw.obs[id].map(o => ({ ...o, storeId: id })), first);
        rebuild();
      }, onErr)
    ];
  }
}

function startListening() {
  const isAdmin = me.role === 'admin';
  const sub = (r, fn) => unsubs.push(onValue(r, fn, err => { console.error(err); showToast(errText(err), 'error'); }));

  sub(ref(db, 'stores'), snap => { raw.stores = toList(snap); if (!isAdmin) syncStaffSubs(); rebuild(); });
  sub(ref(db, 'categories'), snap => { raw.categories = snap.val() || {}; renderCategories(); });
  sub(ref(db, 'featured'), snap => {
    const d = snap.val() || {};
    state.topProducts = Object.values(d.topProducts || {});
    state.topStores = Object.values(d.topStores || {});
    rebuild();
  });
  if (isAdmin) {
    sub(ref(db, 'products'), snap => { raw.pbs = {}; snap.forEach(s => { raw.pbs[s.key] = toList(s); }); rebuild(); });
    sub(ref(db, 'sales'), snap => { raw.sbs = {}; snap.forEach(s => { raw.sbs[s.key] = toList(s); }); rebuild(); });
    let firstOrders = true;
    sub(ref(db, 'storeOrders'), snap => {
      raw.obs = {}; snap.forEach(s => { raw.obs[s.key] = toList(s); });
      noteOrders(Object.entries(raw.obs).flatMap(([sid, l]) => l.map(o => ({ ...o, storeId: sid }))), firstOrders);
      firstOrders = false; rebuild();
    });
    sub(ref(db, 'storePrivate'), snap => { raw.priv = snap.val() || {}; rebuild(); });
    sub(query(ref(db, 'users'), orderByChild('role'), equalTo('staff')), snap => { state.staff = toList(snap); rebuild(); });
  } else {
    state.staff = [{ id: me.uid, name: me.name, active: true }];
  }
}

onAuthStateChanged(auth, async user => {
  stopListening(); me = null;
  if (!user) { showLogin(); return; }
  try {
    const snap = await get(ref(db, `users/${user.uid}`));
    const p = snap.exists() ? snap.val() : null;
    if (!p || p.active !== true || !['admin', 'staff'].includes(p.role)) {
      pendingLoginError = 'ئەم ئەکاونتە دەسەڵاتی چوونەژوورەوەی ئەم پەنەڵەی نییە';
      await signOut(auth); return;
    }
    me = { uid: user.uid, role: p.role, name: p.name || user.email };
    activeRole = me.role === 'admin' ? 'admin' : me.uid;
    activeTab = 'dashboard';
    showApp(); switchTab('dashboard');
    startListening(); renderAll();
  } catch (err) {
    pendingLoginError = errText(err);
    await signOut(auth);
  }
});


    function formatIQD(num) { return Number(Math.round(num || 0)).toLocaleString('en-US') + ' د.ع'; }
    // ---------- ماوەی ڕاپۆرت: ڕۆژانە / هەفتانە / مانگانە / هەموو ----------
    let periodType = 'day', periodAnchor = new Date();
    const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    function getRange() {
      const a = new Date(periodAnchor.getFullYear(), periodAnchor.getMonth(), periodAnchor.getDate());
      if (periodType === 'day') return [ymd(a), ymd(a)];
      if (periodType === 'week') { // هەفتە لە شەممەوە دەست پێدەکات
        const st = new Date(a); st.setDate(a.getDate() - ((a.getDay() + 1) % 7));
        const en = new Date(st); en.setDate(st.getDate() + 6); return [ymd(st), ymd(en)];
      }
      if (periodType === 'month') return [ymd(new Date(a.getFullYear(), a.getMonth(), 1)), ymd(new Date(a.getFullYear(), a.getMonth() + 1, 0))];
      return ['0000-00-00', '9999-99-99'];
    }
    function periodLabel() {
      const [f, t] = getRange();
      if (periodType === 'day') return f === ymd(new Date()) ? `ئەمڕۆ (${f})` : f;
      if (periodType === 'week') return `${f} ← ${t}`;
      if (periodType === 'month') return f.slice(0, 7);
      return 'هەموو کات';
    }
    function periodNoun() { return { day: 'ڕۆژ', week: 'هەفتە', month: 'مانگ', all: 'گشتی' }[periodType]; }
    function getStoreSales(store) { const [f, t] = getRange(); return (store.sales || []).filter(x => x.date >= f && x.date <= t); }
    function getStoreTotalSales(store) { return getStoreSales(store).reduce((sum, s) => sum + (s.qty * s.price), 0); }
    function getOwnerShare(store) { return getStoreTotalSales(store) - getStoreCommission(store); }
    function periodBarHtml() {
      const tabs = [['day', 'ڕۆژانە'], ['week', 'هەفتانە'], ['month', 'مانگانە'], ['all', 'هەموو']].map(([k, t]) =>
        `<button onclick="setPeriodType('${k}')" class="px-3 py-1.5 rounded-lg ${periodType === k ? 'bg-white shadow text-indigo-700' : 'text-slate-600 hover:text-slate-900'}">${t}</button>`).join('');
      const nb = 'px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700';
      const nav = periodType === 'all' ? '' : `
        <button onclick="shiftPeriod(-1)" class="${nb}">→ پێشوو</button>
        <input type="date" value="${ymd(periodAnchor)}" onchange="setPeriodDate(this.value)" class="px-2 py-1.5 rounded-lg border border-slate-300 text-xs" />
        <button onclick="shiftPeriod(1)" class="${nb}">دواتر ←</button>
        <button onclick="periodToday()" class="px-3 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-xs font-bold text-indigo-700">ئەمڕۆ</button>`;
      return `<div class="no-print bg-white rounded-2xl border border-slate-200/80 shadow-sm p-3 flex flex-wrap items-center gap-2">
        <div class="flex rounded-xl bg-slate-100 p-1 text-xs font-bold">${tabs}</div>${nav}
        <span class="mr-auto font-extrabold text-slate-800 text-sm">📅 ${periodLabel()}</span></div>`;
    }
    function renderPeriodBars() { const h = periodBarHtml(); document.querySelectorAll('.period-bar').forEach(el => { el.innerHTML = h; }); }
    function refreshPeriod() {
      renderAll();
      const modal = document.getElementById('reportModal');
      if (currentReportId && !modal.classList.contains('hidden')) openReportModal(currentReportId);
    }
    function setPeriodType(t) { periodType = t; refreshPeriod(); }
    function shiftPeriod(n) {
      const a = new Date(periodAnchor);
      if (periodType === 'day') a.setDate(a.getDate() + n);
      else if (periodType === 'week') a.setDate(a.getDate() + 7 * n);
      else if (periodType === 'month') { a.setDate(1); a.setMonth(a.getMonth() + n); }
      periodAnchor = a; refreshPeriod();
    }
    function setPeriodDate(v) { if (!v) return; const [y, m, d] = v.split('-').map(Number); periodAnchor = new Date(y, m - 1, d); refreshPeriod(); }
    function periodToday() { periodAnchor = new Date(); refreshPeriod(); }
    function getStoreCommission(store) { return (getStoreTotalSales(store) * Number(store.commissionPercent || 0)) / 100; }
    function getVisibleStores() { return activeRole === 'admin' ? state.stores : state.stores.filter(s => s.assignedStaffId === activeRole); }
    function getStaffName(id) { const st = state.staff.find(x => x.id === id); return st ? st.name : 'دیاری نەکراو'; }
    function getStoreName(id) { const st = state.stores.find(x => x.id === id); return st ? st.name : 'دوکانێکی نەناسراو'; }

    // ---------- داواکارییەکان ----------
    const ORDER_STATUS = {
      new: ['نوێ', 'bg-rose-100 text-rose-800'],
      ready: ['ئامادە کرا', 'bg-amber-100 text-amber-800'],
      shipped: ['بەڕێکەوت', 'bg-sky-100 text-sky-800'],
      cancelled: ['هەڵوەشێنرایەوە', 'bg-slate-200 text-slate-600']
    };
    function beep() {
      try {
        const ac = new (window.AudioContext || window.webkitAudioContext)();
        const o = ac.createOscillator(), g = ac.createGain();
        o.connect(g); g.connect(ac.destination); o.type = 'sine'; o.frequency.value = 880;
        g.gain.setValueAtTime(0.2, ac.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.5);
        o.start(); o.stop(ac.currentTime + 0.5);
      } catch (e) { /* دەنگ بلۆک کراوە */ }
    }
    // silent = یەکەم جار کە داتا دێت (داواکارییە کۆنەکان ئاگادارکردنەوەیان نابێت)
    function noteOrders(list, silent) {
      let fresh = 0;
      list.forEach(o => {
        const k = o.storeId + '/' + o.id;
        if (!seenOrders.has(k)) { seenOrders.add(k); if (!silent && o.status === 'new') fresh++; }
      });
      if (fresh) { showToast(`🛍️ ${fresh} داواکاری نوێ گەیشت!`, 'info'); beep(); }
    }
    function getVisibleOrders() {
      const ids = new Set(getVisibleStores().map(s => s.id));
      return state.orders.filter(o => ids.has(o.storeId)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    }
    function setOrderFilter(f) { orderFilter = f; renderOrders(); }
    function renderOrders() {
      const all = getVisibleOrders();
      const count = s => all.filter(o => o.status === s).length;
      document.getElementById('sidebarOrdersBadge').textContent = count('new');
      document.getElementById('ordersFilters').innerHTML = Object.entries(ORDER_STATUS).map(([k, [label]]) =>
        `<button onclick="setOrderFilter('${k}')" class="px-4 py-2 rounded-xl text-xs sm:text-sm ${orderFilter === k ? 'font-bold bg-indigo-600 text-white shadow-sm' : 'font-semibold bg-slate-100 text-slate-600 hover:bg-slate-200'}">${label} (${count(k)})</button>`).join('');
      const list = all.filter(o => o.status === orderFilter);
      const box = document.getElementById('ordersList');
      if (!list.length) { box.innerHTML = `<div class="col-span-full bg-white rounded-2xl border border-slate-200 p-10 text-center text-slate-400">هیچ داواکارییەک لەم بەشەدا نییە.</div>`; return; }
      box.innerHTML = list.map(o => {
        const [label, cls] = ORDER_STATUS[o.status] || ORDER_STATUS.new;
        const items = Object.values(o.items || {});
        const map = o.location ? `<a href="https://www.google.com/maps?q=${o.location.lat},${o.location.lng}" target="_blank" rel="noopener" class="inline-block mt-1 px-2.5 py-1 rounded-lg bg-sky-50 text-sky-700 text-xs font-bold">📍 بینینی شوێن لەسەر خەریتە</a>` : '';
        return `
        <div class="bg-white rounded-2xl border ${o.status === 'new' ? 'border-rose-300' : 'border-slate-200/80'} shadow-sm p-5 space-y-3">
          <div class="flex items-start justify-between gap-3">
            <div><h4 class="font-extrabold text-slate-900">🏪 ${esc(getStoreName(o.storeId))}</h4>
              <p class="text-[11px] text-slate-500">#<span dir="ltr">${esc(String(o.orderId || o.id).slice(-6).toUpperCase())}</span> • ${o.createdAt ? new Date(o.createdAt).toLocaleString('en-GB') : ''}</p></div>
            <span class="px-2.5 py-1 rounded-full text-[11px] font-bold ${cls}">${label}</span>
          </div>
          <div class="bg-slate-50 rounded-xl p-3 border border-slate-100 text-sm space-y-1">
            <p>👤 <strong>${esc(o.name)}</strong></p>
            <p>📞 <a href="tel:${esc(o.phone)}" dir="ltr" class="font-semibold text-indigo-700">${esc(o.phone)}</a>
              <a href="https://wa.me/${waNumber(o.phone)}" target="_blank" rel="noopener" class="mr-2 text-xs font-bold text-emerald-700">واتسئاپ</a></p>
            ${o.address ? `<p>🏠 ${esc(o.address)}</p>` : ''}${map}
          </div>
          <div class="text-sm divide-y divide-slate-100">
            ${items.map(i => `<div class="flex justify-between py-1.5"><span class="font-semibold">${esc(i.name)} × ${i.qty}</span><span>${formatIQD(i.qty * i.unit)}</span></div>`).join('')}
            <div class="flex justify-between py-1.5 font-extrabold text-emerald-700"><span>کۆی کاڵاکانی ئەم دوکانە</span><span>${formatIQD(o.subtotal)}</span></div>
          </div>
          <p class="text-[11px] text-slate-400 pt-1">دۆخی داواکارییەکە تەنها لەلایەن فرۆشیارەوە دەگۆڕدرێت.</p>
        </div>`;
      }).join('');
    }
    function showToast(msg, type = 'success') {
      const container = document.getElementById('toastContainer');
      const colors = { success: 'bg-emerald-600 text-white', error: 'bg-rose-600 text-white', info: 'bg-slate-800 text-white', warning: 'bg-amber-500 text-slate-900' };
      const el = document.createElement('div');
      el.className = `pointer-events-auto px-4 py-3 rounded-2xl shadow-lg text-xs sm:text-sm font-semibold flex items-center gap-2 ${colors[type] || colors.info} transition-all duration-300`;
      const ic = document.createElement('span'); ic.textContent = 'ℹ️'; const tx = document.createElement('span'); tx.textContent = msg; el.append(ic, tx);
      container.appendChild(el);
      setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, 3000);
    }

    function toggleSidebar(open) {
      document.getElementById('sidebar').classList.toggle('translate-x-full', !open);
      document.getElementById('sidebarBackdrop').classList.toggle('hidden', !open);
    }

    function switchTab(tabId) {
      const adminOnlyTabs = ['stores', 'categories', 'reports', 'featured', 'staff'];
      if (activeRole !== 'admin' && adminOnlyTabs.includes(tabId)) { showToast('ئەم بەشە تەنها بۆ بەڕێوەبەری گشتییە (Admin)', 'warning'); return; }
      activeTab = tabId;
      document.querySelectorAll('.tab-pane').forEach(el => el.classList.remove('active'));
      const target = document.getElementById(`tab-${tabId}`);
      if (target) target.classList.add('active');
      document.querySelectorAll('.nav-btn').forEach(btn => {
        if (btn.dataset.tab === tabId) { btn.classList.add('bg-indigo-600', 'text-white', 'shadow-md'); btn.classList.remove('text-slate-300', 'hover:bg-slate-800', 'hover:text-white'); }
        else { btn.classList.remove('bg-indigo-600', 'text-white', 'shadow-md'); btn.classList.add('text-slate-300', 'hover:bg-slate-800', 'hover:text-white'); }
      });
      const titles = {
        dashboard: ['داشبۆردی گشتی', 'پوختەی فرۆشتن، پشکی بەڕێوەبەر و چالاکییەکانی مۆڵی ئۆنڵاین'],
        categories: ['بەڕێوەبردنی کەتەگۆرییەکان', 'کەتەگۆری سەرەکی و ژێرکەتەگۆری لە Firebase'],
        stores: ['بەڕێوەبردنی دوکانەکان', 'زیادکردن و دەستکاریکردنی دوکان، نیسبەت (%)، و کۆنسۆڵی جیای Firebase'],
        orders: ['داواکارییەکان', 'تەنها بینین: داواکارییەکانی کڕیار و دۆخەکەیان (فرۆشیار دۆخەکە دەگۆڕێت)'],
        approvals: ['پەسەندکردنی کاڵاکان', 'پشکنینی وێنە و تەواوی وردەکارییەکانی کاڵای فرۆشیار پێش بڵاوبوونەوە'],
        reports: ['ڕاپۆرتی فرۆشتن', 'ڕاپۆرتی دارایی و پشکی بەڕێوەبەر بۆ هەموو دوکانەکان'],
        featured: ['٥ پڕفرۆشترین و داشکاندنەکان', 'دیاریکردنی ٥ پڕفرۆشترین کاڵا و ٥ دوکانی داشکێندراو'],
        staff: ['کارمەندەکان و دەسەڵاتەکان', 'دابەشکردنی دوکانەکان بەسەر ٤ کارمەندەکەدا']
      };
      document.getElementById('pageTitle').textContent = titles[tabId][0];
      document.getElementById('pageSubtitle').textContent = titles[tabId][1];
      toggleSidebar(false);
    }

    function renderRoleDropdown() {
      const select = document.getElementById('roleSimulator');
      select.innerHTML = `<option value="admin">بەڕێوەبەری گشتی (Admin)</option>` + state.staff.map(st => `<option value="${st.id}">${esc(st.name)}</option>`).join('');
      select.value = activeRole;
      const isAdmin = activeRole === 'admin';
      document.getElementById('rbacNoticeBanner').classList.toggle('hidden', isAdmin || !me || me.role !== 'admin');
      document.getElementById('simulatorBox').classList.toggle('hidden', !me || me.role !== 'admin');
      if (isAdmin) {
        document.getElementById('sidebarRoleName').textContent = 'بەڕێوەبەری گشتی (Admin)';
        document.getElementById('sidebarRoleAvatar').textContent = 'ب';
      } else {
        const stName = getStaffName(activeRole);
        document.getElementById('rbacStaffName').textContent = stName;
        document.getElementById('sidebarRoleName').textContent = stName;
        document.getElementById('sidebarRoleAvatar').textContent = stName.slice(-1);
      }
      document.querySelectorAll('.admin-only').forEach(el => { el.style.display = isAdmin ? '' : 'none'; });
      document.getElementById('kpiGrid').className = isAdmin ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4' : 'grid grid-cols-1 sm:grid-cols-3 gap-4';
    }

    function changeActiveRole(role) {
      activeRole = role;
      if (role !== 'admin' && !['dashboard', 'approvals', 'orders'].includes(activeTab)) switchTab('dashboard');
      renderAll();
      showToast(role === 'admin' ? 'گەڕایتەوە سەر دەسەڵاتی Admin' : `بینین وەک: ${getStaffName(role)}`, 'info');
    }

    function renderDashboard() {
      const visibleStores = getVisibleStores();
      const visibleIds = new Set(visibleStores.map(s => s.id));
      const totalSales = visibleStores.reduce((sum, s) => sum + getStoreTotalSales(s), 0);
      const totalCommission = visibleStores.reduce((sum, s) => sum + getStoreCommission(s), 0);
      const discountCount = visibleStores.filter(s => s.hasDiscount).length;
      const pendingCount = state.products.filter(p => p.status === 'pending' && visibleIds.has(p.storeId)).length;
      document.getElementById('kpiTotalSales').textContent = formatIQD(totalSales);
      document.getElementById('kpiSalesLabel').textContent = `فرۆشتنی ${periodNoun()}`;
      document.getElementById('kpiSalesSub').textContent = periodLabel();
      document.getElementById('kpiCommissionSub').textContent = `پشکی دوکانداران: ${formatIQD(totalSales - totalCommission)}`;
      renderDailyBreakdown(visibleStores);
      document.getElementById('kpiTotalCommission').textContent = formatIQD(totalCommission);
      document.getElementById('kpiTotalStores').textContent = visibleStores.length;
      document.getElementById('kpiStoresLabel').textContent = activeRole === 'admin' ? 'ژمارەی دوکانەکان' : 'دوکانە دیاریکراوەکانم';
      document.getElementById('kpiDiscountStoresText').textContent = `${discountCount} دوکان داشکاندنیان هەیە`;
      document.getElementById('kpiPendingApprovals').textContent = pendingCount;
      document.getElementById('sidebarPendingBadge').textContent = pendingCount;
      document.getElementById('kpiStaffCount').textContent = state.staff.length;
      document.getElementById('firebaseCountBadge').textContent = `${state.stores.length} پڕۆژە`;
      const tbody = document.getElementById('dashboardSalesTableBody');
      if (!visibleStores.length) { tbody.innerHTML = `<tr><td colspan="4" class="text-center py-8 text-slate-400">هیچ دوکانێک بەم کارمەندەوە نەبەستراوەتەوە.</td></tr>`; return; }
      tbody.innerHTML = visibleStores.map(s => `
        <tr class="hover:bg-slate-50/80 transition-colors">
          <td class="px-4 py-3.5"><p class="font-bold text-slate-900">${esc(s.name)}</p><p class="text-[11px] text-slate-500">${esc(s.owner)}</p></td>
          <td class="px-4 py-3.5"><span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-700">${esc(s.category)}</span></td>
          <td class="px-4 py-3.5"><p class="font-extrabold text-slate-900">${formatIQD(getStoreTotalSales(s))}</p>
            ${activeRole === 'admin' ? `<p class="text-[11px] font-bold text-indigo-700 bg-indigo-50 inline-block px-2 py-0.5 rounded-md mt-1">پشکی من (${s.commissionPercent}%): ${formatIQD(getStoreCommission(s))}</p>
            <p class="text-[11px] font-bold text-emerald-700 bg-emerald-50 inline-block px-2 py-0.5 rounded-md mt-1 mr-1">پشکی دوکاندار: ${formatIQD(getOwnerShare(s))}</p>` : ''}</td>
          <td class="px-4 py-3.5 text-center"><button onclick="openReportModal('${s.id}')" class="px-3 py-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 text-xs font-bold">🧾 ڕاپۆرت</button></td>
        </tr>`).join('');
    }

    function renderDailyBreakdown(visibleStores) {
      const card = document.getElementById('dailyBreakdownCard'); if (!card) return;
      card.classList.toggle('hidden', periodType === 'day');
      if (periodType === 'day') return;
      const days = {};
      visibleStores.forEach(s => getStoreSales(s).forEach(x => {
        const d = days[x.date] = days[x.date] || { sales: 0, comm: 0, n: 0 };
        const amt = x.qty * x.price; d.sales += amt; d.n++; d.comm += amt * Number(s.commissionPercent || 0) / 100;
      }));
      const isAdmin = activeRole === 'admin';
      const rows = Object.keys(days).sort().reverse().slice(0, 62);
      document.getElementById('dailyBreakdownBody').innerHTML = rows.length ? rows.map(k => `
        <tr class="hover:bg-slate-50"><td class="px-4 py-3 font-bold text-slate-800" dir="ltr">${k}</td>
          <td class="px-4 py-3 text-slate-600">${days[k].n}</td>
          <td class="px-4 py-3 font-extrabold text-slate-900">${formatIQD(days[k].sales)}</td>
          ${isAdmin ? `<td class="px-4 py-3 font-bold text-indigo-700">${formatIQD(days[k].comm)}</td><td class="px-4 py-3 font-bold text-emerald-700">${formatIQD(days[k].sales - days[k].comm)}</td>` : ''}</tr>`).join('')
        : `<tr><td colspan="5" class="text-center py-6 text-slate-400">لەم ماوەیەدا هیچ فرۆشتنێک نییە.</td></tr>`;
    }

    function populateStoreFilters() {
      const catFilter = document.getElementById('storeCategoryFilter');
      const cur = catFilter.value || 'all';
      catFilter.innerHTML = `<option value="all">هەموو کاتەگۆرییەکان</option>` + categoryNames().map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      catFilter.value = cur;
      const sc = document.getElementById('storeCategory'); const scv = sc.value;
      sc.innerHTML = categoryNames().map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join(''); if (scv) sc.value = scv;
    }

    function renderStores() {
      const q = (document.getElementById('storeSearchInput').value || '').toLowerCase();
      const cat = document.getElementById('storeCategoryFilter').value;
      const list = state.stores.filter(s => (cat === 'all' || s.category === cat) && (s.name.toLowerCase().includes(q) || (s.firebase?.projectId || '').toLowerCase().includes(q)));
      document.getElementById('storesTableBody').innerHTML = list.map(s => `
        <tr class="hover:bg-slate-50/80 transition-colors">
          <td class="px-4 py-3.5"><p class="font-bold text-slate-900 flex items-center gap-2"><span>${esc(s.name)}</span>
            <span class="px-1.5 py-0.5 text-[10px] rounded-full ${s.status === 'active' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}">${s.status === 'active' ? 'چالاک' : 'ڕاگیراو'}</span></p>
            <p class="text-xs text-slate-500">${esc(s.owner)} • <span dir="ltr">${esc(s.phone)}</span></p></td>
          <td class="px-4 py-3.5"><span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700">${esc(s.category)}</span></td>
          <td class="px-4 py-3.5 font-extrabold text-indigo-700">${s.commissionPercent}%</td>
          <td class="px-4 py-3.5 text-xs font-semibold text-slate-700">${esc(getStaffName(s.assignedStaffId))}</td>
          <td class="px-4 py-3.5"><span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-[11px] font-mono">🗄️ ${esc(s.firebase?.projectId || '-')}</span></td>
          <td class="px-4 py-3.5"><p class="font-bold text-slate-900 whitespace-nowrap">${formatIQD(getStoreTotalSales(s))}</p>
            <p class="text-[11px] font-bold text-indigo-700 bg-indigo-50 inline-block px-2 py-0.5 rounded-md mt-1 whitespace-nowrap">پشکی من (${s.commissionPercent}%): ${formatIQD(getStoreCommission(s))}</p>
            <p class="text-[11px] font-bold text-emerald-700 bg-emerald-50 inline-block px-2 py-0.5 rounded-md mt-1 whitespace-nowrap">پشکی دوکاندار: ${formatIQD(getOwnerShare(s))}</p></td>
          <td class="px-4 py-3.5"><div class="flex items-center justify-center gap-1.5">
            <button onclick="openStoreSubs('${s.id}')" title="ژێرکەتەگۆرییەکان" class="p-2 rounded-lg bg-amber-50 text-amber-700 hover:bg-amber-100">📂</button>
<button onclick="openSellerLink('${s.id}')" title="لینک و QR ی فرۆشیار" class="p-2 rounded-lg bg-sky-50 text-sky-700 hover:bg-sky-100">🔗</button>
            <button onclick="openReportModal('${s.id}')" title="ڕاپۆرت و واتسئاپ" class="p-2 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100">🧾</button>
            <button onclick="editStore('${s.id}')" title="دەستکاری" class="p-2 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100">✏️</button>
            <button onclick="deleteStore('${s.id}')" title="سڕینەوە" class="p-2 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100">🗑️</button></div></td>
        </tr>`).join('');
    }


    // ژێرکەتەگۆرییەکانی هەر دوکانێک جیان: stores/{id}/subcategories
    let subsStoreId = null;
    function renderStoreSubs() {
      const s = state.stores.find(x => x.id === subsStoreId); if (!s) return;
      document.getElementById('subsStoreName').textContent = s.name;
      document.getElementById('subsList').innerHTML = Object.entries(s.subcategories || {}).map(([k, n]) => `<li class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-slate-200"><span>${esc(n)}</span><button onclick="deleteStoreSub('${k}')" class="text-rose-600 text-xs font-bold">سڕینەوە</button></li>`).join('') || '<li class="text-slate-500 text-sm">هیچ ژێرکەتەگۆرییەک نییە. یەکەم دانە زیاد بکە.</li>';
    }
    function openStoreSubs(id) { subsStoreId = id; renderStoreSubs(); showModal('subsModal'); }
    function closeStoreSubs() { hideModal('subsModal'); }
    async function addStoreSub(e) {
      e.preventDefault();
      const inp = document.getElementById('subsInput'), name = inp.value.trim(); if (!name) return;
      try { await set(push(ref(db, `stores/${subsStoreId}/subcategories`)), name); inp.value = ''; renderStoreSubs(); }
      catch (err) { showToast(errText(err), 'error'); }
    }
    async function deleteStoreSub(k) {
      if (!confirm('ژێرکەتەگۆری بسڕدرێتەوە؟')) return;
      try { await set(ref(db, `stores/${subsStoreId}/subcategories/${k}`), null); renderStoreSubs(); }
      catch (err) { showToast(errText(err), 'error'); }
    }
    function categoryNames() { return Object.values(raw.categories || {}).map(c => c.name).filter(Boolean); }
    function renderCategories() {
      const box = document.getElementById('categoriesAdminList');
      if (box) box.innerHTML = Object.entries(raw.categories || {}).map(([id,c]) => `<div class="rounded-xl border border-slate-200 p-3 space-y-2"><div class="flex items-center justify-between gap-2"><strong>${esc(c.name || '')}</strong><div class="flex gap-1"><button onclick="editMainCategory('${id}')" class="px-2 py-1 rounded bg-indigo-50 text-indigo-700 text-xs">دەستکاری</button><button onclick="deleteMainCategory('${id}')" class="px-2 py-1 rounded bg-rose-50 text-rose-700 text-xs">سڕینەوە</button></div></div></div>`).join('') || '<p class="text-sm text-slate-400">کەتەگۆرییەک نییە.</p>';
      const names = categoryNames();
      ['storeCategory','storeCategoryFilter'].forEach(id => { const el=document.getElementById(id); if(!el)return; const val=el.value; el.innerHTML=(id==='storeCategoryFilter'?'<option value="all">هەموو کاتەگۆرییەکان</option>':'')+names.map(n=>`<option value="${esc(n)}">${esc(n)}</option>`).join(''); if(names.includes(val))el.value=val; });
    }
    async function saveMainCategory() { const name=prompt('ناوی کەتەگۆری سەرەکی:'); if(!name?.trim())return; await set(ref(db,'categories/'+push(ref(db,'categories')).key),{name:name.trim(),subcategories:{}}); }
    async function editMainCategory(id) { const name=prompt('ناوی نوێ:',raw.categories[id]?.name||''); if(name?.trim())await update(ref(db,'categories/'+id),{name:name.trim()}); }
    async function deleteMainCategory(id) { if(!confirm('کەتەگۆری و ژێرکەتەگۆرییەکانی بسڕدرێنەوە؟'))return; await set(ref(db,'categories/'+id),null); }
    async function addSubCategory(id) { const name=prompt('ناوی ژێرکەتەگۆری:'); if(name?.trim())await set(ref(db,'categories/'+id+'/subcategories/'+push(ref(db,'categories/'+id+'/subcategories')).key),name.trim()); }
    async function editSubCategory(id,sid) { const old=raw.categories[id]?.subcategories?.[sid]; const name=prompt('ناوی نوێ:',typeof old==='string'?old:old?.name||''); if(name?.trim())await set(ref(db,'categories/'+id+'/subcategories/'+sid),name.trim()); }
    async function deleteSubCategory(id,sid) { if(confirm('ژێرکەتەگۆری بسڕدرێتەوە؟'))await set(ref(db,'categories/'+id+'/subcategories/'+sid),null); }

    function populateStaffSelect(selectedId) {
      const sel = document.getElementById('storeAssignedStaff');
      sel.innerHTML = state.staff.map(st => `<option value="${st.id}">${esc(st.name)}</option>`).join('');
      if (selectedId) sel.value = selectedId;
    }
    function showModal(id) { const m = document.getElementById(id); m.classList.remove('hidden'); m.classList.add('flex'); }
    function hideModal(id) { const m = document.getElementById(id); m.classList.add('hidden'); m.classList.remove('flex'); }

    function openAddStoreModal() {
      document.getElementById('storeModalTitle').textContent = 'زیادکردنی دوکانی نوێ';
      document.getElementById('storeForm').reset();
      document.getElementById('editStoreId').value = '';
      document.getElementById('storeCommission').value = 5;
      populateStaffSelect(state.staff[0]?.id);
      document.getElementById('fbProjectId').value = '';
      showModal('storeModal');
    }
    function editStore(id) {
      const s = state.stores.find(x => x.id === id); if (!s) return;
      document.getElementById('storeModalTitle').textContent = 'دەستکاریکردنی دوکان و نیسبەت';
      document.getElementById('editStoreId').value = s.id;
      document.getElementById('storeName').value = s.name;
      document.getElementById('storeCategory').value = s.category;
      document.getElementById('storeOwner').value = s.owner;
      document.getElementById('storePhone').value = s.phone;
      document.getElementById('storeStatus').value = s.status || 'active';
      document.getElementById('storeCommission').value = s.commissionPercent ?? 5;
      populateStaffSelect(s.assignedStaffId);
      document.getElementById('fbProjectId').value = s.firebase?.projectId || '';
      document.getElementById('fbConsoleUrl').value = s.firebase?.consoleUrl || '';
      showModal('storeModal');
    }
    function closeStoreModal() { hideModal('storeModal'); }

    async function saveStore(e) {
      e.preventDefault();
      const id = document.getElementById('editStoreId').value;
      const pub = {
        name: document.getElementById('storeName').value.trim(),
        category: document.getElementById('storeCategory').value,
        status: document.getElementById('storeStatus').value,
        assignedStaffId: document.getElementById('storeAssignedStaff').value || ''
      };
      const priv = {
        owner: document.getElementById('storeOwner').value.trim(),
        phone: document.getElementById('storePhone').value.trim(),
        commissionPercent: Number(document.getElementById('storeCommission').value || 0),
        firebase: { projectId: document.getElementById('fbProjectId').value.trim(), consoleUrl: document.getElementById('fbConsoleUrl').value.trim() }
      };
      try {
        const sid = id || push(ref(db, 'stores')).key;
        const u = {};
        if (id) Object.entries(pub).forEach(([k, v]) => { u[`stores/${sid}/${k}`] = v; });
        else u[`stores/${sid}`] = { ...pub, ownerUid: '', createdAt: serverTimestamp() };
        // بە child path دەنووسرێت بۆ ئەوەی sellerKey ی پێشوو نەسڕێتەوە
        Object.entries(priv).forEach(([k, v]) => { u[`storePrivate/${sid}/${k}`] = v; });
        if (!id || !raw.priv[sid]?.sellerKey) u[`storePrivate/${sid}/sellerKey`] = genKey();
        await update(ref(db), u);   // نووسینی یەکجار (atomic)
        showToast(id ? 'زانیارییەکانی دوکان و نیسبەت نوێ کرایەوە' : 'دوکانی نوێ بە سەرکەوتوویی زیاد کرا');
        closeStoreModal();
        if (!id) openSellerLink(sid);   // دوکانی نوێ: هەردوو لینکەکە ڕاستەوخۆ پیشان بدە
      } catch (err) { showToast(errText(err), 'error'); }
    }
    async function saveFeatured(topProducts, topStores) {
      try { await set(ref(db, 'featured'), { topProducts, topStores }); }
      catch (err) { showToast(errText(err), 'error'); }
    }
    async function deleteStore(id) {
      const s = state.stores.find(x => x.id === id); if (!s) return;
      if (!confirm(`دڵنیایت دەتەوێت دوکانی «${s.name}» لەگەڵ هەموو کاڵا و فرۆشتنەکانی بسڕیتەوە؟ ئەم کارە ناگەڕێتەوە.`)) return;
      try {
        const prods = raw.pbs[id] || [];
        const u = {};
        u[`stores/${id}`] = null; u[`storePrivate/${id}`] = null; u[`products/${id}`] = null; u[`sales/${id}`] = null;
        prods.filter(p => p.status === 'approved').forEach(p => { u[`publicProducts/${p.id}`] = null; u[`productImages/${p.id}`] = null; });
        const ids = new Set(prods.map(p => p.id));
        const tp = state.topProducts.filter(x => !ids.has(x));
        const ts = state.topStores.filter(x => x !== id);
        if (tp.length !== state.topProducts.length) u['featured/topProducts'] = tp.length ? tp : null;
        if (ts.length !== state.topStores.length) u['featured/topStores'] = ts.length ? ts : null;
        await update(ref(db), u);
        showToast('دوکانەکە سڕایەوە', 'error');
      } catch (err) { showToast(errText(err), 'error'); }
    }

    // ---------- لینک و QR ی فرۆشیار ----------
    let sellerLinkStoreId = null;
    function sellerUrl(s) {
      const u = new URL('seller.html', location.href);
      u.search = ''; u.hash = '';
      u.searchParams.set('s', s.id); u.searchParams.set('k', s.sellerKey);
      return u.toString();
    }
    // لینکی کڕیار: هیچ کلیلێکی نهێنی تێدا نییە، بۆیە بڵاوکردنەوەی سەلامەتە
    function shopUrl(s) {
      const u = new URL('shop.html', location.href);
      u.search = ''; u.hash = '';
      u.searchParams.set('store', s.id);
      return u.toString();
    }
    function renderShopLink(s) {
      const url = shopUrl(s);
      document.getElementById('shopLinkInput').value = url;
      document.getElementById('shopLinkOpen').href = url;
      const box = document.getElementById('shopQrBox'); box.innerHTML = '';
      if (window.QRCode) new QRCode(box, { text: url, width: 600, height: 600, correctLevel: QRCode.CorrectLevel.M });
      else box.textContent = 'QR نەتوانرا بار بکرێت (ئینتەرنێتت بپشکنە)';
    }
    async function copyShopLink() {
      const inp = document.getElementById('shopLinkInput');
      try { await navigator.clipboard.writeText(inp.value); }
      catch { inp.select(); document.execCommand('copy'); }
      showToast('لینکەکە کۆپی کرا', 'info');
    }
    function downloadShopQR() {
      const s = state.stores.find(x => x.id === sellerLinkStoreId);
      const c = document.querySelector('#shopQrBox canvas'); if (!s || !c) return;
      const out = document.createElement('canvas'); out.width = out.height = c.width + 80;
      const g = out.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, out.width, out.height); g.drawImage(c, 40, 40);
      const a = document.createElement('a');
      a.href = out.toDataURL('image/png'); a.download = `QR-${s.name}.png`; a.click();
    }
    function renderSellerLink() {
      const s = state.stores.find(x => x.id === sellerLinkStoreId); if (!s || !s.sellerKey) return;
      const url = sellerUrl(s);
      document.getElementById('sellerLinkStoreName').textContent = s.name;
      renderShopLink(s);
      document.getElementById('sellerLinkInput').value = url;
      document.getElementById('sellerLinkOpen').href = url;
      const msg = `سڵاو، ئەمە لینکی پەنەڵی دوکانی «${s.name}» ـە بۆ بڵاوکردنەوەی کاڵاکانت لە مۆڵی ئۆنڵاین:\n${url}`;
      document.getElementById('sellerLinkWa').href = `https://wa.me/${waNumber(s.phone)}?text=${encodeURIComponent(msg)}`;
      const box = document.getElementById('sellerQrBox'); box.innerHTML = '';
      if (window.QRCode) new QRCode(box, { text: url, width: 240, height: 240, correctLevel: QRCode.CorrectLevel.M });
      else box.textContent = 'QR نەتوانرا بار بکرێت (ئینتەرنێتت بپشکنە)';
    }
    async function openSellerLink(id) {
      const s = state.stores.find(x => x.id === id); if (!s) return;
      sellerLinkStoreId = id;
      try {
        if (!s.sellerKey) await update(ref(db, `storePrivate/${id}`), { sellerKey: genKey() }); // دوکانی کۆن
        renderSellerLink(); showModal('sellerLinkModal');
      } catch (err) { showToast(errText(err), 'error'); }
    }
    function closeSellerLink() { sellerLinkStoreId = null; hideModal('sellerLinkModal'); }
    async function copySellerLink() {
      const inp = document.getElementById('sellerLinkInput');
      try { await navigator.clipboard.writeText(inp.value); }
      catch { inp.select(); document.execCommand('copy'); }
      showToast('لینکەکە کۆپی کرا', 'info');
    }
    async function regenSellerKey() {
      const s = state.stores.find(x => x.id === sellerLinkStoreId); if (!s) return;
      if (!confirm('لینکی کۆن ناکار دەبێت و فرۆشیار پێویستی بە لینکی نوێ دەبێت. بەردەوام بیت؟')) return;
      try {
        await update(ref(db), { [`storePrivate/${s.id}/sellerKey`]: genKey(), [`sellerAccess/${s.id}`]: null });
        renderSellerLink(); showToast('لینکی نوێ دروست کرا');
      } catch (err) { showToast(errText(err), 'error'); }
    }
    function printSellerQR(forShop) {
      const s = state.stores.find(x => x.id === sellerLinkStoreId); if (!s) return;
      const c = document.querySelector(forShop ? '#shopQrBox canvas' : '#sellerQrBox canvas'); if (!c) return;
      const w = window.open('', '_blank'); if (!w) { showToast('پەنجەرەی نوێ بلۆک کرا', 'warning'); return; }
      w.document.write(`<html dir="rtl"><head><meta charset="utf-8"><title>QR</title><style>body{font-family:Tahoma,sans-serif;text-align:center;padding:40px}img{width:280px;height:280px}p{margin:10px}</style></head><body><h2>${esc(s.name)}</h2><p>${forShop ? 'سکان بکە و کاڵاکانی دوکانەکەمان ببینە' : 'QR کۆدەکە سکان بکە بۆ بڵاوکردنەوەی کاڵاکانت لە مۆڵی ئۆنڵاین'}</p><img src="${c.toDataURL('image/png')}"><script>onload=function(){print()}<\/script></body></html>`);
      w.document.close();
    }

    function setApprovalFilter(filter) {
      approvalFilter = filter;
      document.querySelectorAll('.approval-filter-btn').forEach(btn => {
        btn.className = btn.dataset.filter === filter
          ? 'approval-filter-btn px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-indigo-600 text-white shadow-sm'
          : 'approval-filter-btn px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-slate-100 text-slate-600 hover:bg-slate-200';
      });
      renderApprovals();
    }

    const PLACEHOLDER_IMG = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#e2e8f0"/><text x="400" y="260" font-size="40" text-anchor="middle" fill="#64748b" font-family="sans-serif">Product Image</text></svg>');

    function renderApprovals() {
      const ids = new Set(getVisibleStores().map(s => s.id));
      const vp = state.products.filter(p => ids.has(p.storeId));
      document.getElementById('countPending').textContent = vp.filter(p => p.status === 'pending').length;
      document.getElementById('countApproved').textContent = vp.filter(p => p.status === 'approved').length;
      document.getElementById('countRejected').textContent = vp.filter(p => p.status === 'rejected').length;
      const filtered = vp.filter(p => p.status === approvalFilter);
      const grid = document.getElementById('approvalsGrid');
      if (!filtered.length) { grid.innerHTML = `<div class="col-span-full bg-white rounded-2xl border border-slate-200 p-10 text-center text-slate-400">هیچ کاڵایەک لەم بەشەدا نییە.</div>`; return; }
      const badge = {
        pending: '<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800">چاوەڕوانی پەسەندکردن</span>',
        approved: '<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800">پەسەندکراو</span>',
        rejected: '<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800">ڕەتکراوەتەوە</span>'
      };
      grid.innerHTML = filtered.map(p => `
        <div class="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden flex flex-col">
          <div class="relative h-60 bg-slate-100 cursor-pointer group overflow-hidden" onclick="openLightbox('${p.id}')">
            <img src="${esc(p.image)}" alt="${esc(p.name)}" onerror="this.onerror=null;this.src=PLACEHOLDER_IMG" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
            <div class="absolute top-3 right-3">${badge[p.status]}</div>
            <div class="absolute top-3 left-3 bg-slate-900/75 text-white text-[11px] font-semibold px-2.5 py-1 rounded-lg">${esc(p.category)}</div>
            ${pImgs(p).length > 1 ? `<div class="absolute bottom-3 left-3 bg-slate-900/75 text-white text-[11px] font-semibold px-2.5 py-1 rounded-lg">🖼️ ${pImgs(p).length} وێنە</div>` : ''}
          </div>
          <div class="p-5 flex-1 flex flex-col gap-3">
            ${pImgs(p).length > 1 ? `<div class="flex gap-1.5 overflow-x-auto pb-1">${pImgs(p).map((u, i) => `<img src="${esc(u)}" alt="" onclick="openLightbox('${p.id}', ${i})" onerror="this.onerror=null;this.src=PLACEHOLDER_IMG" class="w-14 h-14 rounded-lg object-cover border border-slate-200 cursor-pointer shrink-0" />`).join('')}</div>` : ''}
            <div class="flex items-start justify-between gap-3">
              <div><h4 class="font-extrabold text-slate-900 text-base">${esc(p.name)}</h4>
                <p class="text-xs text-slate-500 mt-0.5">🏪 دوکان: <strong class="text-slate-700">${esc(getStoreName(p.storeId))}</strong></p></div>
              <div class="text-left shrink-0">
                ${p.discountPrice ? `<p class="text-xs text-slate-400 line-through">${formatIQD(p.price)}</p><p class="text-base font-extrabold text-rose-600">${formatIQD(p.discountPrice)}</p>` : `<p class="text-base font-extrabold text-indigo-700">${formatIQD(p.price)}</p>`}
                <p class="text-[11px] text-slate-500 font-semibold mt-0.5">ستۆک: ${p.stock} دانە</p>
              </div>
            </div>
            <div class="bg-slate-50 rounded-xl p-3 border border-slate-100"><p class="text-[11px] font-bold text-slate-700 mb-1">وەسفی تەواو:</p><p class="text-xs text-slate-600 leading-relaxed">${esc(p.description)}</p></div>
            ${p.specs && p.specs.length ? `<div><p class="text-[11px] font-bold text-slate-700 mb-1.5">تایبەتمەندییەکان:</p><div class="flex flex-wrap gap-1.5">${p.specs.map(sp => `<span class="px-2 py-1 rounded-lg bg-indigo-50 text-indigo-800 text-[11px] font-medium">${esc(sp)}</span>`).join('')}</div></div>` : ''}
            ${p.sellerNotes ? `<div class="bg-amber-50/70 border border-amber-200 rounded-xl p-3"><p class="text-[11px] font-bold text-amber-900 mb-0.5">💬 تێبینی فرۆشیار:</p><p class="text-xs text-amber-800">${esc(p.sellerNotes)}</p></div>` : ''}
            <div class="flex items-center gap-2 pt-3 mt-auto border-t border-slate-100">
              ${p.status !== 'approved' ? `<button onclick="updateProductStatus('${p.id}', 'approved')" class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-bold">✓ پەسەندکردن</button>` : ''}
              ${p.status !== 'rejected' ? `<button onclick="updateProductStatus('${p.id}', 'rejected')" class="flex-1 py-2.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs sm:text-sm font-bold">✕ ڕەتکردنەوە</button>` : ''}
            </div>
          </div>
        </div>`).join('');
    }

    async function updateProductStatus(productId, status) {
      const p = state.products.find(x => x.id === productId); if (!p) return;
      let reason = null;
      if (status === 'rejected') {
        reason = prompt('هۆکاری ڕەتکردنەوە (بۆ فرۆشیار دەردەکەوێت):', '');
        if (reason === null) return;
        reason = reason.trim().slice(0, 300) || null;
      }
      try {
        const u = {};
        u[`products/${p.storeId}/${productId}/status`] = status;
        u[`products/${p.storeId}/${productId}/rejectReason`] = status === 'rejected' ? reason : null;
        u[`products/${p.storeId}/${productId}/reviewedBy`] = me.uid;
        u[`products/${p.storeId}/${productId}/reviewedAt`] = serverTimestamp();
        // کۆپیی گشتی بۆ مۆڵ (shop.html): تەنها کاڵا پەسەندکراوەکان
        u[`publicProducts/${productId}`] = status === 'approved' ? {
          storeId: p.storeId, name: p.name, price: Number(p.price) || 0,
          discountPrice: p.discountPrice ? Number(p.discountPrice) : null, subcategory: p.subcategory || '',
          image: p.image || '', category: p.category || '', stock: Number(p.stock) || 0,
          description: p.description || '', status: 'approved',
          specs: p.specs || null, imageCount: pImgs(p).length
        } : null;
        // وێنەکانی گەلەری لە شوێنێکی جیا دەمێننەوە بۆ ئەوەی لیستی مۆڵ قورس نەبێت
        u[`productImages/${productId}`] = (status === 'approved' && pImgs(p).length > 1) ? pImgs(p) : null;
        await update(ref(db), u);
        if (status !== 'approved' && me.role === 'admin' && state.topProducts.includes(productId)) {
          const next = state.topProducts.filter(x => x !== productId);
          await saveFeatured(next, state.topStores);
        }
        showToast(status === 'approved' ? `کاڵای "${p.name}" پەسەند کرا` : `کاڵای "${p.name}" ڕەتکرایەوە`, status === 'approved' ? 'success' : 'error');
      } catch (err) { showToast(errText(err), 'error'); }
    }

    function openLightbox(productId, idx = 0) {
      const p = state.products.find(x => x.id === productId); if (!p) return;
      const img = document.getElementById('lightboxImage');
      img.onerror = () => { img.onerror = null; img.src = PLACEHOLDER_IMG; };
      img.src = pImgs(p)[idx] || p.image;
      document.getElementById('lightboxCaption').textContent = p.name;
      showModal('lightboxModal');
    }
    function closeLightbox() { hideModal('lightboxModal'); }

    function renderReports() {
      document.getElementById('reportsTotalCommissionBadge').textContent = formatIQD(state.stores.reduce((sum, s) => sum + getStoreCommission(s), 0));
      document.getElementById('reportsTableBody').innerHTML = state.stores.map(s => `
        <tr class="hover:bg-slate-50">
          <td class="px-4 py-3.5 font-bold text-slate-900">${esc(s.name)}</td>
          <td class="px-4 py-3.5 text-xs text-slate-600">${esc(s.owner)} • <span dir="ltr">${esc(s.phone)}</span></td>
          <td class="px-4 py-3.5 font-bold text-indigo-700">${s.commissionPercent}%</td>
          <td class="px-4 py-3.5"><p class="font-bold text-slate-900">${formatIQD(getStoreTotalSales(s))}</p>
            <p class="text-[11px] font-bold text-indigo-700 bg-indigo-50 inline-block px-2 py-0.5 rounded-md mt-1">پشکی من (${s.commissionPercent}%): ${formatIQD(getStoreCommission(s))}</p>
            <p class="text-[11px] font-bold text-emerald-700 bg-emerald-50 inline-block px-2 py-0.5 rounded-md mt-1 mr-1">پشکی دوکاندار: ${formatIQD(getOwnerShare(s))}</p></td>
          <td class="px-4 py-3.5"><div class="flex items-center justify-center gap-2">
            <button onclick="openReportModal('${s.id}')" class="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-semibold hover:bg-slate-900">🧾 ڕاپۆرت</button>
            <a href="https://wa.me/${waNumber(s.phone)}?text=${buildWhatsappText(s)}" target="_blank" rel="noopener" class="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700">واتسئاپ</a></div></td>
        </tr>`).join('');
    }

    function buildWhatsappText(store) {
      let text = `ڕاپۆرتی فرۆشتنی دوکانی: ${store.name}\nماوە: ${periodLabel()}\n`;
      text += `کۆی فرۆشتنی گشتی: ${formatIQD(getStoreTotalSales(store))}\n`;
      text += `ڕێژەی پشکی بەڕێوەبەر (${store.commissionPercent}%): ${formatIQD(getStoreCommission(store))}\nپشکی دوکاندار: ${formatIQD(getOwnerShare(store))}\n-----------------\n`;
      getStoreSales(store).forEach(i => { text += `• ${i.item}: ${i.qty} × ${formatIQD(i.price)} = ${formatIQD(i.qty * i.price)}\n`; });
      return encodeURIComponent(text);
    }

    function openReportModal(storeId) {
      const s = state.stores.find(x => x.id === storeId); if (!s) return;
      currentReportId = storeId;
      document.getElementById('reportStoreName').textContent = s.name;
      document.getElementById('reportStoreMeta').textContent = `خاوەن: ${s.owner || '-'} • کاتەگۆری: ${s.category} • تەلەفۆن: ${s.phone || '-'} • ماوە: ${periodLabel()}`;
      document.getElementById('reportTotalSales').textContent = formatIQD(getStoreTotalSales(s));
      document.getElementById('reportCommissionShare').textContent = s.commissionPercent == null ? '' : `پشکی بەڕێوەبەر (${s.commissionPercent}%): ${formatIQD(getStoreCommission(s))} • پشکی دوکاندار: ${formatIQD(getOwnerShare(s))}`;
      const periodSales = getStoreSales(s).slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      document.getElementById('reportSalesBody').innerHTML = periodSales.length
        ? periodSales.map(i => `<tr><td class="px-3.5 py-2.5 font-semibold">${esc(i.item)}</td><td class="px-3.5 py-2.5">${i.qty}</td><td class="px-3.5 py-2.5">${formatIQD(i.price)}</td><td class="px-3.5 py-2.5 font-bold text-emerald-700">${formatIQD(i.qty * i.price)}</td><td class="px-3.5 py-2.5 text-xs text-slate-500">${esc(i.date)}</td></tr>`).join('')
        : `<tr><td colspan="5" class="text-center py-6 text-slate-400">هیچ فرۆشتنێک لەم ماوەیەدا نییە.</td></tr>`;
      const wa = document.getElementById('reportWhatsappLink'); wa.href = `https://wa.me/${waNumber(s.phone)}?text=${buildWhatsappText(s)}`; wa.classList.toggle('hidden', activeRole !== 'admin');
      showModal('reportModal');
    }
    function closeReportModal() { currentReportId = null; hideModal('reportModal'); }

    function renderFeatured() {
      const approved = state.products.filter(p => p.status === 'approved');
      document.getElementById('topProductsCounter').textContent = `${state.topProducts.length}/5 دیاریکراو`;
      document.getElementById('topProductsPreview').innerHTML = state.topProducts.map(id => {
        const p = state.products.find(x => x.id === id);
        return p ? `<span class="px-2.5 py-1 rounded-lg bg-white border border-orange-200 text-orange-800 text-xs font-semibold">${esc(p.name)}</span>` : '';
      }).join('') || `<span class="text-xs text-slate-400">هیچ کاڵایەک دیاری نەکراوە</span>`;
      document.getElementById('topProductsChecklist').innerHTML = approved.map(p => {
        const c = state.topProducts.includes(p.id);
        return `<label class="flex items-center justify-between p-3 rounded-xl border cursor-pointer ${c ? 'bg-orange-50 border-orange-300' : 'bg-white border-slate-200'}"><div class="flex items-center gap-3"><input type="checkbox" ${c ? 'checked' : ''} onchange="toggleTopProduct('${p.id}')" class="w-4 h-4 accent-orange-500 rounded" /><span class="text-sm font-bold text-slate-800">${esc(p.name)}</span></div></label>`;
      }).join('');
      const discounted = state.stores.filter(s => s.hasDiscount);
      document.getElementById('topStoresCounter').textContent = `${state.topStores.length}/5 دیاریکراو`;
      document.getElementById('topStoresPreview').innerHTML = state.topStores.map(id => {
        const s = state.stores.find(x => x.id === id);
        return s ? `<span class="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-rose-800 text-xs font-semibold">${esc(s.name)} (%${s.discountPercent})</span>` : '';
      }).join('') || `<span class="text-xs text-slate-400">هیچ دوکانێک دیاری نەکراوە</span>`;
      document.getElementById('topStoresChecklist').innerHTML = discounted.map(s => {
        const c = state.topStores.includes(s.id);
        return `<label class="flex items-center justify-between p-3 rounded-xl border cursor-pointer ${c ? 'bg-rose-50 border-rose-300' : 'bg-white border-slate-200'}"><div class="flex items-center gap-3"><input type="checkbox" ${c ? 'checked' : ''} onchange="toggleTopStore('${s.id}')" class="w-4 h-4 accent-rose-500 rounded" /><span class="text-sm font-bold text-slate-800">${esc(s.name)} (%${s.discountPercent})</span></div></label>`;
      }).join('');
    }
    function toggleTopProduct(id) {
      let next = state.topProducts.slice();
      if (next.includes(id)) next = next.filter(x => x !== id);
      else { if (next.length >= 5) { showToast('تەنها ٥ کاڵا دەتوانیت دیاری بکەیت!', 'warning'); renderFeatured(); return; } next.push(id); }
      saveFeatured(next, state.topStores);
    }
    function toggleTopStore(id) {
      let next = state.topStores.slice();
      if (next.includes(id)) next = next.filter(x => x !== id);
      else { if (next.length >= 5) { showToast('تەنها ٥ دوکان دەتوانیت دیاری بکەیت!', 'warning'); renderFeatured(); return; } next.push(id); }
      saveFeatured(state.topProducts, next);
    }

    function renderStaff() {
      document.getElementById('staffGrid').innerHTML = state.staff.map(st => {
        const n = state.stores.filter(s => s.assignedStaffId === st.id).length;
        return `
          <div class="bg-white rounded-2xl border border-slate-200/80 shadow-sm p-5 space-y-4">
            <div class="flex items-start justify-between gap-3">
              <div><h4 class="font-bold text-slate-900">${esc(st.name)}</h4><p class="text-xs text-slate-500 mt-0.5">دەسەڵات: <span class="text-emerald-700 font-semibold">داشبۆرد و پەسەندکردنی کاڵا</span></p></div>
              <span class="px-2.5 py-1 rounded-full text-xs font-bold bg-indigo-100 text-indigo-700">${n} دوکان</span>
            </div>
            <div class="bg-slate-50 rounded-xl p-3 border border-slate-200/70">
              <p class="text-xs font-bold text-slate-700 mb-2">دوکانە دیاریکراوەکان:</p>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                ${state.stores.map(s => { const a = s.assignedStaffId === st.id; return `<label class="flex items-center gap-2 text-xs p-2 rounded-lg cursor-pointer ${a ? 'bg-white border border-indigo-200 font-bold text-indigo-900 shadow-sm' : 'text-slate-600 hover:bg-white/60'}"><input type="checkbox" ${a ? 'checked' : ''} onchange="assignStoreToStaff('${s.id}', '${st.id}')" class="w-3.5 h-3.5 accent-indigo-600 rounded" /><span class="truncate">${esc(s.name)}</span></label>`; }).join('')}
              </div>
            </div>
            <div class="flex items-center justify-between gap-3"><button onclick="toggleStaffActive('${st.id}')" class="text-xs font-bold ${st.active === false ? 'text-emerald-600' : 'text-rose-600'}">${st.active === false ? 'چالاککردنەوە' : 'ڕاگرتن'}</button><button onclick="changeActiveRole('${st.id}')" class="text-xs font-bold text-indigo-600 hover:text-indigo-800">👁️ تاقیکردنەوەی دیمەن وەک ${esc(st.name)}</button></div>
          </div>`;
      }).join('');
    }
    async function assignStoreToStaff(storeId, staffId) {
      const s = state.stores.find(x => x.id === storeId); if (!s) return;
      const next = s.assignedStaffId === staffId ? '' : staffId; // لابردنی تیک = بێ کارمەند
      try {
        // لە RTDB تەنها یەک شوێن دەگۆڕدرێت؛ دەسەڵاتی کارمەند لە ڕێساکانەوە لەسەر stores/{id}/assignedStaffId دەخوێندرێتەوە
        await update(ref(db, `stores/${storeId}`), { assignedStaffId: next });
        showToast(next ? `دوکانی "${s.name}" بەسترایەوە بە ${getStaffName(next)}` : `دوکانی "${s.name}" ئێستا بێ کارمەندە`);
      } catch (err) { showToast(errText(err), 'error'); renderStaff(); }
    }

    function openAddStaffModal() { document.getElementById('staffForm').reset(); showModal('staffModal'); }
    function closeStaffModal() { hideModal('staffModal'); }
    let secondaryAuth = null;
    async function createStaff(e) {
      e.preventDefault();
      const name = document.getElementById('staffName').value.trim();
      const email = document.getElementById('staffEmail').value.trim();
      const pw = document.getElementById('staffPassword').value;
      const btn = document.getElementById('staffSaveBtn'); btn.disabled = true;
      try {
        // ئەپی دووەم، بۆ ئەوەی Admin لە ئەکاونتەکەی دەرنەچێت
        if (!secondaryAuth) {
          const sec = getApps().find(a => a.name === 'secondary') || initializeApp(firebaseConfig, 'secondary');
          secondaryAuth = getAuth(sec);
        }
        const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pw);
        await set(ref(db, `users/${cred.user.uid}`), { name, email, role: 'staff', active: true, createdAt: serverTimestamp() });
        await signOut(secondaryAuth);
        showToast('کارمەندی نوێ زیاد کرا'); closeStaffModal();
      } catch (err) { showToast(errText(err), 'error'); }
      btn.disabled = false;
    }
    async function toggleStaffActive(id) {
      const st = state.staff.find(x => x.id === id); if (!st) return;
      try { await update(ref(db, `users/${id}`), { active: !(st.active !== false) }); showToast(st.active !== false ? 'کارمەندەکە ڕاگیرا' : 'کارمەندەکە چالاک کرایەوە', 'info'); }
      catch (err) { showToast(errText(err), 'error'); }
    }

    async function addSale(e) {
      e.preventDefault();
      const s = state.stores.find(x => x.id === currentReportId); if (!s) return;
      const item = document.getElementById('saleItem').value.trim();
      const qty = Number(document.getElementById('saleQty').value);
      const price = Number(document.getElementById('salePrice').value);
      try {
        await push(ref(db, `sales/${s.id}`), { item, qty, price, date: ymd(new Date()), createdAt: serverTimestamp() });
        document.getElementById('saleForm').reset(); showToast('فرۆشتنەکە تۆمار کرا');
      } catch (err) { showToast(errText(err), 'error'); }
    }

    function renderAll() {
      renderPeriodBars(); renderRoleDropdown(); populateStoreFilters(); renderDashboard(); renderStores();
      renderApprovals(); renderOrders(); renderReports(); renderFeatured(); renderStaff();
    }

    document.querySelectorAll('.nav-btn').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    Object.assign(window, {
      PLACEHOLDER_IMG, doLogin, logout, toggleSidebar, switchTab, changeActiveRole, renderStores, openStoreSubs, closeStoreSubs, addStoreSub, deleteStoreSub, openAddStoreModal, editStore, closeStoreModal, saveMainCategory, editMainCategory, deleteMainCategory, addSubCategory, editSubCategory, deleteSubCategory,
      saveStore, deleteStore, setApprovalFilter, updateProductStatus, openLightbox, closeLightbox, openReportModal,
      closeReportModal, toggleTopProduct, toggleTopStore, assignStoreToStaff, openAddStaffModal, closeStaffModal, createStaff, toggleStaffActive, addSale,
      setOrderFilter, setPeriodType, shiftPeriod, setPeriodDate, periodToday, openSellerLink, closeSellerLink, copySellerLink, copyShopLink, downloadShopQR, regenSellerKey, printSellerQR
    });
