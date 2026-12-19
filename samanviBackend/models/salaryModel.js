// Generated salaries (Payroll > Salary Generation, Monthly Salaries, Salary Payables).
//
// The salary sheet itself is live (getsalaryreportMdl counts approved trips).
// Ticking employees on it moves them to Salary Payables: one salary_generated
// row per employee for the pay period, nothing paid yet. There the rows are
// ticked, the amount to pay now is typed for each (the whole balance, or a
// part of it), a Debit ledger (Salaries) and a Credit ledger (the bank) are
// picked, and Pay (postMdl) makes ONE Payment voucher for everything ticked,
// numbered S<YYMMDD><NNN> after the payment date. salary_payments keeps what
// each voucher paid of each salary, so a salary can be paid over several
// vouchers: Final Amount less its payments is its balance, and with nothing
// left it is Paid and leaves the pending list. The vouchers are reviewed on
// Salary Approvals, not on Voucher Approvals; deleting one puts what it paid
// back on the balances. Rows from before this flow carry a number nobody
// generated here: it is hidden (hideOldNumber). A row keeps what was
// generated - trips, duties, halts, rate, duty amount - plus the amounts typed
// in (arrears / bonus added, advances / deductions taken off) and remarks:
// Final Amount = Duty Amount + Arrears - Advances.
//
// Trips can still change after a salary was generated (a crew swap, a trip
// approved late or re-opened). Every read compares each generated row with the
// live sheet and with the crew edits made since it was generated, and flags
// the row so the page can say so; Refresh pulls the live counts into the row.
// An employee is generated once per period; delete the row to generate again.
// A fully paid row is locked.
//
// pay_type tells how a row is paid: 'duty' (bus drivers and helpers, 21st-20th,
// the sheet above) or 'monthly' (staff and van drivers, calendar month, from
// monthlySalaryModel). For a monthly row duties / present_days are days present.
var sqldb = require('../config/dbconnect');
var refnum = require('../utils/refnumber');
var moment = require('moment');

sqldb.query(`CREATE TABLE IF NOT EXISTS salary_generated (
  id INT AUTO_INCREMENT PRIMARY KEY,
  c_number VARCHAR(20) NOT NULL,
  period VARCHAR(7) NOT NULL,
  fromdate DATE NOT NULL,
  todate DATE NOT NULL,
  pay_type VARCHAR(10) NOT NULL DEFAULT 'duty',
  person_type VARCHAR(10) NOT NULL,
  person_id INT NOT NULL,
  name VARCHAR(200) DEFAULT NULL,
  dl_name VARCHAR(200) DEFAULT NULL,
  id_number VARCHAR(60) DEFAULT NULL,
  is_van TINYINT NOT NULL DEFAULT 0,
  trips INT NOT NULL DEFAULT 0,
  duties INT NOT NULL DEFAULT 0,
  halts INT NOT NULL DEFAULT 0,
  present_days INT DEFAULT NULL,
  absent_days INT DEFAULT NULL,
  designation VARCHAR(100) DEFAULT NULL,
  monthly_salary DECIMAL(12,2) DEFAULT NULL,
  paid_days DECIMAL(6,2) DEFAULT NULL,
  target_trips INT DEFAULT NULL,
  rate DECIMAL(12,2) NOT NULL DEFAULT 0,
  duty_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  arrears DECIMAL(12,2) NOT NULL DEFAULT 0,
  advances DECIMAL(12,2) NOT NULL DEFAULT 0,
  final_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  remarks TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'Pending',
  debit_ledger_id INT DEFAULT NULL,
  debit_ledger_name VARCHAR(200) DEFAULT NULL,
  credit_ledger_id INT DEFAULT NULL,
  credit_ledger_name VARCHAR(200) DEFAULT NULL,
  payment_date DATE DEFAULT NULL,
  posted_by_name VARCHAR(150) DEFAULT NULL,
  posted_at TIMESTAMP NULL DEFAULT NULL,
  generated_by_id INT DEFAULT NULL,
  generated_by_name VARCHAR(150) DEFAULT NULL,
  generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  refreshed_at TIMESTAMP NULL DEFAULT NULL,
  updated_by_name VARCHAR(150) DEFAULT NULL,
  edit_reason TEXT,
  updated_at TIMESTAMP NULL DEFAULT NULL,
  paid_by_name VARCHAR(150) DEFAULT NULL,
  paid_at TIMESTAMP NULL DEFAULT NULL,
  d_in TINYINT NOT NULL DEFAULT 0,
  deleted_by_name VARCHAR(150) DEFAULT NULL,
  deleted_at TIMESTAMP NULL DEFAULT NULL,
  KEY idx_sg_period (period, d_in),
  KEY idx_sg_person (person_type, person_id),
  KEY idx_sg_cnumber (c_number)
)`, function (err) { if (err) console.log('[DB] salary_generated migration:', err.message); });

// Columns added after the table was first created (staff salaries from attendance).
['present_days INT DEFAULT NULL', 'absent_days INT DEFAULT NULL', 'designation VARCHAR(100) DEFAULT NULL',
  "pay_type VARCHAR(10) NOT NULL DEFAULT 'duty'", 'monthly_salary DECIMAL(12,2) DEFAULT NULL', 'paid_days DECIMAL(6,2) DEFAULT NULL', 'target_trips INT DEFAULT NULL',
  'debit_ledger_id INT DEFAULT NULL', 'debit_ledger_name VARCHAR(200) DEFAULT NULL', 'credit_ledger_id INT DEFAULT NULL', 'credit_ledger_name VARCHAR(200) DEFAULT NULL',
  'payment_date DATE DEFAULT NULL', 'posted_by_name VARCHAR(150) DEFAULT NULL', 'posted_at TIMESTAMP NULL DEFAULT NULL', 'prev_c_number VARCHAR(20) DEFAULT NULL'].forEach(function (ddl) {
  var col = ddl.split(' ')[0];
  sqldb.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'salary_generated' AND COLUMN_NAME = ?", [col], function (err, rows) {
    if (err || (rows && rows.length)) return;
    sqldb.query('ALTER TABLE salary_generated ADD COLUMN ' + ddl, function (aErr) { if (aErr && !/Duplicate column/i.test(aErr.message)) console.log('[DB] salary_generated.' + col + ':', aErr.message); });
  });
});

