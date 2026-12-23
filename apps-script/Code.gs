/**
 * مصروفاتي - الخادم (Google Apps Script) — v5
 * ------------------------------------------------------------
 * 1) افتح ملف Google Sheet ← Extensions ← Apps Script
 * 2) الصق هذا الكود بالكامل في Code.gs واحفظ
 * 3) كلمة السر: إمّا APP_PASSWORD القديمة في Script Properties (تُنقل تلقائيًا
 *    لأول دخول إلى APP_PW_SALT + APP_PW_HASH المشفّرة)، أو من قائمة «مصروفاتي»
 *    داخل الشيت ← «تعيين / تغيير كلمة السر».
 * 4) Deploy ← Manage deployments ← ✏️ ← Version: New version
 *      (نفس الرابط يظل كما هو)
 *
 * الجديد في v5:
 *  - سلة محذوفات 30 يوم (عمود deletedAt = العمود S، يُضاف تلقائيًا)
 *  - سداد جزئي للسلف والقروض (تاب LoanPayments يُنشأ تلقائيًا)
 *  - مزامنة دفعية syncBatch مع حل التعارض بآخر تعديل (updatedAt)
 *  - كلمة سر مشفّرة Salted SHA-256 + رمز جلسة (token) لعدة أجهزة + قفل متصاعد
 *  - قائمة «مصروفاتي» داخل الشيت
 */

const TX_HEADERS = ['id', 'date', 'kind', 'category', 'source', 'items', 'amount', 'method', 'incomeType',
  'counterparty', 'odometer', 'fuelType', 'fullTank', 'notes', 'loanSettled', 'creditSettled', 'createdAt', 'updatedAt',
  'deletedAt'];
const NUMERIC = ['amount', 'odometer'];
const PAY_HEADERS = ['id', 'date', 'amount', 'count', 'note', 'ids'];
const LOAN_PAY_HEADERS = ['id', 'txId', 'date', 'amount', 'note', 'createdAt'];
const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// المصادقة
const PW_SALT_PROP = 'APP_PW_SALT';
const PW_HASH_PROP = 'APP_PW_HASH';
const LEGACY_PW_PROP = 'APP_PASSWORD';
const TOKENS_PROP = 'APP_TOKENS';
const FAILS_PROP = 'APP_LOGIN_FAILS';
const LOCK_UNTIL_PROP = 'APP_LOGIN_LOCK_UNTIL';
const LOCK_LEVEL_PROP = 'APP_LOGIN_LOCK_LEVEL';
const MAX_FAILS = 5;
const LOCK_BASE_MS = 60 * 60 * 1000;
const LOCK_MAX_MS = 24 * 60 * 60 * 1000;
const MAX_TOKENS = 5;
const TOKEN_DAYS = 30;

const LBL = {
  category: { lada: 'سيارة لادا', logan: 'سيارة لوجان', other: 'مصروفات أخرى' },
  method: { cash: 'كاش', debit: 'فيزا Debit', prepaid: 'فيزا Prepaid', credit: 'كريديت', instapay: 'انستاباي صادر', loan: 'اقتراض' }
};

