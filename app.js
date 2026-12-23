'use strict';
/* =====================================================================
   مصروفاتي - تطبيق تتبع المصروفات
   يعمل محليًا (localStorage) أو مع Google Sheets عبر Apps Script
   ===================================================================== */

const CFG = window.APP_CONFIG || {};
const K = { api: 'et_api_url', pw: 'et_pw', local: 'et_local_db' };
const DEFAULT_SETTINGS = { statementDay: 25, dueDay: 15 };

let logFiltered = [];
const state = {
  tx: [], payments: [], settings: { ...DEFAULT_SETTINGS },
  editingId: null, view: 'add'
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
  ({ dashboard: renderDashboard, add: () => { updateFormVisibility(); renderWizard(); }, log: renderLog, query: () => { fillQueryLists(); }, credit: renderCredit, loans: renderLoans, settings: renderSettings }[v] || (() => { }))();
}

/* ============================ عرض صف عملية ============================ */
function txType(t) {
  return t.kind === 'expense' ? (L.category[t.category] || '') : (L.incomeType[t.incomeType] || '');
}
function txDetails(t) {
  const p = [];
  if (t.items.length) p.push('البنود: ' + t.items.map(i => `${esc(i.name)} (${num(i.amount)})`).join('، '));
  if (t.odometer !== '') p.push('العداد: ' + num(t.odometer) + ' كم');
  if (t.fuelType) p.push(t.fuelType === 'سولار' ? 'سولار' : 'بنزين ' + esc(t.fuelType));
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
      ${actions ? `<td class="actions"><button class="btn-icon" data-edit="${t.id}" title="تعديل">✎</button> <button class="btn small btn-del" data-del="${t.id}" title="حذف">🗑 حذف</button></td>` : ''}
    </tr>`).join('')}</tbody></table></div>`;
}
function bindRowActions(root) {
  root.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => editTx(b.dataset.edit));
  root.querySelectorAll('[data-del]').forEach(b => b.onclick = () => deleteTx(b.dataset.del));
}
async function deleteTx(id) {
  const t = state.tx.find(x => x.id === id); if (!t) return;
  if (!confirm(`هل تريد حذف هذه العملية نهائيًا؟\n\n${fmtDate(t.date)} — ${t.source} — ${fmt(t.amount)}`)) return;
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
  $('#dash-add').onclick = () => navTab('add');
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
  wizReset();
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
  Object.assign(wiz, { step: 'review', kindPicked: true, typePicked: true, methodPicked: true, returnTo: '', carType: '', liters: '', legacySource: '', itemsOpen: t.items.length > 0 });
  if (t.kind === 'expense' && (t.category || 'other') !== 'other') {
    const p = parseCarSource(t.source);
    wiz.carType = p.type; wiz.liters = p.liters; wiz.legacySource = p.legacy;
    $('#f-liters').value = p.liters;
    if (p.type === 'بنزين' && !t.fuelType) { const m = String(t.source || '').match(/^بنزين\s+(80|92|95)/); if (m) $('#f-fuelType').value = m[1]; else if (String(t.source).trim() === 'سولار') $('#f-fuelType').value = 'سولار'; }
  }
  renderWizard();
  navSync(true);
}