// Group ID: everyone moved to Salary Payables in one go shares a batch_no,
// SG<YYMMDD><NNN> after the day they were moved. Rows from before groups
// existed are grouped by the moment they were moved together.
var GROUP_HEAD = function (ymd) { return 'SG' + String(ymd).slice(2, 4) + String(ymd).slice(5, 7) + String(ymd).slice(8, 10); };
function nextGroupNo(conn, ymd, cb) {
  var head = GROUP_HEAD(ymd);
  conn.query('SELECT MAX(CAST(SUBSTRING(batch_no, ?) AS UNSIGNED)) AS last FROM salary_generated WHERE batch_no LIKE ?', [head.length + 1, head + '%'], function (err, rows) {
    if (err) return cb(err);
    cb(null, head + String((Number(rows && rows[0] && rows[0].last) || 0) + 1).padStart(3, '0'));
  });
}
(function groupColumn() {
  var fill = function () {
    sqldb.query("SELECT pay_type, period, DATE_FORMAT(generated_at, '%Y-%m-%d %H:%i:%s') AS at, COALESCE(generated_by_name, '') AS who FROM salary_generated WHERE batch_no IS NULL OR batch_no = '' GROUP BY pay_type, period, at, who ORDER BY at, pay_type, period", function (err, groups) {
      if (err) return console.log('[DB] salary groups:', err.message);
      var i = 0;
      (function next() {
        if (i >= groups.length) { if (groups.length) console.log('[DB] salary_generated: ' + groups.length + ' earlier moves given a Group ID'); return; }
        var g = groups[i++];
        nextGroupNo(sqldb, g.at, function (nErr, no) {
          if (nErr) return console.log('[DB] salary groups:', nErr.message);
          sqldb.query("UPDATE salary_generated SET batch_no = ? WHERE (batch_no IS NULL OR batch_no = '') AND pay_type = ? AND period = ? AND DATE_FORMAT(generated_at, '%Y-%m-%d %H:%i:%s') = ? AND COALESCE(generated_by_name, '') = ?", [no, g.pay_type, g.period, g.at, g.who], function (uErr) {
            if (uErr) return console.log('[DB] salary groups:', uErr.message);
            next();
          });
        });
      })();
    });
  };
  sqldb.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'salary_generated' AND COLUMN_NAME = 'batch_no'", function (err, rows) {
    if (err) return console.log('[DB] salary_generated.batch_no:', err.message);
    if (rows && rows.length) return fill();
    sqldb.query('ALTER TABLE salary_generated ADD COLUMN batch_no VARCHAR(20) DEFAULT NULL, ADD KEY idx_sg_batch (batch_no)', function (aErr) {
      if (aErr && !/Duplicate/i.test(aErr.message)) return console.log('[DB] salary_generated.batch_no:', aErr.message);
      fill();
    });
  });
})();

// Payments made against salaries: one row per salary in each voucher. A salary
// can be paid in parts over several vouchers; Final Amount less what its live
// vouchers paid is its balance, and with nothing left it is Paid.
sqldb.query(`CREATE TABLE IF NOT EXISTS salary_payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  salary_id INT NOT NULL,
  c_number VARCHAR(20) NOT NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  payment_date DATE DEFAULT NULL,
  created_by_name VARCHAR(150) DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  d_in TINYINT NOT NULL DEFAULT 0,
  KEY idx_sp_salary (salary_id, d_in),
  KEY idx_sp_cnumber (c_number)
)`, function (err) {
  if (err) return console.log('[DB] salary_payments migration:', err.message);
  // Remarks typed on Salary Payables: one for the person's payment, one for the whole voucher.
  ['remarks VARCHAR(500) DEFAULT NULL', 'voucher_remarks VARCHAR(500) DEFAULT NULL'].forEach(function (ddl) {
    var col = ddl.split(' ')[0];
    sqldb.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'salary_payments' AND COLUMN_NAME = ?", [col], function (cErr, rows) {
      if (cErr || (rows && rows.length)) return;
      sqldb.query('ALTER TABLE salary_payments ADD COLUMN ' + ddl, function (aErr) { if (aErr && !/Duplicate column/i.test(aErr.message)) console.log('[DB] salary_payments.' + col + ':', aErr.message); });
    });
  });
  // Vouchers made before part payments existed paid the whole salary.
  sqldb.query(`INSERT INTO salary_payments (salary_id, c_number, amount, payment_date, created_by_name)
    SELECT sg.id, sg.c_number, sg.final_amount, sg.payment_date, sg.posted_by_name FROM salary_generated sg
    WHERE sg.d_in = 0 AND sg.posted_at IS NOT NULL AND sg.c_number <> '' AND sg.final_amount > 0
      AND EXISTS (SELECT 1 FROM mainvoucher_t mv WHERE mv.c_number = sg.c_number AND mv.source_type = 'salary' AND mv.d_in = 0)
      AND NOT EXISTS (SELECT 1 FROM salary_payments sp WHERE sp.salary_id = sg.id)`, function (bErr, res) {
    if (bErr) return console.log('[DB] salary_payments carry-over:', bErr.message);
    if (res && res.affectedRows) console.log('[DB] salary_payments: ' + res.affectedRows + ' earlier salary voucher payments carried over');
  });
});