function doGet() {
  return json({ ok: true, app: 'expense-tracker', version: 5, msg: 'الخادم يعمل. استخدم التطبيق للوصول للبيانات.' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json({ ok: false, error: 'bad_request' }); }
  if (!req || typeof req !== 'object') return json({ ok: false, error: 'bad_request' });

  const lock = LockService.getScriptLock();
  try { lock.waitLock(25000); } catch (err) { return json({ ok: false, error: 'الخادم مشغول، حاول بعد قليل' }); }
  try {
    if (req.action === 'login') return json(login_(req));
    const auth = authorize_(req);
    if (!auth.ok) return json(auth);
    return json(handle(req));
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/* ============================ المصادقة ============================ */
function props_() { return PropertiesService.getScriptProperties(); }

function hashPassword_(salt, password) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + password, Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function safeEqual_(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function storePassword_(password) {
  const props = props_();
  const salt = Utilities.getUuid() + Utilities.getUuid();
  props.setProperty(PW_SALT_PROP, salt);
  props.setProperty(PW_HASH_PROP, hashPassword_(salt, password));
  props.deleteProperty(LEGACY_PW_PROP);
  resetLoginState_(props);
}

function resetLoginState_(props) {
  props.deleteProperty(FAILS_PROP);
  props.deleteProperty(LOCK_UNTIL_PROP);
  props.deleteProperty(LOCK_LEVEL_PROP);
}

/** يتحقق من كلمة السر. لو المخزّن هو APP_PASSWORD القديمة والصحيحة ← ينقلها للتشفير ويمسحها. */
function verifyPassword_(pw) {
  const props = props_();
  pw = pw == null ? '' : String(pw);
  const salt = props.getProperty(PW_SALT_PROP);
  const saved = props.getProperty(PW_HASH_PROP);
  if (salt && saved) {
    const computed = hashPassword_(salt, pw.length > 500 ? '' : pw);
    return safeEqual_(computed, saved) && pw.length > 0;
  }
  const legacy = props.getProperty(LEGACY_PW_PROP);
  if (legacy) {
    const ok = pw.length > 0 && safeEqual_(pw, legacy);
    if (ok) storePassword_(legacy);
    return ok;
  }
  return false;
}

function hasPassword_() {
  const props = props_();
  return !!((props.getProperty(PW_SALT_PROP) && props.getProperty(PW_HASH_PROP)) || props.getProperty(LEGACY_PW_PROP));
}

function readTokens_() {
  try {
    const a = JSON.parse(props_().getProperty(TOKENS_PROP) || '[]');
    return Array.isArray(a) ? a.filter(t => t && t.t) : [];
  } catch (e) { return []; }
}

function checkToken_(given) {
  if (!given) return false;
  given = String(given);
  const now = Date.now();
  const list = readTokens_();
  let ok = false;
  list.forEach(t => { if (Number(t.exp) > now && safeEqual_(t.t, given)) ok = true; });
  return ok;
}

function issueToken_() {
  const props = props_();
  const now = Date.now();
  let list = readTokens_().filter(t => Number(t.exp) > now);
  let token = '';
  while (token.length < 40) token += Utilities.getUuid().replace(/-/g, '');
  token = token.substring(0, 40);
  list.push({ t: token, exp: now + TOKEN_DAYS * DAY_MS, at: new Date(now).toISOString() });
  list = list.slice(-MAX_TOKENS);
  props.setProperty(TOKENS_PROP, JSON.stringify(list));
  return token;
}

function lockMessage_(until, now) {
  const mins = Math.ceil((until - now) / 60000);
  return 'محاولات خاطئة كثيرة، حاول بعد ' + (mins >= 60 ? Math.ceil(mins / 60) + ' ساعة' : mins + ' دقيقة');
}

/** يسجّل محاولة خاطئة ويرجع رسالة الخطأ (مع القفل المتصاعد بعد 5 محاولات) */
function registerFail_() {
  const props = props_();
  const now = Date.now();
  const fails = Number(props.getProperty(FAILS_PROP) || 0) + 1;
  if (fails >= MAX_FAILS) {
    const level = Number(props.getProperty(LOCK_LEVEL_PROP) || 0) + 1;
    const ms = Math.min(LOCK_BASE_MS * Math.pow(2, level - 1), LOCK_MAX_MS);
    props.setProperty(LOCK_LEVEL_PROP, String(level));
    props.setProperty(LOCK_UNTIL_PROP, String(now + ms));
    props.setProperty(FAILS_PROP, '0');
    return { ok: false, error: 'locked', locked: true, retryMinutes: Math.ceil(ms / 60000), message: lockMessage_(now + ms, now) };
  }
  props.setProperty(FAILS_PROP, String(fails));
  return { ok: false, error: 'auth', attemptsLeft: MAX_FAILS - fails };
}

function currentLock_() {
  const now = Date.now();
  const until = Number(props_().getProperty(LOCK_UNTIL_PROP) || 0);
  if (until > now) return { ok: false, error: 'locked', locked: true, retryMinutes: Math.ceil((until - now) / 60000), message: lockMessage_(until, now) };
  return null;
}

function login_(req) {
  const locked = currentLock_();
  if (locked) return locked;
  if (!hasPassword_()) return { ok: false, error: 'لم يتم ضبط كلمة السر. استخدم قائمة «مصروفاتي» داخل الشيت ← تعيين / تغيير كلمة السر' };
  if (verifyPassword_(req.password)) {
    resetLoginState_(props_());
    return { ok: true, token: issueToken_(), expiresInDays: TOKEN_DAYS, version: 5 };
  }
  return registerFail_();
}

/** الطلبات الأخرى: رمز جلسة صالح، أو كلمة سر (للتوافق مع النسخة القديمة من التطبيق) */
function authorize_(req) {
  if (req.token && checkToken_(req.token)) return { ok: true };
  if (req.password != null && String(req.password) !== '') {
    const locked = currentLock_();
    if (locked) return locked;
    if (!hasPassword_()) return { ok: false, error: 'لم يتم ضبط APP_PASSWORD في Script Properties' };
    if (verifyPassword_(req.password)) { resetLoginState_(props_()); return { ok: true }; }
    return registerFail_();
  }
  if (req.token) return { ok: false, error: 'bad_token' };
  return { ok: false, error: 'auth' };
}

/* ============================ الإجراءات ============================ */
function handle(req) {
  switch (req.action) {
    case 'ping':
      return { ok: true, version: 5 };
    case 'getAll':
      return snapshot_(!!req.includeDeleted);
    case 'syncBatch':
      return syncBatch_(req.ops || []);
    case 'saveTx':
      upsertTx(req.tx); rebuildMirrors(); return { ok: true };
    case 'bulkSave':
      (req.tx || []).forEach(upsertTx); rebuildMirrors(); return { ok: true };
    case 'deleteTx':
      if (req.permanent) purgeTx_(req.id); else softDeleteTx_(req.id, req.deletedAt);
      rebuildMirrors(); return { ok: true };
    case 'restoreTx':
      restoreTx_(req.id, req.updatedAt); rebuildMirrors(); return { ok: true };
    case 'purgeTx':
      purgeTx_(req.id); rebuildMirrors(); return { ok: true };
    case 'emptyTrash':
      emptyTrash_(); rebuildMirrors(); return { ok: true };
    case 'payCredit': {
      applyPayCredit_(req.ids || [], req.payment || {});
      rebuildMirrors();
      return { ok: true };
    }
    case 'settleLoan':
      setField([req.id], 'loanSettled', req.date || '');
      if (!req.date) deleteLoanPaymentsFor_([req.id]);
      touchTx_([req.id], req.updatedAt);
      rebuildMirrors(); return { ok: true };
    case 'addLoanPayment': {
      const r = addLoanPayment_(req.payment || {});
      rebuildMirrors();
      return r;
    }
    case 'deleteLoanPayment':
      deleteLoanPayment_(req.id);
      rebuildMirrors(); return { ok: true };
    case 'saveSettings':
      saveSettings(req.settings || {}); return { ok: true };
    default:
      return { ok: false, error: 'unknown_action' };
  }
}

function snapshot_(includeDeleted) {
  purgeOldTrash_();
  let tx = readTx_();
  if (!includeDeleted) tx = tx.filter(t => !t.deletedAt);
  return {
    ok: true,
    version: 5,
    tx: tx,
    payments: readObjs(sheet('CreditPayments', PAY_HEADERS)),
    loanPayments: readObjs(loanPaySheet_()),
    settings: getSettings(),
    serverTime: new Date().toISOString()
  };
}

/* ---------------- مزامنة دفعية ---------------- */
function ts_(v) {
  if (!v) return 0;
  const n = Date.parse(String(v));
  return isNaN(n) ? 0 : n;
}

function syncBatch_(ops) {
  const rejected = [], conflicts = [];
  let applied = 0, mirrors = false;
  if (!Array.isArray(ops)) ops = [];
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object') { rejected.push({ index: i, reason: 'bad_op' }); return; }
    const qid = op.qid || '';
    try {
      const txMap = () => { const m = {}; readTx_().forEach(t => m[String(t.id)] = t); return m; };
      // بدون updatedAt من العميل لا يوجد تعارض (آخر كتابة تفوز)
      const newerOnServer = (cur, incoming) => !!incoming && !!cur && ts_(cur.updatedAt) > ts_(incoming);
      switch (op.type) {
        case 'saveTx': {
          const tx = op.tx;
          if (!tx || !tx.id) { rejected.push({ qid, index: i, reason: 'عملية بدون معرف' }); return; }
          const cur = txMap()[String(tx.id)];
          const inc = tx.updatedAt || op.updatedAt;
          if (newerOnServer(cur, inc)) { conflicts.push({ qid, index: i, id: tx.id, reason: 'newer_on_server' }); return; }
          const t = Object.assign({}, tx);
          if (cur && t.deletedAt === undefined) t.deletedAt = cur.deletedAt || '';
          upsertTx(t); applied++; mirrors = true; return;
        }
        case 'deleteTx': {
          const cur = txMap()[String(op.id)];
          if (!cur) { applied++; return; } // غير موجودة أصلًا
          if (newerOnServer(cur, op.updatedAt || op.deletedAt)) { conflicts.push({ qid, index: i, id: op.id, reason: 'newer_on_server' }); return; }
          softDeleteTx_(op.id, op.deletedAt || op.updatedAt); applied++; mirrors = true; return;
        }
        case 'restoreTx': {
          const cur = txMap()[String(op.id)];
          if (!cur) { conflicts.push({ qid, index: i, id: op.id, reason: 'missing' }); return; }
          if (newerOnServer(cur, op.updatedAt)) { conflicts.push({ qid, index: i, id: op.id, reason: 'newer_on_server' }); return; }
          restoreTx_(op.id, op.updatedAt); applied++; mirrors = true; return;
        }
        case 'purgeTx':
          purgeTx_(op.id); applied++; mirrors = true; return;
        case 'payCredit': {
          const p = op.payment || {};
          const ids = op.ids || [];
          const map = txMap();
          const stale = ids.filter(id => newerOnServer(map[String(id)], op.updatedAt || p.createdAt));
          if (stale.length) { conflicts.push({ qid, index: i, ids: stale, reason: 'newer_on_server' }); return; }
          applyPayCredit_(ids, p, op.updatedAt); applied++; mirrors = true; return;
        }
        case 'settleLoan': {
          const cur = txMap()[String(op.id)];
          if (newerOnServer(cur, op.updatedAt)) { conflicts.push({ qid, index: i, id: op.id, reason: 'newer_on_server' }); return; }
          setField([op.id], 'loanSettled', op.date || '');
          if (!op.date) deleteLoanPaymentsFor_([op.id]);
          touchTx_([op.id], op.updatedAt); applied++; mirrors = true; return;
        }
        case 'addLoanPayment': {
          const r = addLoanPayment_(op.payment || {});
          if (!r.ok) { rejected.push({ qid, index: i, id: (op.payment || {}).txId, reason: r.error }); return; }
          applied++; mirrors = true; return;
        }
        case 'deleteLoanPayment':
          deleteLoanPayment_(op.id); applied++; mirrors = true; return;
        case 'saveSettings':
          saveSettings(op.settings || {}); applied++; return;
        case 'bulkSave':
          (op.tx || []).forEach(t => {
            const cur = txMap()[String(t.id)];
            if (newerOnServer(cur, t.updatedAt)) { conflicts.push({ qid, index: i, id: t.id, reason: 'newer_on_server' }); return; }
            const c = Object.assign({}, t);
            if (cur && c.deletedAt === undefined) c.deletedAt = cur.deletedAt || '';
            upsertTx(c);
          });
          applied++; mirrors = true; return;
        default:
          rejected.push({ qid, index: i, reason: 'unknown_op' });
      }
    } catch (err) {
      rejected.push({ qid, index: i, reason: String(err && err.message || err) });
    }
  });
  if (mirrors) rebuildMirrors();
  const snap = snapshot_(true);
  snap.applied = applied;
  snap.rejected = rejected;
  snap.conflicts = conflicts;
  return snap;
}

/* ---------------- أدوات الشيت ---------------- */
function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function sheet(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#e8efff');
    sh.setFrozenRows(1);
    sh.setRightToLeft(true);
  }
  return sh;
}

/** يضمن وجود عمود deletedAt (S) في Transactions بدون لمس البيانات الموجودة */
function txSheet_() {
  const sh = sheet('Transactions', TX_HEADERS);
  const col = TX_HEADERS.indexOf('deletedAt') + 1;
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  if (headers.indexOf('deletedAt') < 0) {
    if (sh.getMaxColumns() < col) sh.insertColumnsAfter(sh.getMaxColumns(), col - sh.getMaxColumns());
    sh.getRange(1, col).setValue('deletedAt').setFontWeight('bold').setBackground('#e8efff');
  }
  return sh;
}

function loanPaySheet_() { return sheet('LoanPayments', LOAN_PAY_HEADERS); }

function cellToStr(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return v;
}

function readObjs(sh) {
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  return values.slice(1).filter(r => r[0] !== '').map(r => {
    const o = {};
    headers.forEach((h, i) => { if (h !== '') o[h] = cellToStr(r[i]); });
    return o;
  });
}

/** قراءة العمليات مع deletedAt كنص ISO (حتى لو حوّله الشيت لتاريخ) */
function readTx_() {
  const sh = txSheet_();
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0].map(String);
  const dIdx = headers.indexOf('deletedAt');
  return values.slice(1).filter(r => r[0] !== '').map(r => {
    const o = {};
    headers.forEach((h, i) => { if (h !== '') o[h] = cellToStr(r[i]); });
    if (dIdx >= 0) {
      const v = r[dIdx];
      o.deletedAt = v instanceof Date ? v.toISOString() : (v == null ? '' : String(v));
    } else o.deletedAt = '';
    ['updatedAt', 'createdAt'].forEach(k => { if (o[k] instanceof Date) o[k] = o[k].toISOString(); });
    return o;
  });
}