async function onSubmit(e) {
  e.preventDefault();
  const kind = formKind();
  const its = kind === 'expense' ? readItems() : [];
  if (its.some(i => !i.name)) return toast('أدخل اسم كل بند فرعي', 'err');
  let amount = Number($('#f-amount').value);
  if (!amount && its.length) amount = sum(its, i => i.amount);
  if (!(amount > 0)) return toast('أدخل مبلغًا صحيحًا', 'err');
  let source = $('#f-source').value.trim();
  const flow = wizFlow();
  if (flow === 'car') source = buildCarSource();
  if (flow === 'income' && $('#f-incomeType').value === 'advance' && (!source || source === 'سلفة')) source = $('#f-counterparty').value.trim() || 'سلفة';
  if (flow === 'income' && !source) source = L.incomeType[$('#f-incomeType').value] || 'إيراد';
  if (!source) return toast(flow === 'general' ? 'اكتب جهة الإنفاق' : 'أدخل المصدر / البيان', 'err');
  if (flow === 'income' && $('#f-incomeType').value === 'advance' && !$('#f-counterparty').value.trim()) return toast('اكتب الجهة المُسلِّفة', 'err');

  const itemsSum = sum(its, i => i.amount);
  if (its.length && itemsSum > 0 && Math.abs(itemsSum - amount) > 0.009 &&
    !confirm(`إجمالي البنود (${fmt(itemsSum)}) لا يساوي المبلغ الإجمالي (${fmt(amount)}). هل تريد الحفظ على أي حال؟`)) return;

  const old = state.editingId ? state.tx.find(t => t.id === state.editingId) : null;
  const cat = $('#f-category').value, method = $('#f-method').value, inc = $('#f-incomeType').value;
  const isCar = kind === 'expense' && cat !== 'other';
  const isFuel = isCar && (flow === 'car' ? wiz.carType === 'بنزين' : /بنزين|سولار/.test(source));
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
    navToBase(() => { resetForm(); show(old ? 'log' : 'add'); if (old) navSync(true); else navReplace(); });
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
  logFiltered = list;
  const xb = $('#btn-xlsx'); if (xb) xb.onclick = () => exportXlsx(logFiltered);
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
        <button class="btn success" id="s-xlsx">⬇️ تصدير Excel (.xlsx)</button>
        <button class="btn" id="s-csv">⬇️ تصدير CSV</button>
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
  $('#s-xlsx').onclick = () => exportXlsx(state.tx);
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

/* ============================ معالج الإضافة (أزرار وخطوات) ============================ */
/*
  المسارات:
  - مصروف ← مصروفات : المبلغ ← جهة الإنفاق (+ تقسيم على بنود) ← طريقة الدفع والتاريخ ← مراجعة
  - مصروف ← لادا/لوجان: نوع مصروف السيارة ← التفاصيل ← طريقة الدفع والتاريخ ← مراجعة
  - إيراد ← راتب/هدية/سلفة: المبلغ ← الجهة (+ الجهة المُسلِّفة للسلفة) والملاحظات والتاريخ ← مراجعة
  كل البيانات تُحفظ في نفس حقول الشيت الحالية (source / items / notes / counterparty / odometer / fuelType / fullTank)
*/
const wiz = {
  step: 'root', kindPicked: false, typePicked: false,
  carType: '', liters: '', itemsOpen: false, returnTo: '', methodPicked: false, legacySource: ''
};
const wizKind = () => formKind();
const wizIsExp = () => wizKind() === 'expense';
const wizFlow = () => !wizIsExp() ? 'income' : ($('#f-category').value === 'other' ? 'general' : 'car');
const wizSeq = () => wizFlow() === 'car' ? ['cartype', 'details', 'pay', 'review']
  : wizFlow() === 'general' ? ['amount', 'details', 'pay', 'review'] : ['amount', 'details', 'review'];
const wizFirstStep = () => wizSeq()[0];

L.method = { cash: 'كاش', debit: 'فيزا ديبت', prepaid: 'فيزا مسبقة الدفع', credit: 'كريديت', instapay: 'إنستاباي صادر', loan: 'اقتراض' };

const CAT_BTN = { other: ['🧾', 'مصروفات'], lada: ['🚗', 'لادا'], logan: ['🚙', 'لوجان'] };
const INC_BTN = { salary: ['💼', 'راتب'], gift: ['🎁', 'هدية'], advance: ['🤝', 'سلفة'] };
const METHOD_BTN = { cash: '💵', debit: '💳', prepaid: '💳', credit: '🏦', instapay: '📲', loan: '🤝' };
const CAR_TYPES = [['⛽', 'بنزين'], ['🛢️', 'زيت وفلتر'], ['🔧', 'صيانة وقطع غيار'], ['🛞', 'كاوتش'], ['🧽', 'غسيل'],
  ['📄', 'رخصة وتأمين'], ['🚨', 'مخالفات'], ['🅿️', 'ركنة'], ['🏠', 'جراج'], ['➕', 'أخرى']];
const FUEL_TYPES = ['80', '92', '95', 'سولار'];
const FUEL_LBL = v => v === 'سولار' ? 'سولار' : 'بنزين ' + v;
const ARROW_OUT = '<svg class="wiz-arrow" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="#dc2626" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>';
const ARROW_IN = '<svg class="wiz-arrow" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="#16a34a" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 7 7 17"/><path d="M7 8v9h9"/></svg>';

/* ---- توافق مصروفات السيارات القديمة مع الأنواع الجديدة ---- */
function mapOldCarType(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  if (CAR_TYPES.some(([, n]) => n === s)) return s;
  if (/^بنزين/.test(s)) return 'بنزين';
  if (/زيت|فلتر|فلاتر/.test(s)) return 'زيت وفلتر';
  if (/كاوتش|إطار|اطار/.test(s)) return 'كاوتش';
  if (/غسيل/.test(s)) return 'غسيل';
  if (/مخالف/.test(s)) return 'مخالفات';
  if (/رخص|ترخيص|تأمين/.test(s)) return 'رخصة وتأمين';
  if (/ركنة|انتظار/.test(s)) return 'ركنة';
  if (/جراج/.test(s)) return 'جراج';
  if (/صيانة|قطع غيار/.test(s)) return 'صيانة وقطع غيار';
  return 'أخرى';
}
// يفصل وصف السيارة المخزّن في source إلى: النوع + عدد اللترات + البيان الأصلي (للسجلات القديمة)
function parseCarSource(src) {
  let s = String(src || '').trim(), liters = '';
  const m = s.match(/\s+—\s+([\d.]+)\s*لتر/);
  if (m) { liters = m[1]; s = s.replace(m[0], ''); }
  s = s.replace(/\s*\(فوّلت للآخر\)\s*$/, '').trim();
  if (/^بنزين(\s+(80|92|95))?$/.test(s) || s === 'سولار') return { type: 'بنزين', liters, legacy: '' };
  const type = mapOldCarType(s);
  return { type, liters, legacy: s === type ? '' : s };
}
function buildCarSource() {
  const type = wiz.carType || 'أخرى';
  if (type !== 'بنزين') return wiz.legacySource && type === 'أخرى' ? wiz.legacySource : type;
  const ft = $('#f-fuelType').value, lt = String(wiz.liters || '').trim();
  let s = ft ? FUEL_LBL(ft) : 'بنزين';
  if (lt && Number(lt) > 0) s += ` — ${num(lt)} لتر`;
  if ($('#f-fullTank').value === 'yes') s += ' (فوّلت للآخر)';
  return s;
}

function wizPark() {
  const store = $('#wiz-store');
  ['#items-list', '#items-total', '#odo-hint'].forEach(s => { const el = $(s); if (el && el.parentElement !== store) store.appendChild(el); });
}
function wizStateCopy() {
  return { step: wiz.step, kindPicked: wiz.kindPicked, typePicked: wiz.typePicked, carType: wiz.carType, liters: wiz.liters,
    itemsOpen: wiz.itemsOpen, returnTo: wiz.returnTo, methodPicked: wiz.methodPicked, legacySource: wiz.legacySource };
}
function wizReset() {
  Object.assign(wiz, { step: 'root', kindPicked: false, typePicked: false, carType: '', liters: '', itemsOpen: false, returnTo: '', methodPicked: false, legacySource: '' });
  $('#f-liters').value = '';
  renderWizard();
}
function wizTypeLabel() {
  if (!wiz.kindPicked || !wiz.typePicked) return '';
  return wizIsExp() ? (CAT_BTN[$('#f-category').value] || ['', ''])[1] : (INC_BTN[$('#f-incomeType').value] || ['', ''])[1];
}
function wizSyncInputs() {
  const b = $('#wiz-body');
  if (!b) return;
  const a = b.querySelector('#w-amount'); if (a) { $('#f-amount').value = a.value; if (a.value) $('#f-amount').dataset.manual = '1'; }
  const s = b.querySelector('#w-source'); if (s) $('#f-source').value = s.value;
  const n = b.querySelector('#w-notes'); if (n) $('#f-notes').value = n.value;
  const o = b.querySelector('#w-odo'); if (o) $('#f-odometer').value = o.value;
  const c = b.querySelector('#w-cp'); if (c) $('#f-counterparty').value = c.value;
  const l = b.querySelector('#w-liters'); if (l) { wiz.liters = l.value; $('#f-liters').value = l.value; }
  const d = b.querySelector('#w-date'); if (d && d.value) $('#f-date').value = d.value;
}

// الانتقال لخطوة (يسجّلها في سجل المتصفح ليعمل زر الرجوع في الموبايل)
function wizGo(step, { push = true } = {}) {
  wizSyncInputs();
  wiz.step = step;
  renderWizard();
  window.scrollTo(0, 0);
  if (push) navSync(true);
}
function wizNext() {
  const seq = wizSeq(), i = seq.indexOf(wiz.step);
  if (wiz.returnTo === 'review' && wiz.step !== 'review') { wiz.returnTo = ''; wizGo('review'); return; }
  wizGo(seq[Math.min(i + 1, seq.length - 1)]);
}
function wizPrev() {
  wizSyncInputs();
  if (navDepth > 0) { history.back(); return; }
  const seq = wizSeq(), i = seq.indexOf(wiz.step);
  wiz.step = i > 0 ? seq[i - 1] : 'root';
  if (wiz.step === 'root') wiz.typePicked = false;
  renderWizard();
}

function renderWizard() {
  if (!$('#wiz-body')) return;
  wizSyncInputs();
  wizPark();
  const editing = !!state.editingId;
  $('#add-head').classList.toggle('hidden', !editing);
  $('#wiz-progress').innerHTML = '';
  $('#wiz-chips').innerHTML = '';
  if (wiz.step !== 'root' && !wizSeq().includes(wiz.step)) wiz.step = wizFirstStep();

  const body = $('#wiz-body');
  const fn = { root: wizRoot, cartype: wizCarType, amount: wizAmount, details: wizDetails, pay: wizPay, review: wizReview }[wiz.step] || wizRoot;
  body.innerHTML = fn();
  ({ root: bindRoot, cartype: bindCarType, amount: bindAmount, details: bindDetails, pay: bindPay, review: bindReview }[wiz.step] || bindRoot)();
}

const prevNextHtml = (nextLabel = 'التالي') => `<div class="wiz-nav">
  <button type="button" class="btn ghost wiz-prev">السابق</button>
  <button type="button" id="w-next" class="btn primary">${nextLabel}</button></div>`;
function bindPrev() { $$('#wiz-body .wiz-prev').forEach(b => b.onclick = wizPrev); }

/* ---- الشاشة الرئيسية: مصروف / إيراد ---- */
function wizRoot() {
  const k = wizKind();
  let h = `<div class="wiz-kind">
    <button type="button" class="wiz-big exp ${wiz.kindPicked && k === 'expense' ? 'sel' : ''}" data-kind="expense">${ARROW_OUT}<span>مصروف</span></button>
    <button type="button" class="wiz-big inc ${wiz.kindPicked && k === 'income' ? 'sel' : ''}" data-kind="income">${ARROW_IN}<span>إيراد</span></button>
  </div>`;
  if (wiz.kindPicked) {
    const opts = k === 'expense' ? CAT_BTN : INC_BTN;
    h += `<div class="wiz-choices three">` +
      Object.entries(opts).map(([v, [ic, n]]) => `<button type="button" class="wiz-choice" data-type="${v}"><span class="ic">${ic}</span><span>${n}</span></button>`).join('') +
      `</div>
      <div class="wiz-cancel-wrap"><button type="button" id="w-cancel-kind" class="wiz-cancel" title="إلغاء" aria-label="إلغاء الاختيار">✕</button></div>`;
  }
  return h;
}
function bindRoot() {
  $$('#wiz-body [data-kind]').forEach(b => b.onclick = () => {
    const nk = b.dataset.kind;
    if (wiz.kindPicked && nk === wizKind()) return;
    if (wiz.kindPicked && nk !== wizKind()) {
      wiz.typePicked = false; $('#f-source').value = ''; $('#f-counterparty').value = '';
      wiz.carType = ''; wiz.liters = ''; wiz.legacySource = '';
    }
    const wasPicked = wiz.kindPicked;
    $(`input[name=kind][value=${nk}]`).checked = true;
    wiz.kindPicked = true;
    renderWizard();
    if (!wasPicked) navSync(true);
  });
  $$('#wiz-body [data-type]').forEach(b => b.onclick = () => {
    if (wizIsExp()) $('#f-category').value = b.dataset.type; else $('#f-incomeType').value = b.dataset.type;
    wiz.typePicked = true;
    wiz.carType = ''; wiz.returnTo = ''; wiz.legacySource = '';
    if (!$('#f-date').value) $('#f-date').value = today();
    updateFormVisibility();
    wizGo(wizFirstStep());
  });
  const c = $('#w-cancel-kind');
  if (c) c.onclick = () => {
    wizSyncInputs();
    if (navDepth > 0) history.back();
    else { wiz.kindPicked = false; renderWizard(); }
  };
}

/* ---- السيارة: نوع مصروف السيارة ---- */
function wizCarType() {
  const cur = wiz.carType;
  return `<div class="wiz-q">${esc(L.category[$('#f-category').value])} — نوع المصروف</div>
    <div class="wiz-choices tiles">` +
    CAR_TYPES.map(([ic, n]) => `<button type="button" class="wiz-choice tile ${cur === n ? 'sel' : ''}" data-cartype="${esc(n)}"><span class="ic">${ic}</span><span>${n}</span></button>`).join('') +
    `</div>
    <button type="button" class="btn ghost wiz-prev wiz-back">السابق</button>`;
}
function bindCarType() {
  bindPrev();
  $$('#wiz-body [data-cartype]').forEach(b => b.onclick = () => {
    const t = b.dataset.cartype;
    if (wiz.carType && wiz.carType !== t) { $('#f-fuelType').value = ''; $('#f-fullTank').value = ''; wiz.liters = ''; $('#f-liters').value = ''; }
    if (wiz.carType !== t) wiz.legacySource = '';
    wiz.carType = t;
    if (t !== 'بنزين') { $('#f-fuelType').value = ''; $('#f-fullTank').value = ''; }
    wizNext();
  });
}

/* ---- المبلغ ---- */
function wizAmount() {
  return `<div class="wiz-q">المبلغ (ج.م)</div>
    <input id="w-amount" class="wiz-amount" type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00" value="${esc($('#f-amount').value)}">
    ${prevNextHtml()}`;
}
function bindAmount() {
  bindPrev();
  const a = $('#w-amount');
  setTimeout(() => { a.focus(); a.select(); }, 50);
  const go = () => { const v = Number(a.value); if (!(v > 0)) { toast('أدخل مبلغًا صحيحًا', 'err'); a.focus(); return; } $('#f-amount').value = a.value; $('#f-amount').dataset.manual = '1'; wizNext(); };
  $('#w-next').onclick = go;
  a.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
}

/* ---- التاريخ مع زر «اليوم» ---- */
function dateFieldHtml() {
  const d = $('#f-date').value || today();
  return `<div class="field wiz-mt"><label for="w-date">التاريخ</label>
    <div class="wiz-date-row"><input id="w-date" type="date" value="${esc(d)}"><button type="button" id="w-today" class="btn wiz-today">اليوم</button></div></div>`;
}
function bindDateField() {
  const d = $('#w-date'); if (!d) return;
  d.onchange = () => { if (d.value) $('#f-date').value = d.value; };
  $('#w-today').onclick = () => { d.value = today(); $('#f-date').value = today(); };
}

/* ---- التفاصيل ---- */
function recurringItems() {
  const count = new Map();
  state.tx.filter(t => t.kind === 'expense').forEach(t => t.items.forEach(i => {
    const n = String(i.name || '').trim(); if (!n) return;
    const k = norm(n); const g = count.get(k) || { name: n, c: 0 }; g.c++; count.set(k, g);
  }));
  const all = [...count.values()].sort((a, b) => b.c - a.c);
  const rep = all.filter(g => g.c >= 2);
  return (rep.length ? rep : all).slice(0, 12).map(g => g.name);
}
function renderItemSuggest() {
  const box = $('#w-item-sugg'); if (!box) return;
  const names = recurringItems();
  box.innerHTML = names.length ? `<div class="muted small">بنود متكررة سابقًا:</div><div class="wiz-taps">` +
    names.map(n => `<button type="button" class="wiz-tap" data-item="${esc(n)}">${esc(n)}</button>`).join('') + `</div>` : '';
  box.querySelectorAll('[data-item]').forEach(b => b.onclick = () => {
    const empty = $$('#items-list .item-row').find(r => !r.querySelector('.it-name').value.trim());
    const row = empty || addItemRow();
    row.querySelector('.it-name').value = b.dataset.item;
    row.querySelector('.it-amount').focus();
  });
}
function renderSplit() {
  const slot = $('#w-split'); if (!slot) return;
  if (!wiz.itemsOpen) {
    slot.innerHTML = `<button type="button" id="w-split-open" class="wiz-split-btn">➕ تقسيم المصروف على بنود <span class="muted">(اختياري)</span></button>`;
    $('#w-split-open').onclick = () => { wiz.itemsOpen = true; renderSplit(); const r = $$('#items-list .item-row')[0] || addItemRow(); r.querySelector('.it-name').focus(); };
    return;
  }
  slot.innerHTML = `<div class="wiz-split open">
    <div class="sub-head"><strong>تقسيم المصروف على بنود</strong><button type="button" id="w-add-item" class="btn small">+ بند</button></div>
    <div id="w-items-slot"></div>
    <div id="w-item-sugg" class="wiz-mt"></div>
  </div>`;
  const s = $('#w-items-slot'); s.appendChild($('#items-list')); s.appendChild($('#items-total'));
  if (!$$('#items-list .item-row').length) addItemRow();
  $('#w-add-item').onclick = () => addItemRow().querySelector('.it-name').focus();
  renderItemSuggest();
}

function wizDetails() {
  const flow = wizFlow();
  if (flow === 'income') {
    const adv = $('#f-incomeType').value === 'advance';
    let h = adv ? '' : `<div class="field"><label for="w-source">الجهة <span class="muted">(اختياري)</span></label>
      <input id="w-source" placeholder="مثال: الشركة، اسم الشخص..." value="${esc($('#f-source').value)}" autocomplete="off"></div>`;
    if (adv) h += `<div class="field wiz-lender"><label for="w-cp">الجهة المُسلِّفة</label>
      <input id="w-cp" placeholder="اسم الشخص / الجهة التي أعطتك السلفة" value="${esc($('#f-counterparty').value)}" autocomplete="off"></div>`;
    h += `<div class="field wiz-mt"><label for="w-notes">ملاحظات <span class="muted">(اختياري)</span></label>
      <input id="w-notes" placeholder="اختياري" value="${esc($('#f-notes').value)}"></div>`;
    return h + dateFieldHtml() + prevNextHtml();
  }
  if (flow === 'general') {
    return `<div class="field"><label for="w-source">جهة الإنفاق</label>
      <input id="w-source" placeholder="" value="${esc($('#f-source').value)}" autocomplete="off"></div>
      <div id="w-split"></div>` + prevNextHtml();
  }
  // سيارة
  const fuel = wiz.carType === 'بنزين';
  const ft = $('#f-fuelType').value, full = $('#f-fullTank').value === 'yes';
  let h = `<div class="wiz-q">${esc(L.category[$('#f-category').value])} — ${esc(wiz.carType || '')}</div>`;
  if (fuel) {
    h += `<div class="field"><label>نوع البنزين</label><div class="wiz-taps fuel-taps">` +
      FUEL_TYPES.map(v => `<button type="button" class="wiz-tap ${ft === v ? 'sel' : ''}" data-fuel="${v}">${FUEL_LBL(v)}</button>`).join('') + `</div></div>`;
  }
  // مصفوفة 2×2: المبلغ | عدد اللترات — فوّلت للآخر | قراءة العداد
  h += `<div class="wiz-grid2">
    <div class="field"><label for="w-amount">المبلغ (ج.م)</label>
      <input id="w-amount" class="wiz-cell-input" type="number" inputmode="decimal" min="0" step="0.01" placeholder="" autocomplete="off" value="${esc($('#f-amount').value)}"></div>`;
  if (fuel) {
    h += `<div class="field"><label for="w-liters">عدد اللترات</label>
      <input id="w-liters" class="wiz-cell-input" type="number" inputmode="decimal" min="0" step="0.01" placeholder="" autocomplete="off" value="${esc(wiz.liters)}"></div>
    <div class="field"><label>التفويل</label>
      <label class="check wiz-full"><input id="w-full" type="checkbox" ${full ? 'checked' : ''}> فوّلت للآخر</label></div>`;
  }
  h += `<div class="field"><label for="w-odo">قراءة العداد <span class="muted">(اختياري)</span></label>
      <input id="w-odo" class="wiz-cell-input" type="number" min="0" step="1" inputmode="numeric" placeholder="" autocomplete="off" value="${esc($('#f-odometer').value)}"></div>
  </div>
  <small id="w-odo-hint-slot" class="muted wiz-odo-hint"></small>
  <div class="field wiz-mt"><label for="w-notes">ملاحظات أخرى <span class="muted">(اختياري)</span></label>
      <input id="w-notes" placeholder="اختياري" value="${esc($('#f-notes').value)}"></div>`;
  return h + prevNextHtml();
}
function bindDetails() {
  bindPrev();
  updateFormVisibility();
  bindDateField();
  const flow = wizFlow();
  if (flow === 'general') renderSplit();
  if (flow === 'car') {
    const hs = $('#w-odo-hint-slot'); if (hs) hs.appendChild($('#odo-hint'));
    $$('#wiz-body [data-fuel]').forEach(b => b.onclick = () => {
      wizSyncInputs();
      $('#f-fuelType').value = $('#f-fuelType').value === b.dataset.fuel ? '' : b.dataset.fuel;
      $$('#wiz-body [data-fuel]').forEach(x => x.classList.toggle('sel', x.dataset.fuel === $('#f-fuelType').value));
    });
    const f = $('#w-full'); if (f) f.onchange = () => { $('#f-fullTank').value = f.checked ? 'yes' : ''; };
  }
  const go = () => {
    wizSyncInputs();
    if (flow === 'car') {
      const v = Number($('#f-amount').value);
      if (!(v > 0)) { toast('أدخل مبلغًا صحيحًا', 'err'); $('#w-amount').focus(); return; }
    }
    if (flow === 'general') {
      if (!$('#f-source').value.trim()) { toast('اكتب جهة الإنفاق', 'err'); $('#w-source').focus(); return; }
      if (readItems().some(i => !i.name)) return toast('أدخل اسم كل بند', 'err');
    }
    if (flow === 'income' && $('#f-incomeType').value === 'advance' && !$('#f-counterparty').value.trim()) {
      toast('اكتب الجهة المُسلِّفة', 'err'); $('#w-cp').focus(); return;
    }
    if (flow === 'income' && !$('#f-date').value) $('#f-date').value = today();
    wizNext();
  };
  $('#w-next').onclick = go;
  $$('#wiz-body input').forEach(inp => inp.addEventListener('keydown', e => { if (e.key === 'Enter' && inp.type !== 'date') { e.preventDefault(); go(); } }));
  if (flow === 'general') setTimeout(() => { const s = $('#w-source'); if (s) s.focus(); }, 50);
  if (flow === 'car') setTimeout(() => { const a = $('#w-amount'); if (a && !a.value) a.focus(); }, 50);
}

/* ---- طريقة الدفع والتاريخ ---- */
function wizPay() {
  const m = $('#f-method').value, picked = wiz.methodPicked;
  let h = `<div class="wiz-q">طريقة الدفع</div><div class="wiz-choices three">` +
    Object.entries(L.method).map(([v, n]) => `<button type="button" class="wiz-choice tile ${picked && m === v ? 'sel' : ''}" data-method="${v}"><span class="ic">${METHOD_BTN[v]}</span><span>${n}</span></button>`).join('') + `</div>`;
  if (picked && m === 'loan') h += `<div class="field wiz-mt"><label for="w-cp">المُقرض (اقترضت من؟) <span class="muted">(اختياري)</span></label><input id="w-cp" placeholder="اسم الشخص / الجهة" value="${esc($('#f-counterparty').value)}"></div>`;
  h += dateFieldHtml();
  return h + prevNextHtml();
}
function bindPay() {
  bindPrev();
  bindDateField();
  $$('#wiz-body [data-method]').forEach(b => b.onclick = () => {
    wizSyncInputs();
    if ($('#f-method').value !== b.dataset.method && b.dataset.method !== 'loan' && $('#f-method').value === 'loan') $('#f-counterparty').value = '';
    $('#f-method').value = b.dataset.method; wiz.methodPicked = true;
    renderWizard();
  });
  $('#w-next').onclick = () => {
    wizSyncInputs();
    if (!wiz.methodPicked) return toast('اختر طريقة الدفع', 'err');
    if (!$('#f-date').value) $('#f-date').value = today();
    wizNext();
  };
}

/* ---- المراجعة ---- */
function wizReview() {
  const exp = wizIsExp(), flow = wizFlow();
  const its = exp ? readItems() : [];
  const adv = !exp && $('#f-incomeType').value === 'advance';
  const loan = exp && $('#f-method').value === 'loan';
  const rows = [
    ['root', 'النوع', `${exp ? 'مصروف' : 'إيراد'} • ${wizTypeLabel()}`],
    [flow === 'car' ? 'details' : 'amount', 'المبلغ', fmt(Number($('#f-amount').value))],
  ];
  if (flow === 'car') {
    rows.push(['cartype', 'نوع مصروف السيارة', wiz.carType || '—']);
    if (wiz.carType === 'بنزين') {
      if ($('#f-fuelType').value) rows.push(['details', 'نوع البنزين', FUEL_LBL($('#f-fuelType').value)]);
      if (wiz.liters && Number(wiz.liters) > 0) rows.push(['details', 'عدد اللترات', num(wiz.liters) + ' لتر' + ($('#f-fullTank').value === 'yes' ? ' (فوّلت للآخر)' : '')]);
      else if ($('#f-fullTank').value === 'yes') rows.push(['details', 'التفويل', 'فوّلت للآخر']);
    }
    if ($('#f-odometer').value !== '') rows.push(['details', 'قراءة العداد', num($('#f-odometer').value) + ' كم']);
    if (wiz.legacySource) rows.push(['details', 'البيان الأصلي', wiz.legacySource]);
  }
  if (flow === 'general') {
    rows.push(['details', 'جهة الإنفاق', $('#f-source').value.trim()]);
    if (its.length) rows.push(['details', 'البنود', its.map(i => `${i.name} (${num(i.amount)})`).join('، ')]);
  }
  if (flow === 'income') {
    if (!adv) rows.push(['details', 'الجهة', $('#f-source').value.trim() || '—']);
    if (adv) rows.push(['details', 'الجهة المُسلِّفة', $('#f-counterparty').value.trim() || '—']);
  }
  if ($('#f-notes').value.trim()) rows.push(['details', 'ملاحظات', $('#f-notes').value.trim()]);
  if (exp) rows.push(['pay', 'طريقة الدفع', wiz.methodPicked ? (L.method[$('#f-method').value] || '') : '—']);
  if (loan && $('#f-counterparty').value.trim()) rows.push(['pay', 'المُقرض', $('#f-counterparty').value.trim()]);
  rows.push([exp ? 'pay' : 'details', 'التاريخ', fmtDate($('#f-date').value || today())]);
  const saveLbl = state.editingId ? '💾 حفظ التعديل' : exp ? '💾 حفظ المصروف' : '💾 حفظ الإيراد';
  return `<div class="wiz-q">${state.editingId ? 'راجع التعديل قبل الحفظ' : 'راجع العملية قبل الحفظ'}</div>
    <div class="wiz-summary ${exp ? 'exp' : 'inc'}">` + rows.map(([s, l, v]) =>
      `<button type="button" class="wiz-srow" data-jump="${s}"><span class="muted">${esc(l)}</span><strong>${esc(v || '—')}</strong><span class="wiz-edit">✎</span></button>`).join('') +
    `</div>
    <button type="button" id="w-save" class="btn ${exp ? 'danger' : 'success'} block wiz-next">${saveLbl}</button>
    <button type="button" id="w-cancel" class="btn ghost block wiz-cancel-save">إلغاء</button>`;
}
function bindReview() {
  $$('#wiz-body [data-jump]').forEach(b => b.onclick = () => {
    const s = b.dataset.jump;
    if (s === 'root') {
      if (state.editingId) return;
      wiz.returnTo = 'review'; wiz.typePicked = false; wizGo('root'); return;
    }
    wiz.returnTo = 'review';
    wizGo(s);
  });
  $('#w-save').onclick = () => $('#tx-form').requestSubmit();
  $('#w-cancel').onclick = () => {
    const wasEdit = !!state.editingId;
    navToBase(() => { resetForm(); show(wasEdit ? 'log' : 'add'); navReplace(); });
  };
}

/* ============================ زر الرجوع في الموبايل ============================ */
let navDepth = 0, navPending = null, navReady = false;
function navSnap() {
  return { et: 1, view: state.view, wiz: wizStateCopy(), editingId: state.editingId, kind: formKind(), cat: $('#f-category').value, inc: $('#f-incomeType').value };
}
function navReplace() { if (navReady) history.replaceState(navSnap(), ''); }
function navSync(push) {
  if (!navReady) return;
  if (push) { history.pushState(navSnap(), ''); navDepth++; }
  else navReplace();
}
function navIsBase() { return state.view === 'add' && wiz.step === 'root' && !wiz.kindPicked && !state.editingId; }
// يرجع لقاعدة السجل (إضافة في حالتها الأولى) ثم ينفّذ fn
function navToBase(fn) {
  if (navDepth <= 0) { fn(); return; }
  const n = navDepth; navDepth = 0;
  navPending = fn;
  history.go(-n);
}
window.addEventListener('popstate', e => {
  if (navPending) { const fn = navPending; navPending = null; wizSyncInputs(); fn(); return; }
  navDepth = Math.max(0, navDepth - 1);
  wizSyncInputs();
  const s = e.state;
  if (!s || !s.et) { resetForm(); show('add'); return; }
  restoreNav(s);
});
function restoreNav(s) {
  const editing = s.editingId && state.tx.some(t => t.id === s.editingId) ? s.editingId : null;
  if (state.editingId && !editing) resetForm();
  state.editingId = editing;
  $('#btn-cancel-edit').classList.toggle('hidden', !editing);
  if (s.kind) $(`input[name=kind][value=${s.kind}]`).checked = true;
  if (s.cat) $('#f-category').value = s.cat;
  if (s.inc) $('#f-incomeType').value = s.inc;
  if (s.wiz) Object.assign(wiz, s.wiz);
  state.view = s.view || 'add';
  $$('.view').forEach(v => v.classList.toggle('hidden', v.id !== 'view-' + state.view));
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));
  renderView(state.view);
  window.scrollTo(0, 0);
}
function navTab(view) {
  wizSyncInputs();
  if (view === 'add') {
    if (navIsBase() && navDepth === 0) { show('add'); return; }
    if (state.editingId) {
      navToBase(() => { resetForm(); show('add'); navReplace(); });
      return;
    }
    // من خطوة داخل الإضافة أو من تعديل: العودة لحالة الإضافة الأولى. من تبويب آخر: العودة للإضافة كما تُركت؟
    // المطلوب: زر الرجوع في تبويب رئيسي يعود إلى الرئيسية (إضافة)
    if (state.view !== 'add' && navDepth > 0) { history.back(); return; }
    navToBase(() => { wiz.step = 'root'; wiz.kindPicked = false; wiz.typePicked = false; show('add'); navReplace(); });
    return;
  }
  if (state.view === view) return;
  if (state.editingId) { resetForm(); }
  if (navDepth === 0) { show(view); navSync(true); return; }
  if (navDepth === 1 && state.view !== 'add') { show(view); navReplace(); return; }
  navToBase(() => { show(view); navSync(true); });
}