// What the live vouchers paid of each salary: { id: { paid (paise), payments: [...] } }.
// A payment whose voucher was deleted does not count.
function loadPaid(conn, ids, cb) {
  var out = {};
  ids.forEach(function (id) { out[id] = { paid: 0, payments: [] }; });
  if (!ids.length) return cb(null, out);
  conn.query('SELECT * FROM salary_payments WHERE d_in = 0 AND salary_id IN (?) ORDER BY id', [ids], function (err, pays) {
    if (err) return cb(err);
    var nos = Array.from(new Set(pays.map(function (p) { return p.c_number; })));
    if (!nos.length) return cb(null, out);
    conn.query("SELECT c_number, status FROM mainvoucher_t WHERE source_type = 'salary' AND d_in = 0 AND c_number IN (?)", [nos], function (vErr, vs) {
      if (vErr) return cb(vErr);
      var status = {};
      vs.forEach(function (v) { status[v.c_number] = Number(v.status) || 0; });
      pays.forEach(function (p) {
        var o = out[p.salary_id];
        if (!o || status[p.c_number] === undefined) return;
        o.paid += paise(p.amount);
        o.payments.push({ c_number: p.c_number, amount: money(p.amount), payment_date: p.payment_date, voucher_status: status[p.c_number], remarks: p.remarks || '' });
      });
      cb(null, out);
    });
  });
}
// Put paid_amount, balance, payments and the status they give on a salary row:
// Pending (nothing paid), Part Paid, or Paid. Its number is the voucher(s) that paid it.
function settle(r, p) {
  var fin = paise(r.final_amount), paid = p ? p.paid : 0;
  // Marked paid by hand before payments were recorded.
  var old = r.status === 'Paid' && !paid;
  if (old) paid = Math.max(fin, 0);
  r.payments = p ? p.payments : [];
  r.paid_amount = paid / 100;
  r.balance = Math.max(fin - paid, 0) / 100;
  r.status = old || (paid > 0 && paid >= fin) ? 'Paid' : paid > 0 ? 'Part Paid' : 'Pending';
  if (r.payments.length) r.c_number = r.payments.map(function (x) { return x.c_number; }).join(', ');
  else if (!old) r.c_number = '';
  return r;
}

// Times use the database clock (NOW / CURRENT_TIMESTAMP), the same clock that
// stamps trip_edit_history.changed_at, so "edited after generation" compares like with like.
var money = function (v) { var n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : 0; };
// A salary has its number only once a payment on Salary Payables gave it one.
// Numbers from the old flow are set aside until then; a Paid row keeps its own.
var hideOldNumber = function (r) {
  if (r && r.c_number && !r.posted_at && r.status !== 'Paid') { r.prev_c_number = r.c_number; r.c_number = ''; r.status = 'Pending'; }
  return r;
};
// What to call a row in a message: its number, or the name while it has none.
var refOf = function (r) { return (r.name || 'This salary') + "'s salary" + (r.c_number ? ' (' + r.c_number + ')' : ''); };
var norm = function (v) { return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase(); };
// A driver whose name carries the word VD (e.g. "VD Karre Babu") is a van driver.
var isVanName = function () {
  for (var i = 0; i < arguments.length; i++) if (/(^|[^a-z])vd([^a-z]|$)/i.test(String(arguments[i] || ''))) return true;
  return false;
};
exports.isVanName = isVanName;

function mainModel() { return require('./mainModel'); }

// Period '2026-12' = 21 Nov 2026 .. 20 Dec 2026.
function periodDates(period) {
  var m = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!m) return null;
  var end = moment(period + '-20', 'YYYY-MM-DD', true);
  if (!end.isValid()) return null;
  var start = end.clone().subtract(1, 'month').date(21);
  return { fromdate: start.format('YYYY-MM-DD'), todate: end.format('YYYY-MM-DD') };
}
exports.periodDates = periodDates;

function userName(auth, cb) {
  var id = Number(auth && auth.usid);
  if (!Number.isSafeInteger(id) || id <= 0) return cb(new Error('Invalid user'));
  sqldb.query('SELECT id, name FROM users WHERE id = ? AND d_in = 0', [id], function (err, rows) {
    if (err) return cb(err);
    if (!rows || !rows.length) return cb(new Error('Active user not found'));
    cb(null, { id: rows[0].id, name: rows[0].name });
  });
}

// Pay dates of a period: a calendar month when paid monthly.
function datesOf(period, payType) {
  return payType === 'monthly' ? require('./monthlySalaryModel').monthDates(period) : periodDates(period);
}

// Live sheet rows for a period, keyed person_type|person_id.
function liveSheet(period, payType, cb) {
  if (payType === 'monthly') {
    return require('./monthlySalaryModel').sheetRows(period, function (err, rows) {
      if (err) return cb(err);
      var map = {};
      rows.forEach(function (r) { map[r.person_type + '|' + r.person_id] = r; });
      cb(null, map);
    });
  }
  var dates = periodDates(period);
  mainModel().getsalaryreportMdl({ fromdate: dates.fromdate, todate: dates.todate, role: '' }, function (err, rows) {
    if (err) return cb(err);
    var map = {};
    (rows || []).forEach(function (r) { map[r.person_type + '|' + r.person_id] = r; });
    cb(null, map);
  });
}

var amountsOf = function (live, arrears, advances) {
  var duties = live ? Number(live.totalduties) || 0 : 0;
  var halts = live ? Number(live.halts) || 0 : 0;
  var dutyAmount = live ? money(live.amount) : 0;
  var monthly = !!live && live.monthly_salary !== undefined;
  return {
    // Paid monthly: duties are the present days.
    trips: live ? Number(live.trips) || 0 : 0, duties: duties, halts: halts,
    present_days: monthly ? Number(live.present_days) || 0 : null,
    absent_days: monthly ? Number(live.absent_days) || 0 : null,
    monthly_salary: monthly ? money(live.monthly_salary) : null, paid_days: monthly ? live.paid_days : null, target_trips: monthly ? live.target_trips : null,
    rate: live ? money(live.rate) : 0, duty_amount: dutyAmount,
    // Paid monthly: the row's own dates (a van driver's pay period, a staff member's calendar month).
    fromdate: monthly && live.fromdate || null, todate: monthly && live.todate || null,
    final_amount: money(dutyAmount + money(arrears) - money(advances)),
  };
};