function findRow(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}

function upsertTx(tx) {
  if (!tx || !tx.id) throw new Error('عملية بدون معرف');
  const sh = txSheet_();
  const t = Object.assign({}, tx);
  if (Array.isArray(t.items)) t.items = JSON.stringify(t.items);
  const r0 = findRow(sh, t.id);
  // عميل قديم لا يرسل deletedAt: نحافظ على القيمة الموجودة
  if (r0 > 0 && tx.deletedAt === undefined) {
    const col = TX_HEADERS.indexOf('deletedAt') + 1;
    const v = sh.getRange(r0, col).getValue();
    t.deletedAt = v instanceof Date ? v.toISOString() : (v == null ? '' : String(v));
  }
  const row = TX_HEADERS.map(h => t[h] == null ? '' : t[h]);
  const formats = TX_HEADERS.map(h => NUMERIC.indexOf(h) >= 0 ? '#,##0.##' : '@'); // نص عادي لمنع تحويل التواريخ
  const r = r0 < 0 ? sh.getLastRow() + 1 : r0;
  const range = sh.getRange(r, 1, 1, TX_HEADERS.length);
  range.setNumberFormats([formats]);
  range.setValues([row]);
}

function setField(ids, field, value) {
  const sh = txSheet_();
  const col = TX_HEADERS.indexOf(field) + 1;
  const set = {};
  ids.forEach(id => set[String(id)] = true);
  const last = sh.getLastRow();
  if (last < 2) return;
  const idVals = sh.getRange(2, 1, last - 1, 1).getValues();
  idVals.forEach((v, i) => {
    if (set[String(v[0])]) sh.getRange(i + 2, col).setNumberFormat('@').setValue(value);
  });
}

