/**
 * مصروفاتي - الخادم (Google Apps Script)
 * ------------------------------------------------------------
 * 1) افتح ملف Google Sheet جديد ← Extensions ← Apps Script
 * 2) الصق هذا الكود بالكامل في Code.gs واحفظ
 * 3) Project Settings ← Script Properties ← أضف:
 *      APP_PASSWORD = كلمة المرور التي تريدها
 * 4) Deploy ← New deployment ← Web app
 *      Execute as: Me    |    Who has access: Anyone
 * 5) انسخ رابط الـ Web app (ينتهي بـ /exec) وضعه في التطبيق
 */

const TX_HEADERS = ['id', 'date', 'kind', 'category', 'source', 'items', 'amount', 'method', 'incomeType',
  'counterparty', 'odometer', 'fuelType', 'fullTank', 'notes', 'loanSettled', 'creditSettled', 'createdAt', 'updatedAt'];
const NUMERIC = ['amount', 'odometer'];
const PAY_HEADERS = ['id', 'date', 'amount', 'count', 'note', 'ids'];

const LBL = {
  category: { lada: 'سيارة لادا', logan: 'سيارة لوجان', other: 'مصروفات أخرى' },
  method: { cash: 'كاش', debit: 'فيزا Debit', prepaid: 'فيزا Prepaid', credit: 'كريديت', instapay: 'انستاباي صادر', loan: 'اقتراض' }
};

function doGet() {
  return json({ ok: true, app: 'expense-tracker', msg: 'الخادم يعمل. استخدم التطبيق للوصول للبيانات.' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json({ ok: false, error: 'bad_request' }); }

  // حماية من التخمين: 10 محاولات خاطئة = إيقاف 15 دقيقة
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fails') || 0);
  if (fails >= 10) return json({ ok: false, error: 'محاولات خاطئة كثيرة، حاول بعد 15 دقيقة' });

  const pw = PropertiesService.getScriptProperties().getProperty('APP_PASSWORD');
  if (!pw) return json({ ok: false, error: 'لم يتم ضبط APP_PASSWORD في Script Properties' });
  if (String(req.password || '') !== pw) {
    cache.put('fails', String(fails + 1), 900);
    return json({ ok: false, error: 'auth' });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return json(handle(req));
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function handle(req) {
  switch (req.action) {
    case 'ping':
      return { ok: true };
    case 'getAll':
      return {
        ok: true,
        tx: readObjs(sheet('Transactions', TX_HEADERS)),
        payments: readObjs(sheet('CreditPayments', PAY_HEADERS)),
        settings: getSettings()
      };
    case 'saveTx':
      upsertTx(req.tx); rebuildMirrors(); return { ok: true };
    case 'bulkSave':
      (req.tx || []).forEach(upsertTx); rebuildMirrors(); return { ok: true };
    case 'deleteTx':
      deleteTx(req.id); rebuildMirrors(); return { ok: true };
    case 'payCredit': {
      const ids = req.ids || [];
      setField(ids, 'creditSettled', req.payment.date);
      const p = Object.assign({}, req.payment, { ids: ids.join(',') });
      const sh = sheet('CreditPayments', PAY_HEADERS);
      sh.appendRow(PAY_HEADERS.map(h => p[h] == null ? '' : p[h]));
      rebuildMirrors();
      return { ok: true };
    }
    case 'settleLoan':
      setField([req.id], 'loanSettled', req.date || ''); rebuildMirrors(); return { ok: true };
    case 'saveSettings':
      saveSettings(req.settings || {}); return { ok: true };
    default:
      return { ok: false, error: 'unknown_action' };
  }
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
    headers.forEach((h, i) => o[h] = cellToStr(r[i]));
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
  const sh = sheet('Transactions', TX_HEADERS);
  const t = Object.assign({}, tx);
  if (Array.isArray(t.items)) t.items = JSON.stringify(t.items);
  const row = TX_HEADERS.map(h => t[h] == null ? '' : t[h]);
  const formats = TX_HEADERS.map(h => NUMERIC.indexOf(h) >= 0 ? '#,##0.##' : '@'); // نص عادي لمنع تحويل التواريخ
  let r = findRow(sh, t.id);
  if (r < 0) r = sh.getLastRow() + 1;
  const range = sh.getRange(r, 1, 1, TX_HEADERS.length);
  range.setNumberFormats([formats]);
  range.setValues([row]);
}

function deleteTx(id) {
  const sh = sheet('Transactions', TX_HEADERS);
  const r = findRow(sh, id);
  if (r > 0) sh.deleteRow(r);
}

function setField(ids, field, value) {
  const sh = sheet('Transactions', TX_HEADERS);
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
  const tx = readObjs(sheet('Transactions', TX_HEADERS));
  const isLoan = t => (t.kind === 'expense' && t.method === 'loan') || (t.kind === 'income' && t.incomeType === 'advance');

  const loanHeaders = ['التاريخ', 'النوع', 'الجهة / المُقرض', 'البيان', 'المبلغ', 'الحالة', 'تاريخ السداد', 'المعرف'];
  const loans = tx.filter(isLoan).map(t => [
    t.date, t.kind === 'income' ? 'سلفة (إيراد)' : 'اقتراض لمصروف', t.counterparty, t.source, Number(t.amount) || 0,
    t.loanSettled ? 'مسدد' : 'مفتوح', t.loanSettled, t.id
  ]);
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