// List generated salaries (one period, or all), each compared with the live
// sheet and with crew edits made after it was generated.
exports.listMdl = function (data, callback) {
  var where = 'd_in = 0', params = [];
  if (data.period) { where += ' AND period = ?'; params.push(String(data.period)); }
  if (data.pay_type) { where += ' AND pay_type = ?'; params.push(String(data.pay_type)); }
  // The Salary Report lists saved salaries as they are: no live sheet to compare.
  var plain = !!data.plain;
  sqldb.query('SELECT * FROM salary_generated WHERE ' + where + ' ORDER BY period DESC, id DESC', params, function (err, rows) {
    if (err) return callback(err);
    rows = (rows || []).map(hideOldNumber);
    loadPaid(sqldb, rows.map(function (r) { return r.id; }), function (pErr, paidMap) {
    if (pErr) return callback(pErr);
    rows.forEach(function (r) { settle(r, paidMap[r.id]); });
    if (plain) return callback(null, rows);
    var periods = Array.from(new Set(rows.map(function (r) { return r.pay_type + '|' + r.period; })));
    var live = {}, changes = {};
    var i = 0;
    (function next() {
      if (i >= periods.length) return finish();
      var p = periods[i++], payType = p.split('|')[0], period = p.split('|')[1], dates = datesOf(period, payType);
      if (!dates) return next();
      liveSheet(period, payType, function (lErr, map) {
        if (lErr) return callback(lErr);
        live[p] = map;
        if (payType === 'monthly') return next();
        mainModel().getsalarychangesMdl(dates, function (cErr, list) {
          if (cErr) return callback(cErr);
          changes[p] = list || [];
          next();
        });
      });
    })();
    function finish() {
      callback(null, rows.map(function (r) {
        var lv = (live[r.pay_type + '|' + r.period] || {})[r.person_type + '|' + r.person_id];
        var liveDuties = lv ? Number(lv.totalduties) || 0 : 0;
        var liveHalts = lv ? Number(lv.halts) || 0 : 0;
        var liveAmount = lv ? money(lv.amount) : 0;
        var since = moment(r.refreshed_at || r.generated_at);
        var names = [norm(r.name), norm(r.dl_name)].filter(Boolean);
        var kind = r.person_type === 'helper' ? 'helper' : 'driver';
        var edits = [];
        // Crew edits matter to duty pay; a monthly row changes through attendance and trip counts.
        (r.person_type === 'staff' || r.pay_type === 'monthly' ? [] : changes[r.pay_type + '|' + r.period] || []).forEach(function (c) {
          if (!moment(c.changed_at).isAfter(since)) return;
          (c.changes || []).forEach(function (p) {
            var pk = p.role === 'Helper' ? 'helper' : 'driver';
            if (pk !== kind) return;
            if (names.indexOf(norm(p.from)) >= 0 || names.indexOf(norm(p.to)) >= 0) {
              edits.push({ c_number: c.c_number, trip_date: c.trip_date, role: p.role, from: p.from, to: p.to, changed_by_name: c.changed_by_name, changed_at: c.changed_at });
            }
          });
        });
        var countsChanged = liveDuties !== Number(r.duties) || liveHalts !== Number(r.halts) || liveAmount !== money(r.duty_amount);
        var liveTrips = lv ? Number(lv.trips) || 0 : 0;
        if (r.pay_type === 'monthly' && liveTrips !== Number(r.trips)) countsChanged = true;
        // Paid for other dates (van drivers were on the calendar month before the 21st-to-20th period): nothing to redo.
        if (r.status === 'Paid' && lv && lv.fromdate && String(r.fromdate).slice(0, 10) !== lv.fromdate) countsChanged = false;
        return Object.assign({}, r, {
          live_trips: liveTrips,
          live_present: lv && r.pay_type === 'monthly' ? Number(lv.present_days) || 0 : null,
          live_absent: lv && r.pay_type === 'monthly' ? Number(lv.absent_days) || 0 : null,
          live_duties: liveDuties, live_halts: liveHalts, live_amount: liveAmount,
          counts_changed: countsChanged, edits_after: edits,
          needs_attention: countsChanged || edits.length > 0,
        });
      }));
    }
    });
  });
};