function touchTx_(ids, at) {
  setField(ids, 'updatedAt', at || new Date().toISOString());
}

/* ---------------- سلة المحذوفات ---------------- */
function softDeleteTx_(id, at) {
  const sh = txSheet_();
  const r = findRow(sh, id);
  if (r < 0) return;
  const stamp = at || new Date().toISOString();
  const col = TX_HEADERS.indexOf('deletedAt') + 1;
  sh.getRange(r, col).setNumberFormat('@').setValue(stamp);
  touchTx_([id], stamp);
}

function restoreTx_(id, at) {
  const sh = txSheet_();
  const r = findRow(sh, id);
  if (r < 0) return;
  sh.getRange(r, TX_HEADERS.indexOf('deletedAt') + 1).setNumberFormat('@').setValue('');
  touchTx_([id], at || new Date().toISOString());
}

function deleteTxRows_(ids) {
  const sh = txSheet_();
  const rows = ids.map(id => findRow(sh, id)).filter(r => r > 0).sort((a, b) => b - a);
  rows.forEach(r => sh.deleteRow(r));
  return rows.length;
}

function purgeTx_(id) {
  deleteTxRows_([id]);
  deleteLoanPaymentsFor_([id]);
}

function deletedAge_(t, now) {
  const d = ts_(t.deletedAt);
  return d ? now - d : 0;
}

