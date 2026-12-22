'use strict';
/* =====================================================================
   مصروفاتي - تطبيق تتبع المصروفات
   يعمل محليًا (localStorage) أو مع Google Sheets عبر Apps Script
   ===================================================================== */

const CFG = window.APP_CONFIG || {};
const K = { api: 'et_api_url', pw: 'et_pw', local: 'et_local_db' };
const DEFAULT_SETTINGS = { statementDay: 25, dueDay: 15 };

const state = {
  tx: [], payments: [], settings: { ...DEFAULT_SETTINGS },
  editingId: null, view: 'dashboard'
};

const L = {
  kind: { expense: 'مصروف', income: 'إيراد' },
  category: { lada: 'سيارة لادا', logan: 'سيارة لوجان', other: 'مصروفات أخرى' },
  method: { cash: 'كاش', debit: 'فيزا Debit', prepaid: 'فيزا Prepaid', credit: 'كريديت', instapay: 'انستاباي صادر', loan: 'اقتراض' },
  incomeType: { salary: 'راتب', gift: 'هدية', advance: 'سلفة' },
  fullTank: { yes: 'تفويل كامل', no: 'تفويل جزئي' }
};
const CAR_SOURCES = ['بنزين', 'زيت وفلاتر', 'صيانة', 'قطع غيار', 'إطارات', 'غسيل', 'ترخيص', 'تأمين', 'جراج / ركنة', 'مخالفات', 'كهرباء'];
const OTHER_SOURCES = ['طعام', 'بقالة', 'فواتير', 'إيجار', 'تعليم', 'صحة وعلاج', 'ملابس', 'مواصلات', 'ترفيه', 'اتصالات وإنترنت'];

/* ============================ أدوات ============================ */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const num = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
const fmt = n => num(n) + ' ج.م';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const parseD = s => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
const daysBetween = (a, b) => Math.round((parseD(b) - parseD(a)) / 864e5);
const uid = () => 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const sum = (arr, f = x => x) => arr.reduce((s, x) => s + (Number(f(x)) || 0), 0);
const toggle = (sel, on) => $$(sel).forEach(e => e.classList.toggle('hidden', !on));
// توحيد الحروف العربية للبحث
const norm = s => String(s || '').trim().toLowerCase()
  .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\u064B-\u0652]/g, '');
const fmtDate = s => { if (!s) return ''; const d = parseD(s); return d.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short', year: 'numeric' }); };

const isLoan = t => (t.kind === 'expense' && t.method === 'loan') || (t.kind === 'income' && t.incomeType === 'advance');
const isCredit = t => t.kind === 'expense' && t.method === 'credit';
const parseItems = v => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const normTx = t => ({
  ...t,
  amount: Number(t.amount) || 0,
  odometer: (t.odometer === '' || t.odometer == null) ? '' : Number(t.odometer),
  items: parseItems(t.items).map(i => ({ name: String(i.name || ''), amount: Number(i.amount) || 0 })),
  date: String(t.date || '').slice(0, 10)
});
const sortTx = arr => arr.slice().sort((a, b) => (b.date.localeCompare(a.date)) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

let toastTimer;
function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg; el.className = 'toast show ' + type;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.className = 'toast', 3000);
}
function setSync(t) { $('#sync').textContent = t; }

/* ============================ طبقة البيانات ============================ */
function apiUrl() { return (localStorage.getItem(K.api) || CFG.API_URL || '').trim(); }
function getPw() { return sessionStorage.getItem(K.pw) || localStorage.getItem(K.pw) || ''; }

async function api(action, payload = {}) {
  const url = apiUrl();
  if (!url) return localApi(action, payload);
  let res;
  try {
    // text/plain لتجنب طلب CORS preflight مع Apps Script
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ action, password: getPw() }, payload))
    });
  } catch (e) { throw new Error('تعذر الاتصال بجوجل شيت. تحقق من الإنترنت ورابط الـ API'); }
  const data = await res.json().catch(() => ({ ok: false, error: 'استجابة غير صالحة من الخادم (تأكد من نشر السكربت بصلاحية Anyone)' }));
  if (!data.ok) {
    const err = new Error(data.error === 'auth' ? 'كلمة المرور غير صحيحة' : (data.error || 'خطأ غير معروف'));
    err.auth = data.error === 'auth';
    throw err;
  }
  return data;
}

function localDb() {
  let db = {};
  try { db = JSON.parse(localStorage.getItem(K.local)) || {}; } catch { }
  return Object.assign({ tx: [], payments: [], settings: { ...DEFAULT_SETTINGS } }, db);
}
async function localApi(action, p) {
  const db = localDb();
  const save = () => localStorage.setItem(K.local, JSON.stringify(db));
  const upsert = tx => { const i = db.tx.findIndex(t => t.id === tx.id); if (i >= 0) db.tx[i] = tx; else db.tx.push(tx); };
  switch (action) {
    case 'ping': return { ok: true };
    case 'getAll': return { ok: true, ...db };
    case 'saveTx': upsert(p.tx); save(); return { ok: true };
    case 'bulkSave': (p.tx || []).forEach(upsert); save(); return { ok: true };
    case 'deleteTx': db.tx = db.tx.filter(t => t.id !== p.id); save(); return { ok: true };
    case 'payCredit':
      db.tx.forEach(t => { if (p.ids.includes(t.id)) t.creditSettled = p.payment.date; });
      db.payments.push({ ...p.payment, ids: p.ids.join(',') }); save(); return { ok: true };
    case 'settleLoan':
      db.tx.forEach(t => { if (t.id === p.id) t.loanSettled = p.date || ''; }); save(); return { ok: true };
    case 'saveSettings': db.settings = p.settings; save(); return { ok: true };
    default: return { ok: false, error: 'unknown_action' };
  }
}