var nowIST = function () { return moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss'); };

// work(conn, done) inside one transaction: all of it is saved or none.
function inTransaction(work, cb) {
  sqldb.getConnection(function (cErr, conn) {
    if (cErr) return cb(cErr);
    conn.beginTransaction(function (tErr) {
      if (tErr) { conn.release(); return cb(tErr); }
      work(conn, function (err, out) {
        if (err) return conn.rollback(function () { conn.release(); cb(err); });
        conn.commit(function (kErr) {
          if (kErr) return conn.rollback(function () { conn.release(); cb(kErr); });
          conn.release();
          cb(null, out);
        });
      });
    });
  });
}

// Debit / Credit lines as the screen sends them: [{ ledger_id, amount }], kept
// in paise so splitting them never loses a rupee to rounding.
var paise = function (v) { return Math.round((Number(v) || 0) * 100); };
var sumPaise = function (list) { return list.reduce(function (t, l) { return t + l.left; }, 0); };
function ledgerLines(list) {
  return (Array.isArray(list) ? list : []).map(function (l) { return { ledger_id: Number(l && l.ledger_id) || 0, left: paise(l && l.amount) }; })
    .filter(function (l) { return l.ledger_id || l.left; });
}
// What the voucher says: whose salaries, for which dates, and how much of each.
function voucherText(rows) {
  var shown = function (d) { return moment(String(d).slice(0, 10), 'YYYY-MM-DD').format('DD MMM YYYY'); };
  var span = Array.from(new Set(rows.map(function (r) { return shown(r.fromdate) + ' to ' + shown(r.todate); }))).join(', ');
  var part = function (r) { return r.pay < paise(r.final_amount) ? ' (part payment ' + r.pay / 100 + ' of ' + money(r.final_amount) + ')' : ''; };
  if (rows.length === 1) return 'Salary of ' + (rows[0].name || '') + ' for ' + span + part(rows[0]);
  return 'Salaries of ' + rows.length + ' employees for ' + span + ': ' + rows.map(function (r) { return (r.name || '') + ' ' + r.pay / 100 + part(r); }).join(', ');
}
// After a voucher went away, set its salaries to what their remaining payments
// say: the number of the last voucher left, or nothing at all.
function restate(conn, ids, cb) {
  if (!ids.length) return cb(null);
  loadPaid(conn, ids, function (err, map) {
    if (err) return cb(err);
    var sql = [], params = [];
    ids.forEach(function (id) {
      var last = map[id].payments[map[id].payments.length - 1];
      if (last) { sql.push("UPDATE salary_generated SET c_number = ?, status = 'Generated' WHERE id = ?"); params.push(last.c_number, id); }
      else {
        sql.push("UPDATE salary_generated SET prev_c_number = COALESCE(NULLIF(c_number, ''), prev_c_number), c_number = '', status = 'Pending', debit_ledger_id = NULL, debit_ledger_name = NULL, credit_ledger_id = NULL, credit_ledger_name = NULL, payment_date = NULL, posted_by_name = NULL, posted_at = NULL WHERE id = ?");
        params.push(id);
      }
    });
    conn.query(sql.join('; '), params, cb);
  });
}

// Pay on Salary Payables: payments = [{ id, amount }] for the ticked salaries
// (amount up to the salary's balance, so a salary can be paid in parts) + Debit
// and Credit lines (several ledgers a side, each side adding up to the amounts
// being paid) + payment date. Makes one Payment voucher with the lines as
// entered, pending approval, numbered S<YYMMDD><NNN>, and records what it pays
// of each salary. ids = [...] without amounts pays each one's whole balance.
var posting = false;
exports.postMdl = function (auth, data, callback) {
  var refuse = function (message, status) { var e = new Error(message); e.refuse = status || 400; return e; };
  var want = {}, notes = {};
  var text = function (v) { return String(v == null ? '' : v).trim().slice(0, 500); };
  var overall = text(data.remarks);
  var idOf = function (v) { var n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
  (Array.isArray(data.payments) ? data.payments : []).forEach(function (p) { var id = idOf(p && p.id); if (id) { want[id] = paise(p.amount); notes[id] = text(p.remarks); } });
  (Array.isArray(data.ids) ? data.ids : []).forEach(function (v) { var id = idOf(v); if (id && want[id] === undefined) want[id] = null; });
  var ids = Object.keys(want).map(Number);
  var debits = ledgerLines(data.debit), credits = ledgerLines(data.credit), both = debits.concat(credits);
  var date = String(data.payment_date || '');
  if (!ids.length) return callback(null, { status: 400, message: 'Tick at least one salary' });
  if (!debits.length) return callback(null, { status: 400, message: 'Pick the Debit ledger' });
  if (!credits.length) return callback(null, { status: 400, message: 'Pick the Credit ledger' });
  if (both.some(function (l) { return !l.ledger_id || !(l.left > 0); })) return callback(null, { status: 400, message: 'Every Debit / Credit row needs a ledger and an amount' });
  if (new Set(both.map(function (l) { return l.ledger_id; })).size !== both.length) return callback(null, { status: 400, message: 'The same ledger is picked twice' });
  if (!moment(date, 'YYYY-MM-DD', true).isValid()) return callback(null, { status: 400, message: 'Pick the payment date' });
  if (date > nowIST().slice(0, 10)) return callback(null, { status: 400, message: 'The payment date cannot be in the future' });
  if (posting) return callback(null, { status: 409, message: 'A salary payment is being saved right now. Try again in a moment.' });
  posting = true;
  var number = '', count = 0, total = 0;
  inTransaction(function (conn, done) {
    userName(auth, function (uErr, user) {
      if (uErr) return done(uErr);
      conn.query("SELECT * FROM mainmasterssubchildtwo WHERE id IN (?) AND d_in = 0; SELECT id FROM voucher_type WHERE voucher_type = 'Payment' AND d_in = 0 LIMIT 1; SELECT * FROM salary_generated WHERE id IN (?) AND d_in = 0 ORDER BY name, id FOR UPDATE", [both.map(function (l) { return l.ledger_id; }), ids], function (err, res) {
        if (err) return done(err);
        var find = function (id) { return res[0].filter(function (l) { return Number(l.id) === id; })[0]; };
        both.forEach(function (l) { l.ledger = find(l.ledger_id); });
        var typeId = res[1][0] ? res[1][0].id : null, rows = res[2].map(hideOldNumber);
        if (both.some(function (l) { return !l.ledger; })) return done(refuse('A picked ledger is no longer in the Ledger master'));
        if (rows.length !== ids.length) return done(refuse('Some ticked salaries were deleted. Reload and try again.', 409));
        loadPaid(conn, ids, function (pErr, paidMap) {
          if (pErr) return done(pErr);
          rows.forEach(function (r) { settle(r, paidMap[r.id]); r.left = paise(r.balance); r.pay = want[r.id] === null ? r.left : want[r.id]; });
          var paid = rows.filter(function (r) { return r.status === 'Paid'; })[0];
          if (paid) return done(refuse((paid.name || 'This salary') + "'s salary is already fully paid", 409));
          var none = rows.filter(function (r) { return !(r.left > 0); })[0];
          if (none) return done(refuse((none.name || 'This salary') + "'s salary has nothing to pay. Untick it or change its amounts."));
          var zero = rows.filter(function (r) { return !(r.pay > 0); })[0];
          if (zero) return done(refuse('Enter the amount to pay for ' + (zero.name || 'every ticked salary')));
          var over = rows.filter(function (r) { return r.pay > r.left; })[0];
          if (over) return done(refuse((over.name || 'A salary') + ': only ' + (over.left / 100).toFixed(2) + ' is left to pay, not ' + (over.pay / 100).toFixed(2), 409));
          var due = rows.reduce(function (t, r) { return t + r.pay; }, 0);
          if (sumPaise(debits) !== due || sumPaise(credits) !== due) return done(refuse('Debit (' + (sumPaise(debits) / 100).toFixed(2) + ') and Credit (' + (sumPaise(credits) / 100).toFixed(2) + ') must both equal the amount being paid (' + (due / 100).toFixed(2) + ')'));
          // Past the highest number on both tables: a deleted voucher's number is only left on mainvoucher_t.
          refnum.nextRefNumber(conn, 'salary_generated', 'S', date, function (nErr, a) {
           if (nErr) return done(nErr);
           refnum.nextRefNumber(conn, 'mainvoucher_t', 'S', date, function (mErr, b) {
            if (mErr) return done(mErr);
            number = Number(a.slice(1)) > Number(b.slice(1)) ? a : b; count = rows.length; total = due;
            var iTs = nowIST();
            var head = { description: voucherText(rows) + (overall ? ' | Remarks: ' + overall : ''), name: rows.length === 1 ? rows[0].name || '' : '', valueDate: '', vehicleNo: '', creditanddebitamount: String(due / 100),
              i_ts: iTs, vouchertype: 'Payment', voucher_type_id: typeId, voucherdate: date, status: 0, d_in: 0, c_id: 0, c_number: number, entry_by: user.name, user_id: user.id };
            conn.query('INSERT INTO mainvoucher_t SET ?', Object.assign({}, head, { source_type: 'salary' }), function (hErr, h) {
              if (hErr) return done(hErr);
              var names = function (list) { return list.map(function (x) { return x.ledger.temple_name; }).join(', ').slice(0, 200); };
              var line = function (x, type) {
                var l = x.ledger;
                return Object.assign({}, head, { lastinsert_id: String(h.insertId), account_type: type, amount: String(x.left / 100), ledger_id: l.id, expensives: l.temple_name,
                  parent_subgroup_id: l.parent_subgroup_id, parent_subchild_id: l.parent_subchild_id, child: l.child, staticname: l.staticname, district_id: l.district_id,
                  mandal_name: l.mandal_name, mandal_id: l.mandal_id, subchildtwo: l.subchildtwo, subchildtwo_id: l.subchildtwo_id, village_id: l.village_id, parent_grp_level: l.parent_grp_level });
              };
              // prev_c_number first: MySQL assigns left to right.
              conn.query(both.map(function () { return 'INSERT INTO mainvoucher_subt SET ?; '; }).join('') + "INSERT INTO salary_payments (salary_id, c_number, amount, payment_date, created_by_name, remarks, voucher_remarks) VALUES ?; UPDATE salary_generated SET prev_c_number = COALESCE(NULLIF(c_number, ''), prev_c_number), c_number = ?, status = 'Generated', debit_ledger_id = ?, debit_ledger_name = ?, credit_ledger_id = ?, credit_ledger_name = ?, payment_date = ?, posted_by_name = ?, posted_at = NOW() WHERE id IN (?); INSERT INTO mainvoucher_audit (c_number, action, action_by_id, action_by_name, action_at, changes_note) VALUES (?, 'created', ?, ?, ?, 'Paid from Salary Payables')",
                debits.map(function (x) { return line(x, 'Debit Account'); }).concat(credits.map(function (x) { return line(x, 'Credit Account'); }),
                  [rows.map(function (r) { return [r.id, number, r.pay / 100, date, user.name, notes[r.id] || null, overall || null]; }), number, debits[0].ledger.id, names(debits), credits[0].ledger.id, names(credits), date, user.name, ids, number, String(user.id), user.name, iTs]), done);
            });
           });
          });
        });
      });
    });
  }, function (err) {
    posting = false;
    if (err && err.refuse) return callback(null, { status: err.refuse, message: err.message });
    if (err) return callback(err);
    callback(null, { status: 200, message: count + ' salar' + (count === 1 ? 'y' : 'ies') + ' (Rs ' + (total / 100).toLocaleString('en-IN') + ') entered in voucher ' + number, number: number });
  });
};

// Salary Approvals: each voucher with its ledger lines and what it pays of
// which salary. pay_type keeps only the vouchers with a salary of that kind.
exports.vouchersMdl = function (data, callback) {
  var payType = data.pay_type === 'monthly' || data.pay_type === 'duty' ? data.pay_type : '';
  sqldb.query("SELECT id, c_number, voucherdate, status, creditanddebitamount, description, entry_by, i_ts, admin_status_by_name, admin_status_by_date, rejection_reason FROM mainvoucher_t WHERE source_type = 'salary' AND d_in = 0 ORDER BY id DESC", function (err, vouchers) {
    if (err) return callback(err);
    var nos = vouchers.map(function (v) { return v.c_number; });
    if (!nos.length) return callback(null, []);
    sqldb.query('SELECT c_number, account_type, amount, ledger_id, expensives FROM mainvoucher_subt WHERE d_in = 0 AND c_number IN (?) ORDER BY id; SELECT * FROM salary_payments WHERE d_in = 0 AND c_number IN (?) ORDER BY id', [nos, nos], function (vErr, res) {
      if (vErr) return callback(vErr);
      var ids = Array.from(new Set(res[1].map(function (p) { return Number(p.salary_id); })));
      if (!ids.length) return callback(null, []);
      sqldb.query('SELECT id, batch_no, name, person_type, is_van, pay_type, period, fromdate, todate, duty_amount, arrears, advances, final_amount, status, posted_at, c_number FROM salary_generated WHERE d_in = 0 AND id IN (?) ORDER BY name, id', [ids], function (sErr, salaries) {
        if (sErr) return callback(sErr);
        loadPaid(sqldb, ids, function (pErr, map) {
          if (pErr) return callback(pErr);
          salaries.forEach(function (s) { settle(hideOldNumber(s), map[s.id]); });
          callback(null, vouchers.map(function (v) {
            var mine = function (r) { return r.c_number === v.c_number; };
            var pays = res[1].filter(mine);
            var list = salaries.filter(function (s) { return pays.some(function (p) { return Number(p.salary_id) === s.id; }); }).map(function (s) {
              var amount = pays.filter(function (p) { return Number(p.salary_id) === s.id; }).reduce(function (t, p) { return t + paise(p.amount); }, 0) / 100;
              var note = pays.filter(function (p) { return Number(p.salary_id) === s.id && p.remarks; }).map(function (p) { return p.remarks; }).join('; ');
              return Object.assign({}, s, { payments: undefined, c_number: v.c_number, pay_amount: amount, pay_remarks: note });
            });
            return Object.assign({}, v, { lines: res[0].filter(mine), salaries: list, remarks: (pays.filter(function (p) { return p.voucher_remarks; })[0] || {}).voucher_remarks || '' });
          }).filter(function (v) { return v.salaries.length && (!payType || v.salaries.some(function (s) { return s.pay_type === payType; })); }));
        });
      });
    });
  });
};

// Delete a voucher that is not approved: what it paid goes back on to the
// balance of its salaries, to be paid again on Salary Payables.
exports.deleteVoucherMdl = function (auth, data, callback) {
  var no = String(data.c_number || ''), count = 0;
  var refuse = function (message, status) { var e = new Error(message); e.refuse = status; return e; };
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    inTransaction(function (conn, done) {
      conn.query("SELECT id, status FROM mainvoucher_t WHERE c_number = ? AND source_type = 'salary' AND d_in = 0 FOR UPDATE; SELECT salary_id FROM salary_payments WHERE c_number = ? AND d_in = 0 FOR UPDATE", [no, no], function (err, res) {
        if (err) return done(err);
        var v = res[0][0], ids = Array.from(new Set(res[1].map(function (p) { return Number(p.salary_id); })));
        if (!v) return done(refuse('Voucher not found', 404));
        if (Number(v.status) === 1) return done(refuse(no + ' is approved. Reopen it before deleting', 409));
        count = ids.length;
        conn.query("UPDATE mainvoucher_t SET d_in = 1, deleted_by_id = ?, deleted_by_name = ?, deleted_by_date = ? WHERE id = ?; UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0; UPDATE salary_payments SET d_in = 1 WHERE c_number = ? AND d_in = 0; " +
          "INSERT INTO mainvoucher_audit (c_number, action, action_by_id, action_by_name, action_at, changes_note) VALUES (?, 'deleted', ?, ?, ?, '')",
          [user.id, user.name, nowIST(), v.id, no, no, no, String(user.id), user.name, nowIST()], function (dErr) {
            if (dErr) return done(dErr);
            restate(conn, ids, done);
          });
      });
    }, function (err) {
      if (err && err.refuse) return callback(null, { status: err.refuse, message: err.message });
      if (err) return callback(err);
      callback(null, { status: 200, message: no + ' deleted. What it paid of ' + count + ' salar' + (count === 1 ? 'y' : 'ies') + ' is back in Salary Payables' });
    });
  });
};