function purgeOldTrash_() {
  const now = Date.now();
  const old = readTx_().filter(t => t.deletedAt && deletedAge_(t, now) > TRASH_DAYS * DAY_MS).map(t => String(t.id));
  if (old.length) { deleteTxRows_(old); deleteLoanPaymentsFor_(old); }
  return old.length;
}

function emptyTrash_() {
  const ids = readTx_().filter(t => t.deletedAt).map(t => String(t.id));
  if (ids.length) { deleteTxRows_(ids); deleteLoanPaymentsFor_(ids); }
  return ids.length;
}

/* ---------------- الكريديت ---------------- */
function applyPayCredit_(ids, payment, at) {
  setField(ids, 'creditSettled', payment.date);
  touchTx_(ids, at || new Date().toISOString());
  const p = Object.assign({}, payment, { ids: ids.join(',') });
  const sh = sheet('CreditPayments', PAY_HEADERS);
  if (p.id && findRow(sh, p.id) > 0) return; // منع التكرار عند إعادة الإرسال
  sh.appendRow(PAY_HEADERS.map(h => p[h] == null ? '' : p[h]));
}

/* ---------------- سداد السلف والقروض ---------------- */
const isLoanRow_ = t => (t.kind === 'expense' && t.method === 'loan') || (t.kind === 'income' && t.incomeType === 'advance');