async function load() {
  setSync('⏳ جارٍ التحميل…');
  const d = await api('getAll');
  state.tx = (d.tx || []).map(normTx);
  state.payments = (d.payments || []).map(p => ({ ...p, amount: Number(p.amount) || 0, count: Number(p.count) || 0 }));
  state.settings = Object.assign({ ...DEFAULT_SETTINGS }, d.settings || {});
  setSync(apiUrl() ? '🟢 متصل بجوجل شيت' : '💾 وضع محلي');
  renderView(state.view);
}

async function mutate(action, payload, okMsg) {
  setSync('⏳ جارٍ الحفظ…');
  try {
    await api(action, payload);
    await load();
    if (okMsg) toast(okMsg, 'ok');
    return true;
  } catch (e) { handleErr(e); return false; }
}

function handleErr(e) {
  console.error(e);
  setSync('🔴 خطأ');
  if (e.auth) { logout(); showLogin(e.message); }
  else toast(e.message || String(e), 'err');
}

/* ============================ الدخول ============================ */
function showLogin(msg = '') {
  $('#app').classList.add('hidden'); $('#login').classList.remove('hidden');
  $('#login-err').textContent = msg; $('#login-pw').value = ''; $('#login-pw').focus();
}
function showApp() { $('#login').classList.add('hidden'); $('#app').classList.remove('hidden'); }
function logout() { sessionStorage.removeItem(K.pw); localStorage.removeItem(K.pw); }

async function onLogin(e) {
  e.preventDefault();
  const pw = $('#login-pw').value;
  const btn = e.target.querySelector('button'); btn.disabled = true;
  logout();
  (($('#login-remember').checked) ? localStorage : sessionStorage).setItem(K.pw, pw);
  try {
    await api('ping');
    showApp(); await load();
  } catch (err) {
    logout(); $('#login-err').textContent = err.message;
  } finally { btn.disabled = false; }
}

/* ============================ التنقل ============================ */
function show(view) {
  state.view = view;
  $$('.view').forEach(v => v.classList.toggle('hidden', v.id !== 'view-' + view));
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  renderView(view);
  window.scrollTo(0, 0);
}
function renderView(v) {
  ({ dashboard: renderDashboard, add: updateFormVisibility, log: renderLog, query: () => { fillQueryLists(); }, credit: renderCredit, loans: renderLoans, settings: renderSettings }[v] || (() => { }))();
}