var generatingPeriods = new Set();

// Move to Salary Payables (no number yet): rows = [{ person_type, person_id, arrears, advances, remarks }].
// Counts are taken from the live sheet here, never from the browser.
exports.generateMdl = function (auth, data, callback) {
  var period = String(data.period || '');
  var payType = data.pay_type === 'monthly' ? 'monthly' : 'duty';
  var dates = datesOf(period, payType);
  if (!dates) return callback(null, { status: 400, message: payType === 'monthly' ? 'Pick a month' : 'Pick a pay period' });
  var picked = Array.isArray(data.rows) ? data.rows.filter(function (r) { return r && r.person_type && r.person_id; }) : [];
  if (!picked.length) return callback(null, { status: 400, message: 'Tick at least one employee' });
  for (var k = 0; k < picked.length; k++) {
    if (money(picked[k].arrears) < 0 || money(picked[k].advances) < 0) return callback(null, { status: 400, message: 'Arrears and advances cannot be negative' });
  }
  // One Generate per period at a time: the duplicate check below and the
  // insert are not atomic, so a second request waits its turn to be refused.
  if (generatingPeriods.has(period)) return callback(null, { status: 409, message: 'Salaries for this period are being saved right now. Try again in a moment.' });
  generatingPeriods.add(period);
  var done_ = callback;
  callback = function (err, out) { generatingPeriods.delete(period); done_(err, out); };
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    sqldb.query('SELECT person_type, person_id, name, c_number, status, posted_at FROM salary_generated WHERE period = ? AND d_in = 0', [period], function (dErr, done) {
      if (dErr) return callback(dErr);
      var already = {};
      (done || []).map(hideOldNumber).forEach(function (d) { already[d.person_type + '|' + d.person_id] = d; });
      var dup = picked.filter(function (r) { return already[r.person_type + '|' + r.person_id]; });
      if (dup.length) {
        var d0 = already[dup[0].person_type + '|' + dup[0].person_id];
        return callback(null, { status: 409, message: (d0.name || 'An employee') + ' is already in Salary Payables for this period' + (d0.c_number ? ' (' + d0.c_number + ')' : '') + (dup.length > 1 ? ' and ' + (dup.length - 1) + ' more' : '') + '. Delete it there first to add it again.' });
      }
      liveSheet(period, payType, function (lErr, map) {
        if (lErr) return callback(lErr);
        var missing = picked.filter(function (r) { return !map[r.person_type + '|' + r.person_id]; });
        if (missing.length) return callback(null, { status: 400, message: (payType === 'monthly' ? 'Some ticked people are no longer on the register.' : 'Some ticked employees have no approved trips in this period any more.') + ' Reload the sheet and try again.' });
        var live_ = picked.map(function (r) { return map[r.person_type + '|' + r.person_id]; });
        var noSalary = payType === 'monthly' && live_.filter(function (lv) { return !(lv.monthly_salary > 0); })[0];
        if (noSalary) return callback(null, { status: 400, message: 'Set a monthly salary for ' + noSalary.name + ' first' });
        var onMonthly = payType === 'duty' && live_.filter(function (lv) { return lv.is_van || lv.is_monthly; })[0];
        if (onMonthly) return callback(null, { status: 400, message: onMonthly.name + ' is on Staff Attendance, paid on Monthly Salaries' });
        sqldb.getConnection(function (cErr, conn) {
          if (cErr) return callback(cErr);
          conn.beginTransaction(function (tErr) {
            if (tErr) { conn.release(); return callback(tErr); }
              nextGroupNo(conn, nowIST(), function (gErr, groupNo) {
                if (gErr) return conn.rollback(function () { conn.release(); callback(gErr); });
                var values = picked.map(function (r) {
                  var lv = map[r.person_type + '|' + r.person_id];
                  var a = amountsOf(lv, r.arrears, r.advances);
                  return ['', period, a.fromdate || dates.fromdate, a.todate || dates.todate, lv.person_type, Number(lv.person_id), lv.name, lv.dl_name, lv.id_number,
                    lv.person_type === 'driver' && lv.is_van ? 1 : 0, a.trips, a.duties, a.halts, a.rate, a.duty_amount, money(r.arrears), money(r.advances), a.final_amount,
                    String(r.remarks || '').slice(0, 2000), 'Pending', user.id, user.name, a.present_days, a.absent_days, lv.designation || null, payType, a.monthly_salary, a.paid_days, a.target_trips, groupNo];
                });
                conn.query(`INSERT INTO salary_generated (c_number, period, fromdate, todate, person_type, person_id, name, dl_name, id_number,
                    is_van, trips, duties, halts, rate, duty_amount, arrears, advances, final_amount, remarks, status, generated_by_id, generated_by_name, present_days, absent_days, designation, pay_type, monthly_salary, paid_days, target_trips, batch_no) VALUES ?`,
                  [values], function (iErr) {
                    if (iErr) return conn.rollback(function () { conn.release(); callback(iErr); });
                    conn.commit(function (cmErr) {
                      conn.release();
                      if (cmErr) return callback(cmErr);
                      callback(null, { status: 200, message: picked.length + ' salar' + (picked.length === 1 ? 'y' : 'ies') + ' moved to Salary Payables as group ' + groupNo, group: groupNo });
                    });
                  });
              });
          });
        });
      });
    });
  });
};