function readLoanPayments_() {
  return readObjs(loanPaySheet_()).map(p => Object.assign(p, { amount: Number(p.amount) || 0, date: String(p.date || '').slice(0, 10) }));
}

/** يعيد حساب loanSettled لقرض بناءً على سداداته الجزئية */
function recomputeLoan_(txId) {
  const t = readTx_().find(x => String(x.id) === String(txId));
  if (!t) return;
  const pays = readLoanPayments_().filter(p => String(p.txId) === String(txId));
  if (!pays.length) return;
  const paid = pays.reduce((s, p) => s + p.amount, 0);
  const amount = Number(t.amount) || 0;
  if (paid >= amount - 0.009) {
    const latest = pays.map(p => p.date).sort().pop() || '';
    setField([txId], 'loanSettled', latest);
  } else if (t.loanSettled) {
    setField([txId], 'loanSettled', '');
  }
}

function addLoanPayment_(p) {
  if (!p || !p.txId) return { ok: false, error: 'سداد بدون قرض' };
  const amount = Number(p.amount);
  if (!(amount > 0)) return { ok: false, error: 'مبلغ السداد غير صحيح' };
  const t = readTx_().find(x => String(x.id) === String(p.txId));
  if (!t) return { ok: false, error: 'القرض غير موجود' };
  const sh = loanPaySheet_();
  const id = p.id || ('lp' + new Date().getTime().toString(36));
  if (findRow(sh, id) > 0) return { ok: true, duplicate: true }; // إعادة إرسال نفس السداد
  const row = { id: id, txId: p.txId, date: p.date || '', amount: amount, note: p.note || '', createdAt: p.createdAt || new Date().toISOString() };
  const r = sh.getLastRow() + 1;
  const range = sh.getRange(r, 1, 1, LOAN_PAY_HEADERS.length);
  range.setNumberFormats([LOAN_PAY_HEADERS.map(h => h === 'amount' ? '#,##0.##' : '@')]);
  range.setValues([LOAN_PAY_HEADERS.map(h => row[h] == null ? '' : row[h])]);
  recomputeLoan_(p.txId);
  touchTx_([p.txId], row.createdAt);
  return { ok: true, id: id };
}