/* ============================ عرض صف عملية ============================ */
function txType(t) {
  return t.kind === 'expense' ? (L.category[t.category] || '') : (L.incomeType[t.incomeType] || '');
}
function txDetails(t) {
  const p = [];
  if (t.items.length) p.push('البنود: ' + t.items.map(i => `${esc(i.name)} (${num(i.amount)})`).join('، '));
  if (t.odometer !== '') p.push('العداد: ' + num(t.odometer) + ' كم');
  if (t.fuelType) p.push('بنزين ' + esc(t.fuelType));
  if (t.fullTank) p.push(L.fullTank[t.fullTank] || '');
  if (t.counterparty) p.push((t.kind === 'income' ? 'من: ' : 'المُقرض: ') + esc(t.counterparty));
  if (t.notes) p.push('📝 ' + esc(t.notes));
  return p.join(' • ');
}
function txBadges(t) {
  let b = '';
  if (isCredit(t)) b += t.creditSettled ? ' <span class="pill green">كريديت مسدد</span>' : ' <span class="pill orange">كريديت مستحق</span>';
  if (isLoan(t)) b += t.loanSettled ? ' <span class="pill green">قرض مسدد</span>' : ' <span class="pill red">قرض مفتوح</span>';
  return b;
}
function txTable(list, { actions = true, amountFn = t => t.amount } = {}) {
  if (!list.length) return '<div class="empty">لا توجد عمليات</div>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>التاريخ</th><th>النوع</th><th>البيان</th><th>الدفع</th><th>المبلغ</th>${actions ? '<th></th>' : ''}</tr></thead>
    <tbody>${list.map(t => `<tr>
      <td class="nowrap">${fmtDate(t.date)}</td>
      <td class="nowrap">${esc(txType(t))}</td>
      <td><strong>${esc(t.source)}</strong>${txBadges(t)}<div class="details">${txDetails(t)}</div></td>
      <td class="nowrap">${t.kind === 'expense' ? esc(L.method[t.method] || '') : '—'}</td>
      <td class="amt ${t.kind === 'expense' ? 'exp' : 'inc'}">${t.kind === 'expense' ? '−' : '+'}${num(amountFn(t))}</td>
      ${actions ? `<td class="actions"><button class="btn-icon" data-edit="${t.id}" title="تعديل">✎</button> <button class="btn-icon danger" data-del="${t.id}" title="حذف">🗑</button></td>` : ''}
    </tr>`).join('')}</tbody></table></div>`;
}
function bindRowActions(root) {
  root.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => editTx(b.dataset.edit));
  root.querySelectorAll('[data-del]').forEach(b => b.onclick = () => deleteTx(b.dataset.del));
}
async function deleteTx(id) {
  const t = state.tx.find(x => x.id === id); if (!t) return;
  if (!confirm(`حذف "${t.source}" بمبلغ ${fmt(t.amount)}؟`)) return;
  await mutate('deleteTx', { id }, 'تم الحذف');
}

/* ============================ الرئيسية ============================ */
function renderDashboard() {
  const t0 = today(), monthStart = t0.slice(0, 8) + '01';
  const inMonth = state.tx.filter(t => t.date >= monthStart && t.date <= t0);
  const exp = inMonth.filter(t => t.kind === 'expense'), inc = inMonth.filter(t => t.kind === 'income');
  const expT = sum(exp, t => t.amount), incT = sum(inc, t => t.amount);
  const cycles = creditCycles();
  const creditOpen = sum(cycles, c => c.total);
  const next = cycles[0];
  const loansOpen = sum(state.tx.filter(t => isLoan(t) && !t.loanSettled), t => t.amount);

  let alert = '';
  if (next) {
    const dl = daysBetween(t0, next.due);
    if (dl < 0) alert = `<div class="alert red">⚠️ سداد الكريديت متأخر ${-dl} يوم! المبلغ ${fmt(next.total)} كان مستحقًا في ${fmtDate(next.due)}</div>`;
    else if (dl <= 7) alert = `<div class="alert orange">⏰ موعد سداد الكريديت بعد ${dl} يوم (${fmtDate(next.due)}) — المبلغ ${fmt(next.total)}</div>`;
  }
  if (!apiUrl()) alert += `<div class="alert blue">💾 التطبيق يعمل الآن بالوضع المحلي (البيانات محفوظة في هذا المتصفح فقط). اربطه بجوجل شيت من الإعدادات.</div>`;

  const byCat = ['lada', 'logan', 'other'].map(c => [L.category[c], sum(exp.filter(t => t.category === c), t => t.amount)]);
  const maxCat = Math.max(1, ...byCat.map(x => x[1]));
  const recent = sortTx(state.tx).slice(0, 8);

  $('#view-dashboard').innerHTML = `
    ${alert}
    <div class="stats">
      <div class="stat red"><div class="lbl">مصروفات الشهر</div><div class="val">${fmt(expT)}</div><div class="sub">${exp.length} عملية</div></div>
      <div class="stat green"><div class="lbl">إيرادات الشهر</div><div class="val">${fmt(incT)}</div><div class="sub">${inc.length} عملية</div></div>
      <div class="stat"><div class="lbl">الصافي</div><div class="val" style="color:${incT - expT >= 0 ? 'var(--green)' : 'var(--red)'}">${fmt(incT - expT)}</div></div>
      <div class="stat orange"><div class="lbl">التزامات الكريديت</div><div class="val">${fmt(creditOpen)}</div><div class="sub">${next ? 'أقرب سداد: ' + fmtDate(next.due) : 'لا توجد مستحقات'}</div></div>
      <div class="stat red"><div class="lbl">قروض مفتوحة</div><div class="val">${fmt(loansOpen)}</div></div>
    </div>
    <div class="card">
      <h2>مصروفات الشهر حسب النوع</h2>
      <table><tbody>${byCat.map(([n, v]) => `<tr><td>${n}</td><td style="width:50%"><div class="bar"><i style="width:${v / maxCat * 100}%"></i></div></td><td class="amt">${fmt(v)}</td></tr>`).join('')}</tbody></table>
    </div>
    <div class="card">
      <div class="card-head"><h2>آخر العمليات</h2><button class="btn small" id="dash-add">+ إضافة عملية</button></div>
      ${txTable(recent)}
    </div>`;
  $('#dash-add').onclick = () => show('add');
  bindRowActions($('#view-dashboard'));
}

/* ============================ نموذج الإضافة ============================ */
const formKind = () => $('input[name=kind]:checked').value;

function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }
function fillDatalist(id, arr) { $(id).innerHTML = uniq(arr).map(v => `<option value="${esc(v)}">`).join(''); }

function updateFormVisibility() {
  const kind = formKind(), cat = $('#f-category').value, method = $('#f-method').value, inc = $('#f-incomeType').value;
  const isCar = kind === 'expense' && cat !== 'other';
  const isFuel = isCar && /بنزين/.test($('#f-source').value);
  toggle('.only-expense', kind === 'expense');
  toggle('.only-income', kind === 'income');
  toggle('#car-fields', isCar);
  toggle('#fuel-fields', isFuel);
  toggle('#cp-field', (kind === 'expense' && method === 'loan') || (kind === 'income' && inc === 'advance'));
  $('#cp-label').textContent = kind === 'income' ? 'الجهة المُسلِّفة' : 'المُقرض (اقترضت من؟)';
  $('#source-label').textContent = kind === 'income' ? 'الجهة / البيان' : 'المصدر الرئيسي';

  // اقتراحات
  if (kind === 'income') fillDatalist('#dl-sources', state.tx.filter(t => t.kind === 'income').map(t => t.source));
  else {
    const used = state.tx.filter(t => t.kind === 'expense' && (cat === 'other' ? t.category === 'other' : t.category !== 'other')).map(t => t.source);
    fillDatalist('#dl-sources', [...(isCar ? CAR_SOURCES : OTHER_SOURCES), ...used]);
  }
  fillDatalist('#dl-items', state.tx.flatMap(t => t.items.map(i => i.name)));
  fillDatalist('#dl-cp', state.tx.map(t => t.counterparty));

  // آخر قراءة عداد للسيارة
  if (isCar) {
    const last = sortTx(state.tx.filter(t => t.category === cat && t.odometer !== '' && t.id !== state.editingId))[0];
    $('#odo-hint').textContent = last ? `آخر قراءة: ${num(last.odometer)} كم (${fmtDate(last.date)})` : '';
  }
}

function addItemRow(name = '', amount = '') {
  const row = document.createElement('div');
  row.className = 'item-row';
  row.innerHTML = `<input class="it-name" placeholder="اسم البند" list="dl-items" value="${esc(name)}">
    <input class="it-amount" type="number" step="0.01" min="0" placeholder="المبلغ" value="${esc(amount)}" inputmode="decimal">
    <button type="button" class="btn-icon danger" title="حذف البند">✕</button>`;
  row.querySelector('button').onclick = () => { row.remove(); syncItemsTotal(); };
  row.querySelector('.it-amount').oninput = syncItemsTotal;
  $('#items-list').appendChild(row);
  return row;
}
function readItems() {
  return $$('#items-list .item-row').map(r => ({
    name: r.querySelector('.it-name').value.trim(),
    amount: Number(r.querySelector('.it-amount').value) || 0
  })).filter(i => i.name || i.amount);
}
function syncItemsTotal() {
  const its = readItems(), s = sum(its, i => i.amount);
  $('#items-total').textContent = its.length ? 'إجمالي البنود: ' + fmt(s) : '';
  if (s > 0 && !$('#f-amount').dataset.manual) $('#f-amount').value = s;
}

function resetForm() {
  $('#tx-form').reset();
  $('#f-date').value = today();
  $('#items-list').innerHTML = '';
  $('#items-total').textContent = '';
  delete $('#f-amount').dataset.manual;
  state.editingId = null;
  $('#form-title').textContent = 'إضافة عملية';
  $('#btn-save').textContent = '💾 حفظ';
  $('#btn-cancel-edit').classList.add('hidden');
  updateFormVisibility();
}

function editTx(id) {
  const t = state.tx.find(x => x.id === id); if (!t) return;
  show('add');
  resetForm();
  state.editingId = id;
  $(`input[name=kind][value=${t.kind}]`).checked = true;
  $('#f-date').value = t.date;
  if (t.kind === 'expense') { $('#f-category').value = t.category || 'other'; $('#f-method').value = t.method || 'cash'; }
  else $('#f-incomeType').value = t.incomeType || 'salary';
  $('#f-source').value = t.source || '';
  $('#f-counterparty').value = t.counterparty || '';
  t.items.forEach(i => addItemRow(i.name, i.amount));
  $('#f-odometer').value = t.odometer;
  $('#f-fuelType').value = t.fuelType || '';
  $('#f-fullTank').value = t.fullTank || '';
  $('#f-amount').value = t.amount; $('#f-amount').dataset.manual = '1';
  $('#f-notes').value = t.notes || '';
  $('#form-title').textContent = 'تعديل عملية';
  $('#btn-save').textContent = '💾 حفظ التعديل';
  $('#btn-cancel-edit').classList.remove('hidden');
  syncItemsTotal();
  updateFormVisibility();
}

async function onSubmit(e) {
  e.preventDefault();
  const kind = formKind();
  const its = kind === 'expense' ? readItems() : [];
  if (its.some(i => !i.name)) return toast('أدخل اسم كل بند فرعي', 'err');
  let amount = Number($('#f-amount').value);
  if (!amount && its.length) amount = sum(its, i => i.amount);
  if (!(amount > 0)) return toast('أدخل مبلغًا صحيحًا', 'err');
  const source = $('#f-source').value.trim();
  if (!source) return toast('أدخل المصدر / البيان', 'err');

  const itemsSum = sum(its, i => i.amount);
  if (its.length && itemsSum > 0 && Math.abs(itemsSum - amount) > 0.009 &&
    !confirm(`إجمالي البنود (${fmt(itemsSum)}) لا يساوي المبلغ الإجمالي (${fmt(amount)}). هل تريد الحفظ على أي حال؟`)) return;

  const old = state.editingId ? state.tx.find(t => t.id === state.editingId) : null;
  const cat = $('#f-category').value, method = $('#f-method').value, inc = $('#f-incomeType').value;
  const isCar = kind === 'expense' && cat !== 'other';
  const isFuel = isCar && /بنزين/.test(source);
  const now = new Date().toISOString();
  const tx = {
    id: old ? old.id : uid(),
    date: $('#f-date').value || today(),
    kind,
    category: kind === 'expense' ? cat : '',
    source,
    items: its,
    amount,
    method: kind === 'expense' ? method : '',
    incomeType: kind === 'income' ? inc : '',
    counterparty: '',
    odometer: isCar && $('#f-odometer').value !== '' ? Number($('#f-odometer').value) : '',
    fuelType: isFuel ? $('#f-fuelType').value : '',
    fullTank: isFuel ? $('#f-fullTank').value : '',
    notes: $('#f-notes').value.trim(),
    loanSettled: old ? (old.loanSettled || '') : '',
    creditSettled: old ? (old.creditSettled || '') : '',
    createdAt: old ? (old.createdAt || now) : now,
    updatedAt: now
  };
  if (isLoan(tx)) tx.counterparty = $('#f-counterparty').value.trim();
  else tx.loanSettled = '';
  if (!isCredit(tx)) tx.creditSettled = '';

  const btn = $('#btn-save'); btn.disabled = true;
  const ok = await mutate('saveTx', { tx }, old ? 'تم تعديل العملية ✓' : 'تم حفظ العملية ✓');
  btn.disabled = false;
  if (ok) {
    const keepKind = kind;
    resetForm();
    $(`input[name=kind][value=${keepKind}]`).checked = true;
    updateFormVisibility();
    if (old) show('log');
  }
}

/* ============================ السجل ============================ */
function renderLog() {
  if ($('#l-method').options.length === 1)
    $('#l-method').innerHTML += Object.entries(L.method).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  const q = norm($('#l-search').value), kind = $('#l-kind').value, cat = $('#l-cat').value,
    method = $('#l-method').value, from = $('#l-from').value, to = $('#l-to').value;
  const list = sortTx(state.tx.filter(t =>
    (!kind || t.kind === kind) && (!cat || t.category === cat) && (!method || t.method === method) &&
    (!from || t.date >= from) && (!to || t.date <= to) &&
    (!q || norm([t.source, t.notes, t.counterparty, ...t.items.map(i => i.name)].join(' ')).includes(q))
  ));
  const e = sum(list.filter(t => t.kind === 'expense'), t => t.amount), i = sum(list.filter(t => t.kind === 'income'), t => t.amount);
  $('#log-total').textContent = `${list.length} عملية • مصروفات ${fmt(e)} • إيرادات ${fmt(i)}`;
  $('#log-list').innerHTML = txTable(list);
  bindRowActions($('#log-list'));
}

/* ============================ الاستعلامات ============================ */
function fillQueryLists() {
  fillDatalist('#dl-allitems', state.tx.filter(t => t.kind === 'expense').flatMap(t => [t.source, ...t.items.map(i => i.name)]));
  const type = $('#q-type').value;
  toggle('#q-item', type === 'item');
  toggle('#q-cat', type === 'item' || type === 'expenses');
}
function setRange(r) {
  const d = new Date(), y = d.getFullYear(), m = d.getMonth();
  let from = '', to = today();
  if (r === 'month') from = ymd(new Date(y, m, 1));
  if (r === 'lastmonth') { from = ymd(new Date(y, m - 1, 1)); to = ymd(new Date(y, m, 0)); }
  if (r === '3m') from = ymd(new Date(y, m - 2, 1));
  if (r === 'year') from = ymd(new Date(y, 0, 1));
  if (r === 'all') { from = ''; to = ''; }
  $('#q-from').value = from; $('#q-to').value = to;
  runQuery();
}
function groupSum(rows, keyFn) {
  const m = new Map();
  rows.forEach(r => { const k = keyFn(r) || '—'; const g = m.get(k) || { total: 0, count: 0 }; g.total += r.amount; g.count++; m.set(k, g); });
  return [...m.entries()].map(([k, g]) => ({ key: k, ...g })).sort((a, b) => b.total - a.total);
}
function groupTable(title, groups) {
  if (!groups.length) return '';
  const max = Math.max(1, ...groups.map(g => g.total)), tot = sum(groups, g => g.total) || 1;
  return `<div class="card"><h3>${title}</h3><div class="table-wrap"><table>
    <thead><tr><th>البيان</th><th>عدد</th><th></th><th>النسبة</th><th>الإجمالي</th></tr></thead>
    <tbody>${groups.map(g => `<tr><td>${esc(g.key)}</td><td>${g.count}</td>
      <td style="width:35%"><div class="bar"><i style="width:${g.total / max * 100}%"></i></div></td>
      <td>${(g.total / tot * 100).toFixed(1)}%</td><td class="amt">${fmt(g.total)}</td></tr>`).join('')}</tbody></table></div></div>`;
}
const monthKey = r => r.t.date.slice(0, 7);

function runQuery() {
  const type = $('#q-type').value, from = $('#q-from').value, to = $('#q-to').value, cat = $('#q-cat').value;
  const inRange = t => (!from || t.date >= from) && (!to || t.date <= to);
  const period = (from || to) ? `من ${from ? fmtDate(from) : 'البداية'} إلى ${to ? fmtDate(to) : 'اليوم'}` : 'كل الفترات';
  let rows = [], title = '', extraStats = '', groups = '';

  if (type === 'item') {
    const q = norm($('#q-item').value);
    if (!q) return toast('أدخل اسم البند', 'err');
    state.tx.filter(t => t.kind === 'expense' && inRange(t) && (!cat || t.category === cat)).forEach(t => {
      if (norm(t.source).includes(q)) rows.push({ t, amount: t.amount });
      else {
        const m = t.items.filter(i => norm(i.name).includes(q));
        if (m.length) rows.push({ t, amount: sum(m, i => i.amount) });
      }
    });
    title = `مصروفات بند "${esc($('#q-item').value.trim())}"`;
    groups = groupTable('حسب النوع', groupSum(rows, r => L.category[r.t.category]))
      + groupTable('حسب الشهر', groupSum(rows, monthKey).sort((a, b) => a.key.localeCompare(b.key)))
      + groupTable('حسب طريقة الدفع', groupSum(rows, r => L.method[r.t.method]));
    // معلومات البنزين
    const fuel = rows.filter(r => r.t.fuelType);
    if (fuel.length) groups += groupTable('حسب نوع البنزين', groupSum(fuel, r => 'بنزين ' + r.t.fuelType));
  } else if (type === 'expenses') {
    rows = state.tx.filter(t => t.kind === 'expense' && inRange(t) && (!cat || t.category === cat)).map(t => ({ t, amount: t.amount }));
    title = 'مصروفات الفترة';
    groups = groupTable('حسب النوع', groupSum(rows, r => L.category[r.t.category]))
      + groupTable('حسب المصدر الرئيسي', groupSum(rows, r => r.t.source))
      + groupTable('حسب طريقة الدفع', groupSum(rows, r => L.method[r.t.method]))
      + groupTable('حسب الشهر', groupSum(rows, monthKey).sort((a, b) => a.key.localeCompare(b.key)));
  } else if (type === 'income') {
    rows = state.tx.filter(t => t.kind === 'income' && inRange(t)).map(t => ({ t, amount: t.amount }));
    title = 'إيرادات الفترة';
    groups = groupTable('حسب نوع الإيراد', groupSum(rows, r => L.incomeType[r.t.incomeType]))
      + groupTable('حسب الجهة', groupSum(rows, r => r.t.source))
      + groupTable('حسب الشهر', groupSum(rows, monthKey).sort((a, b) => a.key.localeCompare(b.key)));
  } else if (type === 'loans') {
    rows = state.tx.filter(t => isLoan(t) && inRange(t)).map(t => ({ t, amount: t.amount }));
    title = 'قروض الفترة';
    const open = sum(rows.filter(r => !r.t.loanSettled), r => r.amount);
    extraStats = `<div class="stat red"><div class="lbl">غير مسدد</div><div class="val">${fmt(open)}</div></div>
      <div class="stat green"><div class="lbl">مسدد</div><div class="val">${fmt(sum(rows, r => r.amount) - open)}</div></div>`;
    groups = groupTable('حسب الجهة / المُقرض', groupSum(rows, r => r.t.counterparty || 'غير محدد'))
      + groupTable('حسب النوع', groupSum(rows, r => r.t.kind === 'income' ? 'سلفة (إيراد)' : 'اقتراض لمصروف'));
  }

  const total = sum(rows, r => r.amount);
  const amountMap = new Map(rows.map(r => [r.t.id, r.amount]));
  $('#q-results').innerHTML = `
    <div class="card"><div class="card-head"><h2>${title}</h2><span class="pill">${period}</span></div>
      <div class="stats" style="margin:0">
        <div class="stat"><div class="lbl">الإجمالي</div><div class="val">${fmt(total)}</div></div>
        <div class="stat"><div class="lbl">عدد العمليات</div><div class="val">${rows.length}</div></div>
        <div class="stat"><div class="lbl">متوسط العملية</div><div class="val">${fmt(rows.length ? total / rows.length : 0)}</div></div>
        ${extraStats}
      </div>
    </div>
    ${groups}
    <div class="card"><h3>التفاصيل</h3>${txTable(sortTx(rows.map(r => r.t)), { amountFn: t => amountMap.get(t.id) })}</div>`;
  bindRowActions($('#q-results'));
}

/* ============================ الكريديت ============================ */
// تاريخ الكشف: أول يوم "statementDay" في أو بعد تاريخ العملية
// تاريخ الاستحقاق: أول يوم "dueDay" بعد تاريخ الكشف
function cycleOf(dateStr) {
  const S = Math.min(28, Math.max(1, +state.settings.statementDay || 25));
  const D = Math.min(28, Math.max(1, +state.settings.dueDay || 15));
  const d = parseD(dateStr);
  let st = new Date(d.getFullYear(), d.getMonth(), S);
  if (d.getDate() > S) st = new Date(d.getFullYear(), d.getMonth() + 1, S);
  let due = new Date(st.getFullYear(), st.getMonth(), D);
  if (D <= S) due = new Date(st.getFullYear(), st.getMonth() + 1, D);
  return { statement: ymd(st), due: ymd(due) };
}
function creditCycles() {
  const m = new Map();
  state.tx.filter(t => isCredit(t) && !t.creditSettled).forEach(t => {
    const c = cycleOf(t.date);
    const g = m.get(c.statement) || { ...c, total: 0, txs: [] };
    g.total += t.amount; g.txs.push(t); m.set(c.statement, g);
  });
  return [...m.values()].sort((a, b) => a.due.localeCompare(b.due));
}

function renderCredit() {
  const t0 = today(), cycles = creditCycles(), total = sum(cycles, c => c.total);
  const next = cycles[0];
  const s = state.settings;
  const cyclesHtml = cycles.length ? cycles.map(c => {
    const dl = daysBetween(t0, c.due), closed = t0 > c.statement;
    const status = dl < 0 ? `<span class="pill red">متأخر ${-dl} يوم</span>`
      : closed ? `<span class="pill orange">مستحق خلال ${dl} يوم</span>` : `<span class="pill gray">دورة جارية (لم يصدر الكشف)</span>`;
    return `<div class="cycle ${dl < 0 ? 'overdue' : ''}">
      <div class="cycle-head">
        <div><strong>كشف ${fmtDate(c.statement)}</strong> ← <strong>آخر موعد سداد ${fmtDate(c.due)}</strong> ${status}
          <div class="muted small">${c.txs.length} عملية</div></div>
        <div style="display:flex;gap:.5rem;align-items:center"><span class="amt" style="font-weight:700;font-size:1.1rem">${fmt(c.total)}</span>
          <button class="btn success small" data-pay="${c.statement}">✓ سداد وتصفير</button></div>
      </div>
      <details><summary>عرض العمليات</summary>${txTable(sortTx(c.txs), { actions: false })}</details>
    </div>`;
  }).join('') : '<div class="empty">🎉 لا توجد التزامات كريديت حاليًا</div>';

  const pays = state.payments.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
  $('#view-credit').innerHTML = `
    <div class="stats">
      <div class="stat orange"><div class="lbl">إجمالي التزامات الكريديت</div><div class="val">${fmt(total)}</div></div>
      <div class="stat ${next && daysBetween(t0, next.due) < 0 ? 'red' : ''}"><div class="lbl">أقرب موعد سداد</div>
        <div class="val">${next ? fmtDate(next.due) : '—'}</div>
        <div class="sub">${next ? (daysBetween(t0, next.due) >= 0 ? `متبقي ${daysBetween(t0, next.due)} يوم • ${fmt(next.total)}` : `متأخر ${-daysBetween(t0, next.due)} يوم`) : ''}</div></div>
      <div class="stat green"><div class="lbl">إجمالي ما تم سداده</div><div class="val">${fmt(sum(state.payments, p => p.amount))}</div></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>الدورات المستحقة</h2>
        <div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap">
          <label class="small">تاريخ السداد</label><input id="c-paydate" type="date" value="${t0}" style="width:auto">
          ${cycles.length ? '<button class="btn danger small" id="c-payall">تصفير كل الالتزامات</button>' : ''}
        </div></div>
      ${cyclesHtml}
    </div>
    <div class="card">
      <h2>إعدادات بطاقة الكريديت</h2>
      <div class="grid2">
        <div class="field"><label>يوم إصدار الكشف الشهري</label><input id="c-st" type="number" min="1" max="28" value="${esc(s.statementDay)}"></div>
        <div class="field"><label>يوم آخر موعد للسداد</label><input id="c-due" type="number" min="1" max="28" value="${esc(s.dueDay)}"></div>
      </div>
      <p class="muted small">مثال: لو الكشف يصدر يوم 25 وآخر موعد سداد يوم 15 من الشهر التالي، كل مشتريات الفترة من 26 إلى 25 تُسدد يوم 15 التالي.</p>
      <button class="btn primary" id="c-save">حفظ الإعدادات</button>
    </div>
    <div class="card">
      <h2>سجل السداد</h2>
      ${pays.length ? `<div class="table-wrap"><table><thead><tr><th>تاريخ السداد</th><th>المبلغ</th><th>عدد العمليات</th><th>ملاحظة</th></tr></thead>
        <tbody>${pays.map(p => `<tr><td>${fmtDate(p.date)}</td><td class="amt">${fmt(p.amount)}</td><td>${esc(p.count)}</td><td>${esc(p.note)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">لا يوجد سداد مسجل</div>'}
    </div>`;

  const pay = async (txs, note) => {
    const amount = sum(txs, t => t.amount), date = $('#c-paydate').value || t0;
    if (!confirm(`تأكيد سداد ${fmt(amount)} بتاريخ ${fmtDate(date)} وتصفير ${txs.length} عملية كريديت؟`)) return;
    await mutate('payCredit', {
      ids: txs.map(t => t.id),
      payment: { id: uid(), date, amount, count: txs.length, note }
    }, 'تم السداد وتصفير الالتزامات ✓');
  };
  $$('[data-pay]').forEach(b => b.onclick = () => {
    const c = cycles.find(x => x.statement === b.dataset.pay);
    pay(c.txs, `سداد كشف ${c.statement}`);
  });
  if ($('#c-payall')) $('#c-payall').onclick = () => pay(cycles.flatMap(c => c.txs), 'تصفير كامل');
  $('#c-save').onclick = () => {
    const st = +$('#c-st').value, due = +$('#c-due').value;
    if (!(st >= 1 && st <= 28 && due >= 1 && due <= 28)) return toast('الأيام يجب أن تكون بين 1 و 28', 'err');
    mutate('saveSettings', { settings: { ...state.settings, statementDay: st, dueDay: due } }, 'تم حفظ الإعدادات');
  };
}

/* ============================ الاقتراض ============================ */
function renderLoans() {
  const loans = sortTx(state.tx.filter(isLoan));
  const open = loans.filter(t => !t.loanSettled);
  const byCp = groupSum(open.map(t => ({ t, amount: t.amount })), r => r.t.counterparty || 'غير محدد');
  $('#view-loans').innerHTML = `
    <div class="stats">
      <div class="stat red"><div class="lbl">قروض غير مسددة</div><div class="val">${fmt(sum(open, t => t.amount))}</div><div class="sub">${open.length} قرض</div></div>
      <div class="stat green"><div class="lbl">قروض مسددة</div><div class="val">${fmt(sum(loans.filter(t => t.loanSettled), t => t.amount))}</div></div>
      <div class="stat"><div class="lbl">إجمالي ما تم اقتراضه</div><div class="val">${fmt(sum(loans, t => t.amount))}</div></div>
    </div>
    ${groupTable('المستحق لكل جهة (غير مسدد)', byCp)}
    <div class="card">
      <h2>كل القروض والسلف</h2>
      ${loans.length ? `<div class="table-wrap"><table>
        <thead><tr><th>التاريخ</th><th>النوع</th><th>الجهة</th><th>البيان</th><th>المبلغ</th><th>الحالة</th><th></th></tr></thead>
        <tbody>${loans.map(t => `<tr>
          <td class="nowrap">${fmtDate(t.date)}</td>
          <td class="nowrap">${t.kind === 'income' ? 'سلفة (إيراد)' : 'اقتراض لمصروف'}</td>
          <td>${esc(t.counterparty || '—')}</td>
          <td>${esc(t.source)}<div class="details">${t.notes ? esc(t.notes) : ''}</div></td>
          <td class="amt">${fmt(t.amount)}</td>
          <td>${t.loanSettled ? `<span class="pill green">مسدد ${fmtDate(t.loanSettled)}</span>` : '<span class="pill red">مفتوح</span>'}</td>
          <td class="actions">${t.loanSettled
            ? `<button class="btn small" data-unsettle="${t.id}">إلغاء السداد</button>`
            : `<button class="btn success small" data-settle="${t.id}">✓ تم السداد</button>`}</td>
        </tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا توجد قروض</div>'}
    </div>`;
  $$('[data-settle]').forEach(b => b.onclick = () => {
    const d = prompt('تاريخ السداد (YYYY-MM-DD):', today());
    if (d === null) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return toast('صيغة التاريخ غير صحيحة', 'err');
    mutate('settleLoan', { id: b.dataset.settle, date: d }, 'تم تسجيل السداد ✓');
  });
  $$('[data-unsettle]').forEach(b => b.onclick = () => {
    if (confirm('إلغاء حالة السداد لهذا القرض؟')) mutate('settleLoan', { id: b.dataset.unsettle, date: '' }, 'تم الإلغاء');
  });
}

/* ============================ الإعدادات ============================ */
function renderSettings() {
  const url = apiUrl(), local = localDb();
  $('#view-settings').innerHTML = `
    <div class="card">
      <h2>الربط مع Google Sheets</h2>
      <p>الوضع الحالي: ${url ? '<span class="pill green">متصل بجوجل شيت</span>' : '<span class="pill orange">محلي (المتصفح فقط)</span>'}</p>
      <div class="field"><label>رابط Apps Script Web App (ينتهي بـ /exec)</label>
        <input id="s-url" dir="ltr" placeholder="https://script.google.com/macros/s/.../exec" value="${esc(localStorage.getItem(K.api) || '')}">
        ${CFG.API_URL ? `<small class="muted">الرابط الافتراضي من config.js: <span dir="ltr">${esc(CFG.API_URL)}</span></small>` : ''}
      </div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap">
        <button class="btn primary" id="s-save">حفظ والاتصال</button>
        <button class="btn" id="s-clear">استخدام الوضع المحلي</button>
        ${url ? '<button class="btn danger" id="s-logout">تسجيل الخروج</button>' : ''}
      </div>
    </div>
    ${url && local.tx.length ? `<div class="card"><h2>نقل البيانات المحلية</h2>
      <p>يوجد ${local.tx.length} عملية محفوظة محليًا في هذا المتصفح.</p>
      <button class="btn primary" id="s-migrate">رفعها إلى جوجل شيت</button></div>` : ''}
    <div class="card">
      <h2>النسخ الاحتياطي</h2>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap">
        <button class="btn" id="s-csv">⬇️ تصدير Excel (CSV)</button>
        <button class="btn" id="s-json">⬇️ تصدير نسخة احتياطية (JSON)</button>
        <label class="btn">⬆️ استيراد نسخة JSON<input type="file" id="s-import" accept=".json" hidden></label>
      </div>
    </div>`;

  $('#s-save').onclick = async () => {
    const v = $('#s-url').value.trim();
    if (v && !/^https:\/\/script\.google\.com\/.+\/exec$/.test(v)) return toast('الرابط يجب أن يكون رابط Apps Script وينتهي بـ /exec', 'err');
    if (v) localStorage.setItem(K.api, v); else localStorage.removeItem(K.api);
    logout();
    if (apiUrl()) showLogin('أدخل كلمة المرور للاتصال بجوجل شيت');
    else { await load().catch(handleErr); renderSettings(); }
  };
  $('#s-clear').onclick = async () => {
    if (CFG.API_URL) return toast('الرابط مضبوط في config.js، احذفه من هناك لاستخدام الوضع المحلي', 'err');
    localStorage.removeItem(K.api); logout(); await load().catch(handleErr); renderSettings();
  };
  if ($('#s-logout')) $('#s-logout').onclick = () => { logout(); showLogin(); };
  if ($('#s-migrate')) $('#s-migrate').onclick = async () => {
    if (!confirm(`رفع ${local.tx.length} عملية إلى جوجل شيت؟`)) return;
    if (await mutate('bulkSave', { tx: local.tx }, 'تم رفع البيانات ✓')) {
      if (confirm('هل تريد حذف النسخة المحلية الآن؟')) localStorage.removeItem(K.local);
      renderSettings();
    }
  };
  $('#s-csv').onclick = exportCsv;
  $('#s-json').onclick = () => download(`expenses-backup-${today()}.json`,
    JSON.stringify({ tx: state.tx, payments: state.payments, settings: state.settings }, null, 2), 'application/json');
  $('#s-import').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      const tx = (d.tx || []).map(normTx);
      if (!tx.length) return toast('الملف لا يحتوي على عمليات', 'err');
      if (confirm(`استيراد ${tx.length} عملية؟ (العمليات بنفس المعرف سيتم استبدالها)`)) await mutate('bulkSave', { tx }, 'تم الاستيراد ✓');
    } catch { toast('ملف غير صالح', 'err'); }
  };
}

function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function exportCsv() {
  const head = ['التاريخ', 'النوع', 'التصنيف', 'المصدر/البيان', 'البنود', 'المبلغ', 'طريقة الدفع', 'الجهة', 'العداد', 'البنزين', 'التفويل', 'ملاحظات', 'سداد الكريديت', 'سداد القرض'];
  const rows = sortTx(state.tx).map(t => [t.date, L.kind[t.kind], txType(t), t.source, t.items.map(i => `${i.name}: ${i.amount}`).join(' | '),
    t.amount, L.method[t.method] || '', t.counterparty, t.odometer, t.fuelType, L.fullTank[t.fullTank] || '', t.notes, t.creditSettled, t.loanSettled]);
  const csv = [head, ...rows].map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  download(`expenses-${today()}.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8');
}

/* ============================ التشغيل ============================ */
async function init() {
  $('#login-form').onsubmit = onLogin;
  $$('.tabs button').forEach(b => b.onclick = () => show(b.dataset.view));
  $('#btn-refresh').onclick = () => load().catch(handleErr);

  // النموذج
  $('#tx-form').onsubmit = onSubmit;
  $$('input[name=kind]').forEach(r => r.onchange = updateFormVisibility);
  ['#f-category', '#f-method', '#f-incomeType'].forEach(s => $(s).onchange = updateFormVisibility);
  $('#f-source').oninput = updateFormVisibility;
  $('#f-amount').oninput = e => { if (e.target.value) e.target.dataset.manual = '1'; else delete e.target.dataset.manual; };
  $('#btn-add-item').onclick = () => addItemRow().querySelector('.it-name').focus();
  $('#btn-cancel-edit').onclick = () => { resetForm(); show('log'); };

  // السجل
  ['#l-search', '#l-kind', '#l-cat', '#l-method', '#l-from', '#l-to'].forEach(s => $(s).oninput = renderLog);

  // الاستعلامات
  $('#q-type').onchange = () => { fillQueryLists(); $('#q-results').innerHTML = ''; };
  $('#btn-query').onclick = runQuery;
  $('#q-item').onkeydown = e => { if (e.key === 'Enter') runQuery(); };
  $$('[data-range]').forEach(b => b.onclick = () => setRange(b.dataset.range));
  $('#q-from').value = today().slice(0, 8) + '01'; $('#q-to').value = today();

  resetForm();

  if (apiUrl() && !getPw()) return showLogin();
  showApp();
  try { await load(); } catch (e) { handleErr(e); }
}

document.addEventListener('DOMContentLoaded', init);