// Edit the typed amounts / remarks, optionally pulling the live counts in
// (refresh). A fully paid salary cannot change, and a part-paid one cannot go
// below what was already paid.
exports.updateMdl = function (auth, data, callback) {
  var id = Number(data.id);
  if (!id) return callback(null, { status: 400, message: 'Salary not found' });
  if (data.action === 'pay') return callback(null, { status: 400, message: 'Salaries are paid on Pay Roll > Salary Payables now. Reload the page.' });
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    sqldb.query('SELECT * FROM salary_generated WHERE id = ? AND d_in = 0', [id], function (err, rows) {
      if (err) return callback(err);
      var row = hideOldNumber(rows && rows[0]);
      if (!row) return callback(null, { status: 404, message: 'Salary not found' });
      loadPaid(sqldb, [id], function (pErr, map) {
      if (pErr) return callback(pErr);
      settle(row, map[id]);
      if (row.status === 'Paid') return callback(null, { status: 409, message: refOf(row) + ' is already paid and cannot be changed' });
      var arrears = data.arrears === undefined ? row.arrears : money(data.arrears);
      var advances = data.advances === undefined ? row.advances : money(data.advances);
      if (arrears < 0 || advances < 0) return callback(null, { status: 400, message: 'Arrears and advances cannot be negative' });
      var remarks = data.remarks === undefined ? row.remarks : String(data.remarks || '').slice(0, 2000);
      var save = function (counts) {
        var a = counts || { trips: row.trips, duties: row.duties, halts: row.halts, rate: row.rate, duty_amount: money(row.duty_amount), present_days: row.present_days, absent_days: row.absent_days, monthly_salary: row.monthly_salary, paid_days: row.paid_days, target_trips: row.target_trips };
        var finalAmount = money(money(a.duty_amount) + money(arrears) - money(advances));
        if (finalAmount < row.paid_amount) return callback(null, { status: 400, message: (row.name || 'This salary') + ' was already paid ' + row.paid_amount.toFixed(2) + ' (' + row.c_number + '), so the final amount cannot go below that. It would be ' + finalAmount.toFixed(2) + '.' });
        var sql = 'UPDATE salary_generated SET trips = ?, duties = ?, halts = ?, present_days = ?, absent_days = ?, monthly_salary = ?, paid_days = ?, target_trips = ?, rate = ?, duty_amount = ?, arrears = ?, advances = ?, final_amount = ?, remarks = ?, updated_by_name = ?, updated_at = NOW(), edit_reason = COALESCE(?, edit_reason)' +
          (counts ? ', refreshed_at = NOW()' : '') + (counts && counts.fromdate ? ', fromdate = ?, todate = ?' : '') + ' WHERE id = ? AND d_in = 0';
        var params = [a.trips, a.duties, a.halts, a.present_days, a.absent_days, a.monthly_salary, a.paid_days, a.target_trips, a.rate, a.duty_amount, arrears, advances, finalAmount, remarks, user.name, data.reason ? String(data.reason).slice(0, 2000) : null].concat(counts && counts.fromdate ? [counts.fromdate, counts.todate] : [], [id]);
        sqldb.query(sql, params, function (sErr) {
          if (sErr) return callback(sErr);
          callback(null, { status: 200, message: (row.name || 'This salary') + "'s salary" + (counts ? (row.pay_type === 'monthly' ? ' refreshed with the latest attendance and trips' : ' refreshed with the latest trips') : ' updated') });
        });
      };
      if (!data.refresh) return save(null);
      liveSheet(row.period, row.pay_type, function (lErr, map2) {
        if (lErr) return callback(lErr);
        var lv = map2[row.person_type + '|' + row.person_id];
        if (row.pay_type === 'monthly' && !(lv && lv.monthly_salary > 0)) return callback(null, { status: 400, message: row.name + ' has no monthly salary now, or is off the register' });
        save(amountsOf(lv, arrears, advances));
      });
      });
    });
  });
};