function deleteLoanPayment_(id) {
  const sh = loanPaySheet_();
  const r = findRow(sh, id);
  if (r < 0) return;
  const txId = String(sh.getRange(r, 2).getValue());
  sh.deleteRow(r);
  const t = readTx_().find(x => String(x.id) === txId);
  if (t) {
    const pays = readLoanPayments_().filter(p => String(p.txId) === txId);
    const paid = pays.reduce((s, p) => s + p.amount, 0);
    if (paid < (Number(t.amount) || 0) - 0.009) setField([txId], 'loanSettled', '');
    touchTx_([txId]);
  }
}

function deleteLoanPaymentsFor_(txIds) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName('LoanPayments')) return;
  const sh = loanPaySheet_();
  const set = {};
  txIds.forEach(id => set[String(id)] = true);
  const last = sh.getLastRow();
  if (last < 2) return;
  const vals = sh.getRange(2, 2, last - 1, 1).getValues();
  for (let i = vals.length - 1; i >= 0; i--) if (set[String(vals[i][0])]) sh.deleteRow(i + 2);
}

/* ---------------- الإعدادات ---------------- */
function getSettings() {
  const sh = sheet('Settings', ['key', 'value']);
  const o = {};
  readObjs(sh).forEach(r => o[r.key] = r.value);
  return o;
}

function saveSettings(s) {
  const sh = sheet('Settings', ['key', 'value']);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).clearContent();
  const rows = Object.keys(s).map(k => [k, s[k]]);
  if (rows.length) sh.getRange(2, 1, rows.length, 2).setValues(rows);
}