/* ============================ تصدير Excel (.xlsx) — بدون مكتبات خارجية ============================ */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipStore(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let offset = 0;
  const d = new Date(), dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  files.forEach(f => {
    const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + data.length;
  });
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
const xmlEsc = s => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const colName = i => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
// أنماط الخلايا
const XS = { text: 0, header: 1, amount: 2, int: 4, title: 5, label: 6, total: 7, totalLabel: 8 };
function sheetXml(sh) {
  const rows = sh.rows, widths = sh.widths || [];
  const body = rows.map((r, ri) => `<row r="${ri + 1}"${ri === 0 && sh.header !== false ? ' ht="22" customHeight="1"' : ''}>` + r.map((v, ci) => {
    const ref = colName(ci) + (ri + 1);
    let val = v, st = 0;
    if (v && typeof v === 'object') { val = v.v; st = v.s || 0; }
    else if (ri === 0 && sh.header !== false) st = XS.header;
    const sa = st ? ` s="${st}"` : '';
    if (typeof val === 'number' && isFinite(val)) return `<c r="${ref}"${sa}><v>${val}</v></c>`;
    if (val === '' || val == null) return st ? `<c r="${ref}"${sa}/>` : '';
    return `<c r="${ref}" t="inlineStr"${sa}><is><t xml:space="preserve">${xmlEsc(val)}</t></is></c>`;
  }).join('') + '</row>').join('');
  const cols = widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
  const freeze = sh.freeze !== false ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' : '';
  const nCols = Math.max(1, ...rows.map(r => r.length));
  const filter = sh.filter !== false && rows.length ? `<autoFilter ref="A1:${colName(nCols - 1)}${rows.length}"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView rightToLeft="1" workbookViewId="0"${sh.active ? ' tabSelected="1"' : ''}>${freeze}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/>${cols}<sheetData>${body}</sheetData>${filter}<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}
const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="#,##0"/></numFmts><fonts count="4"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FF1D2433"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="14"/><color rgb="FF2F6BFF"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCE6FF"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF3E0"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFBFC7D6"/></left><right style="thin"><color rgb="FFBFC7D6"/></right><top style="thin"><color rgb="FFBFC7D6"/></top><bottom style="thin"><color rgb="FFBFC7D6"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="9"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="3" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/><xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
function buildXlsx(sheets) {
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: STYLES_XML },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(Object.assign({}, s, { active: i === 0 })) }))
  ];
  return zipStore(files);
}
function txNotesExport(t) {
  const p = [];
  if (t.items.length) p.push('البنود: ' + t.items.map(i => `${i.name} (${num(i.amount)})`).join('، '));
  if (t.odometer !== '') p.push('العداد: ' + num(t.odometer) + ' كم');
  if (t.counterparty) p.push((t.kind === 'income' ? 'الجهة المُسلِّفة: ' : 'المُقرض: ') + t.counterparty);
  if (t.notes) p.push(t.notes);
  return p.join(' | ');
}
function exportXlsx(list) {
  const all = sortTx(list || state.tx);
  const amt = v => ({ v: Number(v) || 0, s: XS.amount });
  const itemsTxt = t => t.items.map(i => `${i.name} (${num(i.amount)})`).join('، ');
  const odo = t => t.odometer === '' || t.odometer == null ? '' : { v: Number(t.odometer), s: XS.int };
  const mainHead = ['التاريخ', 'النوع', 'التصنيف', 'الوصف/الجهة', 'طريقة الدفع', 'المبلغ', 'البنود', 'الجهة المُسلِّفة / المُقرض', 'قراءة العداد', 'ملاحظات'];
  const mainRow = t => [t.date, L.kind[t.kind] || t.kind, txType(t), t.source || '', t.kind === 'expense' ? (L.method[t.method] || '') : '',
    amt(t.amount), itemsTxt(t), t.counterparty || '', odo(t), t.notes || ''];

  const exp = all.filter(t => t.kind === 'expense'), inc = all.filter(t => t.kind === 'income');
  const expHead = ['التاريخ', 'التصنيف', 'جهة الإنفاق / البيان', 'طريقة الدفع', 'المبلغ', 'البنود', 'المُقرض', 'ملاحظات'];
  const expRow = t => [t.date, txType(t), t.source || '', L.method[t.method] || '', amt(t.amount), itemsTxt(t), t.method === 'loan' ? (t.counterparty || '') : '', t.notes || ''];
  const incHead = ['التاريخ', 'نوع الإيراد', 'الجهة', 'المبلغ', 'الجهة المُسلِّفة', 'ملاحظات'];
  const incRow = t => [t.date, txType(t), t.source || '', amt(t.amount), t.incomeType === 'advance' ? (t.counterparty || '') : '', t.notes || ''];

  const cars = exp.filter(t => t.category && t.category !== 'other');
  const carHead = ['التاريخ', 'السيارة', 'نوع مصروف السيارة', 'الوصف', 'نوع البنزين', 'عدد اللترات', 'فوّلت للآخر', 'قراءة العداد', 'طريقة الدفع', 'المبلغ', 'ملاحظات'];
  const carRow = t => {
    const p = parseCarSource(t.source);
    const fuel = p.type === 'بنزين';
    return [t.date, L.category[t.category] || t.category, p.type, t.source || '', fuel && t.fuelType ? FUEL_LBL(t.fuelType) : '',
      fuel && p.liters ? { v: Number(p.liters), s: XS.amount } : '', fuel ? (t.fullTank === 'yes' ? 'نعم' : t.fullTank === 'no' ? 'لا' : '') : '',
      odo(t), L.method[t.method] || '', amt(t.amount), t.notes || ''];
  };

  // ملخص
  const T = (v, st = XS.label) => ({ v, s: st });
  const eT = sum(exp, t => t.amount), iT = sum(inc, t => t.amount);
  const H = (...hs) => hs.map(h => ({ v: h, s: XS.header }));
  const rows = [[T('ملخص مصروفاتي', XS.title)], [],
    H('البيان', 'عدد العمليات', 'الإجمالي')];
  rows.push(['إجمالي المصروفات', exp.length, amt(eT)]);
  rows.push(['إجمالي الإيرادات', inc.length, amt(iT)]);
  rows.push([T('الصافي (الإيرادات − المصروفات)', XS.totalLabel), T('', XS.totalLabel), { v: iT - eT, s: XS.total }]);
  const section = (title, groups, label, withPct = true) => {
    rows.push([]);
    rows.push([T(title, XS.title)]);
    rows.push(withPct ? H(label, 'عدد العمليات', 'الإجمالي', 'النسبة') : H(label, 'عدد العمليات', 'الإجمالي'));
    const tot = sum(groups, g => g.total) || 1;
    groups.forEach(g => rows.push(withPct ? [g.key, g.count, amt(g.total), (g.total / tot * 100).toFixed(1) + '%'] : [g.key, g.count, amt(g.total)]));
    if (!groups.length) rows.push(['لا توجد بيانات']);
  };
  const gs = (arr, fn) => groupSum(arr.map(t => ({ t, amount: t.amount })), fn);
  section('المصروفات حسب التصنيف', gs(exp, r => txType(r.t)), 'التصنيف');
  section('المصروفات حسب طريقة الدفع', gs(exp, r => L.method[r.t.method]), 'طريقة الدفع');
  section('مصروفات السيارات حسب النوع', gs(cars, r => parseCarSource(r.t.source).type), 'نوع مصروف السيارة');
  section('المصروفات حسب جهة الإنفاق / البيان', gs(exp, r => r.t.source).slice(0, 30), 'جهة الإنفاق / البيان');
  section('الإيرادات حسب النوع', gs(inc, r => txType(r.t)), 'نوع الإيراد');
  section('المصروفات حسب الشهر', groupSum(exp.map(t => ({ t, amount: t.amount })), r => r.t.date.slice(0, 7)).sort((a, b) => a.key.localeCompare(b.key)), 'الشهر', false);

  const blob = buildXlsx([
    { name: 'كل العمليات', rows: [mainHead, ...all.map(mainRow)], widths: [13, 9, 16, 34, 17, 13, 34, 24, 13, 30] },
    { name: 'المصروفات', rows: [expHead, ...exp.map(expRow)], widths: [13, 16, 34, 17, 13, 34, 18, 30] },
    { name: 'الإيرادات', rows: [incHead, ...inc.map(incRow)], widths: [13, 13, 30, 13, 22, 30] },
    { name: 'السيارات', rows: [carHead, ...cars.map(carRow)], widths: [13, 14, 18, 32, 13, 12, 13, 13, 17, 13, 30] },
    { name: 'ملخص', rows, widths: [36, 14, 16, 10], filter: false, freeze: false }
  ]);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `masrofaty-${today()}.xlsx`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast('تم تصدير ملف Excel ✓', 'ok');
}

/* ============================ التشغيل ============================ */
async function init() {
  $('#login-form').onsubmit = onLogin;
  $$('.tabs button').forEach(b => b.onclick = () => navTab(b.dataset.view));
  $('#btn-refresh').onclick = () => load().catch(handleErr);

  // النموذج
  $('#tx-form').onsubmit = onSubmit;
  $$('input[name=kind]').forEach(r => r.onchange = updateFormVisibility);
  ['#f-category', '#f-method', '#f-incomeType'].forEach(s => $(s).onchange = updateFormVisibility);
  $('#f-source').oninput = updateFormVisibility;
  $('#f-amount').oninput = e => { if (e.target.value) e.target.dataset.manual = '1'; else delete e.target.dataset.manual; };
  $('#tx-form').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'date') e.preventDefault(); });
  $('#btn-cancel-edit').onclick = () => { navToBase(() => { resetForm(); show('log'); navSync(true); }); };
  navReady = true;
  navDepth = 0;
  history.replaceState(navSnap(), '');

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