// A salary with a payment against it stays: delete the voucher that paid it first.
exports.deleteMdl = function (auth, data, callback) {
  var id = Number(data.id);
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    sqldb.query('SELECT name, c_number, status, posted_at, final_amount FROM salary_generated WHERE id = ? AND d_in = 0', [id], function (err, rows) {
      if (err) return callback(err);
      var row = hideOldNumber(rows && rows[0]);
      if (!row) return callback(null, { status: 404, message: 'Salary not found' });
      loadPaid(sqldb, [id], function (pErr, map) {
        if (pErr) return callback(pErr);
        settle(row, map[id]);
        if (row.payments.length) return callback(null, { status: 409, message: (row.name || 'This salary') + "'s salary has " + row.paid_amount.toFixed(2) + ' paid in ' + row.c_number + '. Delete that voucher in Salary Approvals first.' });
        if (row.status === 'Paid') return callback(null, { status: 409, message: refOf(row) + ' is already paid and cannot be deleted' });
        sqldb.query('UPDATE salary_generated SET d_in = 1, deleted_by_name = ?, deleted_at = NOW() WHERE id = ?', [user.name, id], function (dErr) {
          if (dErr) return callback(dErr);
          callback(null, { status: 200, message: (row.name || 'This salary') + "'s salary deleted" });
        });
      });
    });
  });
};