/* ---------------- تبويبات الاقتراض والكريديت (للعرض في الشيت) ---------------- */
function rebuildMirrors() {
  const tx = readTx_().filter(t => !t.deletedAt);
  const pays = readLoanPayments_();
  const loanHeaders = ['التاريخ', 'النوع', 'الجهة / المُقرض', 'البيان', 'المبلغ', 'الحالة', 'تاريخ السداد', 'المعرف', 'المسدد حتى الآن', 'المتبقي'];
  const loans = tx.filter(isLoanRow_).map(t => {
    const amount = Number(t.amount) || 0;
    const lp = pays.filter(p => String(p.txId) === String(t.id));
    let paid = lp.reduce((s, p) => s + p.amount, 0);
    if (t.loanSettled && !lp.length) paid = amount; // مسدد بالكامل قبل نظام السداد الجزئي
    const remaining = t.loanSettled ? 0 : Math.max(0, amount - paid);
    const status = t.loanSettled ? 'مسدد' : (paid > 0 ? 'مسدد جزئيًا' : 'مفتوح');
    return [t.date, t.kind === 'income' ? 'سلفة (إيراد)' : 'اقتراض لمصروف', t.counterparty, t.source, amount,
      status, t.loanSettled, t.id, paid, remaining];
  });
  writeMirror('الاقتراض', loanHeaders, loans);

  const creditHeaders = ['التاريخ', 'النوع', 'البيان', 'المبلغ', 'الحالة', 'تاريخ السداد', 'المعرف'];
  const credit = tx.filter(t => t.kind === 'expense' && t.method === 'credit').map(t => [
    t.date, LBL.category[t.category] || '', t.source, Number(t.amount) || 0,
    t.creditSettled ? 'مسدد' : 'مستحق', t.creditSettled, t.id
  ]);
  writeMirror('الكريديت', creditHeaders, credit);
}

function writeMirror(name, headers, rows) {
  const sh = sheet(name, headers);
  sh.clearContents();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (rows.length) {
    rows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
    const range = sh.getRange(2, 1, rows.length, headers.length);
    range.setNumberFormat('@');
    range.setValues(rows.map(r => r.map(v => v === '' || v == null ? '' : String(v))));
  }
}

/* ---------------- قائمة «مصروفاتي» داخل الشيت ---------------- */
function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('مصروفاتي')
      .addItem('تعيين / تغيير كلمة السر', 'menuSetPassword')
      .addItem('فك قفل المحاولات الخاطئة', 'menuUnlock')
      .addItem('تحديث شيتات المرايا (الاقتراض والكريديت)', 'menuRebuildMirrors')
      .addItem('تنظيف سلة المحذوفات (>30 يوم)', 'menuPurgeTrash')
      .addToUi();
  } catch (e) { }
}

function menuSetPassword() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('تعيين / تغيير كلمة السر', 'اكتب كلمة السر الجديدة (4 خانات على الأقل):', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const pw = String(r.getResponseText() || '');
  if (pw.length < 4) { ui.alert('كلمة السر قصيرة جدًا.'); return; }
  const r2 = ui.prompt('تأكيد كلمة السر', 'اكتب كلمة السر مرة أخرى:', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return;
  if (String(r2.getResponseText() || '') !== pw) { ui.alert('كلمتا السر غير متطابقتين.'); return; }
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    storePassword_(pw);
    props_().deleteProperty(TOKENS_PROP); // تسجيل خروج كل الأجهزة بعد تغيير كلمة السر
  } finally { lock.releaseLock(); }
  ui.alert('تم حفظ كلمة السر بشكل مشفّر. ستحتاج لتسجيل الدخول بها على أجهزتك.');
}

function menuUnlock() {
  resetLoginState_(props_());
  SpreadsheetApp.getUi().alert('تم فك قفل المحاولات الخاطئة.');
}

function menuRebuildMirrors() {
  rebuildMirrors();
  SpreadsheetApp.getUi().alert('تم تحديث شيتات الاقتراض والكريديت.');
}

function menuPurgeTrash() {
  const n = purgeOldTrash_();
  rebuildMirrors();
  SpreadsheetApp.getUi().alert(n ? ('تم حذف ' + n + ' عملية نهائيًا (أقدم من 30 يوم في السلة).') : 'لا توجد عمليات أقدم من 30 يوم في السلة.');
}

/** يشغّلها صاحب الشيت يدويًا من المحرر لو نسي كلمة السر: تمسح المشفرة والقديمة وكل الجلسات. */
function clearPassword() {
  const props = props_();
  props.deleteProperty(PW_SALT_PROP);
  props.deleteProperty(PW_HASH_PROP);
  props.deleteProperty(LEGACY_PW_PROP);
  props.deleteProperty(TOKENS_PROP);
  resetLoginState_(props);
}
