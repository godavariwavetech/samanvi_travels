// Generated salaries (Payroll > Salary Generation).
//
// The salary sheet itself is live (getsalaryreportMdl counts approved trips).
// Ticking employees on it moves them to Salary Payments: one salary_generated
// row per employee for the pay period, status Pending and no number yet. There
// the rows are ticked, a Debit ledger (Salaries) and a Credit ledger (the bank)
// are picked, and Generate (postMdl) makes ONE Payment voucher for everything
// ticked, numbered S<YYMMDD><NNN> after the payment date. Every salary in it
// carries that number as its Salary Ref. The voucher is reviewed on the
// Generated Vouchers tab of the salary pages, not on Voucher Approvals. Rows from
// before this step existed carry a number nobody generated here: it is hidden
// (hideOldNumber), and Generate gives them a new one, keeping the old in
// prev_c_number. A row
// keeps what was generated - trips, duties, halts, rate, duty amount - plus the
// amounts typed in (arrears / bonus added, advances / deductions taken off) and
// remarks: Final Amount = Duty Amount + Arrears - Advances.
//
// Trips can still change after a salary was generated (a crew swap, a trip
// approved late or re-opened). Every read compares each generated row with the
// live sheet and with the crew edits made since it was generated, and flags
// the row so the page can say so; Refresh pulls the live counts into the row.
// An employee is generated once per period; delete the row to generate again.
// A Paid row is locked.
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

// Times use the database clock (NOW / CURRENT_TIMESTAMP), the same clock that
// stamps trip_edit_history.changed_at, so "edited after generation" compares like with like.
var money = function (v) { var n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : 0; };
// A salary has its number only once Generate on Salary Payments gave it one.
// Numbers from the old flow are set aside until then; a Paid row keeps its own.
var hideOldNumber = function (r) {
  if (r && r.c_number && !r.posted_at && r.status !== 'Paid') { r.prev_c_number = r.c_number; r.c_number = ''; r.status = 'Pending'; }
  return r;
};
// What to call a row in a message: its number, or the name while it has none.
var refOf = function (r) { return (r.name || 'This salary') + "'s salary" + (r.c_number ? ' (' + r.c_number + ')' : ''); };
// The live voucher a salary is in (same number, shared by all salaries generated together), or null.
function voucherOf(conn, row, cb) {
  if (!row.c_number) return cb(null, null);
  conn.query("SELECT id, status FROM mainvoucher_t WHERE c_number = ? AND source_type = 'salary' AND d_in = 0 ORDER BY id DESC LIMIT 1", [row.c_number], function (err, rows) {
    cb(err, rows && rows[0] || null);
  });
}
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
  sqldb.query("SELECT salary_generated.*, (SELECT mv.status FROM mainvoucher_t mv WHERE mv.c_number = salary_generated.c_number AND salary_generated.c_number <> '' AND mv.source_type = 'salary' AND mv.d_in = 0 ORDER BY mv.id DESC LIMIT 1) AS voucher_status FROM salary_generated WHERE " + where + ' ORDER BY period DESC, id DESC', params, function (err, rows) {
    if (err) return callback(err);
    rows = (rows || []).map(hideOldNumber);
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
        // Its voucher was deleted: not generated any more.
        if (r.c_number && r.status !== 'Paid' && r.voucher_status == null) { r.c_number = ''; r.status = 'Pending'; }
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
// What the voucher says: whose salaries, for which dates.
function voucherText(rows) {
  var shown = function (d) { return moment(String(d).slice(0, 10), 'YYYY-MM-DD').format('DD MMM YYYY'); };
  var span = Array.from(new Set(rows.map(function (r) { return shown(r.fromdate) + ' to ' + shown(r.todate); }))).join(', ');
  if (rows.length === 1) return 'Salary of ' + (rows[0].name || '') + ' for ' + span;
  return 'Salaries of ' + rows.length + ' employees for ' + span + ': ' + rows.map(function (r) { return (r.name || '') + ' ' + money(r.final_amount); }).join(', ');
}
// After one of its salaries was edited or deleted, make the voucher match the
// salaries still in it: lines keep what they had, the last one on each side
// takes the difference. With no salary left the voucher is deleted.
function syncVoucher(conn, cNumber, voucherId, user, cb) {
  conn.query('SELECT name, fromdate, todate, final_amount FROM salary_generated WHERE c_number = ? AND d_in = 0 ORDER BY name, id; SELECT id, account_type, amount FROM mainvoucher_subt WHERE c_number = ? AND d_in = 0 ORDER BY id FOR UPDATE', [cNumber, cNumber], function (err, res) {
    if (err) return cb(err);
    var rows = res[0], lines = res[1];
    if (!rows.length) {
      return conn.query('UPDATE mainvoucher_t SET d_in = 1, deleted_by_id = ?, deleted_by_name = ?, deleted_by_date = ? WHERE id = ?; UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0',
        [user.id, user.name, nowIST(), voucherId, cNumber], cb);
    }
    var due = rows.reduce(function (t, r) { return t + paise(r.final_amount); }, 0), total = String(due / 100), text = voucherText(rows), name = rows.length === 1 ? rows[0].name || '' : '';
    var sql = ['UPDATE mainvoucher_t SET creditanddebitamount = ?, description = ?, name = ?, updatedby_id = ?, updatedby_name = ?, updatedby_date = ? WHERE id = ?', 'UPDATE mainvoucher_subt SET creditanddebitamount = ?, description = ?, name = ? WHERE c_number = ? AND d_in = 0'];
    var params = [total, text, name, user.id, user.name, nowIST(), voucherId, total, text, name, cNumber];
    ['Debit Account', 'Credit Account'].forEach(function (type) {
      var side = lines.filter(function (l) { return l.account_type === type; }), left = due;
      side.forEach(function (l, i) {
        var amt = i === side.length - 1 ? left : Math.min(paise(l.amount), left);
        left -= amt;
        sql.push('UPDATE mainvoucher_subt SET amount = ?, d_in = ? WHERE id = ?');
        params.push(String(amt / 100), amt > 0 ? 0 : 1, l.id);
      });
    });
    conn.query(sql.join('; '), params, cb);
  });
}

// Generate on Salary Payments: ids ticked + Debit and Credit lines (several
// ledgers a side, each side adding up to the ticked salaries) + payment date.
// Makes one Payment voucher with the lines as entered, pending approval, and
// gives every ticked salary its S number.
var posting = false;
exports.postMdl = function (auth, data, callback) {
  var refuse = function (message, status) { var e = new Error(message); e.refuse = status || 400; return e; };
  var ids = Array.from(new Set((Array.isArray(data.ids) ? data.ids : []).map(Number).filter(function (n) { return Number.isSafeInteger(n) && n > 0; })));
  var debits = ledgerLines(data.debit), credits = ledgerLines(data.credit), both = debits.concat(credits);
  var date = String(data.payment_date || '');
  if (!ids.length) return callback(null, { status: 400, message: 'Tick at least one salary' });
  if (!debits.length) return callback(null, { status: 400, message: 'Pick the Debit ledger' });
  if (!credits.length) return callback(null, { status: 400, message: 'Pick the Credit ledger' });
  if (both.some(function (l) { return !l.ledger_id || !(l.left > 0); })) return callback(null, { status: 400, message: 'Every Debit / Credit row needs a ledger and an amount' });
  if (new Set(both.map(function (l) { return l.ledger_id; })).size !== both.length) return callback(null, { status: 400, message: 'The same ledger is picked twice' });
  if (!moment(date, 'YYYY-MM-DD', true).isValid()) return callback(null, { status: 400, message: 'Pick the payment date' });
  if (date > nowIST().slice(0, 10)) return callback(null, { status: 400, message: 'The payment date cannot be in the future' });
  if (posting) return callback(null, { status: 409, message: 'Salaries are being generated right now. Try again in a moment.' });
  posting = true;
  var number = '', count = 0;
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
        var paid = rows.filter(function (r) { return r.status === 'Paid'; })[0];
        if (paid) return done(refuse(refOf(paid) + ' is already paid', 409));
        var zero = rows.filter(function (r) { return !(money(r.final_amount) > 0); })[0];
        if (zero) return done(refuse(refOf(zero) + ' has nothing to pay. Untick it or change its amounts.'));
        var due = rows.reduce(function (t, r) { return t + paise(r.final_amount); }, 0);
        if (sumPaise(debits) !== due || sumPaise(credits) !== due) return done(refuse('Debit (' + (sumPaise(debits) / 100).toFixed(2) + ') and Credit (' + (sumPaise(credits) / 100).toFixed(2) + ') must both equal the ticked salaries (' + (due / 100).toFixed(2) + ')'));
        var held = rows.map(function (r) { return r.c_number; }).filter(Boolean);
        conn.query("SELECT c_number FROM mainvoucher_t WHERE c_number IN (?) AND d_in = 0 LIMIT 1", [held.length ? held : ['-']], function (vErr, vs) {
          if (vErr) return done(vErr);
          if (vs.length) return done(refuse(vs[0].c_number + ' is already generated', 409));
          // Past the highest number on both tables: a deleted voucher's number is only left on mainvoucher_t.
          refnum.nextRefNumber(conn, 'salary_generated', 'S', date, function (nErr, a) {
           if (nErr) return done(nErr);
           refnum.nextRefNumber(conn, 'mainvoucher_t', 'S', date, function (mErr, b) {
            if (mErr) return done(mErr);
            number = Number(a.slice(1)) > Number(b.slice(1)) ? a : b; count = rows.length;
            var iTs = nowIST();
            var head = { description: voucherText(rows), name: rows.length === 1 ? rows[0].name || '' : '', valueDate: '', vehicleNo: '', creditanddebitamount: String(due / 100),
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
              conn.query(both.map(function () { return 'INSERT INTO mainvoucher_subt SET ?; '; }).join('') + "UPDATE salary_generated SET prev_c_number = COALESCE(NULLIF(c_number, ''), prev_c_number), c_number = ?, status = 'Generated', debit_ledger_id = ?, debit_ledger_name = ?, credit_ledger_id = ?, credit_ledger_name = ?, payment_date = ?, posted_by_name = ?, posted_at = NOW() WHERE id IN (?); INSERT INTO mainvoucher_audit (c_number, action, action_by_id, action_by_name, action_at, changes_note) VALUES (?, 'created', ?, ?, ?, 'Generated from Salary Payments')",
                debits.map(function (x) { return line(x, 'Debit Account'); }).concat(credits.map(function (x) { return line(x, 'Credit Account'); }),
                  [number, debits[0].ledger.id, names(debits), credits[0].ledger.id, names(credits), date, user.name, ids, number, String(user.id), user.name, iTs]), done);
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
    callback(null, { status: 200, message: count + ' salar' + (count === 1 ? 'y' : 'ies') + ' generated in one voucher ' + number, number: number });
  });
};

// Generated Vouchers tab: each voucher with its ledger lines and salaries.
exports.vouchersMdl = function (data, callback) {
  var payType = data.pay_type === 'monthly' ? 'monthly' : 'duty';
  sqldb.query("SELECT id, name, person_type, is_van, period, duty_amount, arrears, advances, final_amount, status, c_number FROM salary_generated WHERE d_in = 0 AND pay_type = ? AND posted_at IS NOT NULL AND c_number <> '' ORDER BY name, id", [payType], function (err, salaries) {
    if (err) return callback(err);
    var nos = Array.from(new Set(salaries.map(function (s) { return s.c_number; })));
    if (!nos.length) return callback(null, []);
    sqldb.query("SELECT id, c_number, voucherdate, status, creditanddebitamount, description, entry_by, i_ts, admin_status_by_name, admin_status_by_date, rejection_reason FROM mainvoucher_t WHERE source_type = 'salary' AND d_in = 0 AND c_number IN (?) ORDER BY id DESC; SELECT c_number, account_type, amount, ledger_id, expensives FROM mainvoucher_subt WHERE d_in = 0 AND c_number IN (?) ORDER BY id", [nos, nos], function (vErr, res) {
      if (vErr) return callback(vErr);
      callback(null, res[0].map(function (v) {
        var mine = function (r) { return r.c_number === v.c_number; };
        return Object.assign({}, v, { lines: res[1].filter(mine), salaries: salaries.filter(mine) });
      }));
    });
  });
};

// Delete a voucher that is not approved: its salaries go back to Salary
// Payments without a number, ready to be generated again.
exports.deleteVoucherMdl = function (auth, data, callback) {
  var no = String(data.c_number || ''), count = 0;
  var refuse = function (message, status) { var e = new Error(message); e.refuse = status; return e; };
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    inTransaction(function (conn, done) {
      conn.query("SELECT id, status FROM mainvoucher_t WHERE c_number = ? AND source_type = 'salary' AND d_in = 0 FOR UPDATE; SELECT id, name, status FROM salary_generated WHERE c_number = ? AND d_in = 0 FOR UPDATE", [no, no], function (err, res) {
        if (err) return done(err);
        var v = res[0][0], paid = res[1].filter(function (r) { return r.status === 'Paid'; })[0];
        if (!v) return done(refuse('Voucher not found', 404));
        if (Number(v.status) === 1) return done(refuse(no + ' is approved. Reopen it before deleting', 409));
        if (paid) return done(refuse(paid.name + "'s salary in " + no + ' is already paid, so the voucher cannot be deleted', 409));
        count = res[1].length;
        conn.query("UPDATE mainvoucher_t SET d_in = 1, deleted_by_id = ?, deleted_by_name = ?, deleted_by_date = ? WHERE id = ?; UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0; " +
          "UPDATE salary_generated SET prev_c_number = c_number, c_number = '', status = 'Pending', debit_ledger_id = NULL, debit_ledger_name = NULL, credit_ledger_id = NULL, credit_ledger_name = NULL, payment_date = NULL, posted_by_name = NULL, posted_at = NULL WHERE c_number = ? AND d_in = 0; " +
          "INSERT INTO mainvoucher_audit (c_number, action, action_by_id, action_by_name, action_at, changes_note) VALUES (?, 'deleted', ?, ?, ?, '')",
          [user.id, user.name, nowIST(), v.id, no, no, no, String(user.id), user.name, nowIST()], done);
      });
    }, function (err) {
      if (err && err.refuse) return callback(null, { status: err.refuse, message: err.message });
      if (err) return callback(err);
      callback(null, { status: 200, message: no + ' deleted. ' + count + ' salar' + (count === 1 ? 'y is' : 'ies are') + ' back in Salary Payments' });
    });
  });
};

var generatingPeriods = new Set();

// Move to Salary Payments (no number yet): rows = [{ person_type, person_id, arrears, advances, remarks }].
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
        return callback(null, { status: 409, message: (d0.name || 'An employee') + ' is already in Salary Payments for this period' + (d0.c_number ? ' (' + d0.c_number + ')' : '') + (dup.length > 1 ? ' and ' + (dup.length - 1) + ' more' : '') + '. Delete it there first to add it again.' });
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
                var values = picked.map(function (r) {
                  var lv = map[r.person_type + '|' + r.person_id];
                  var a = amountsOf(lv, r.arrears, r.advances);
                  return ['', period, dates.fromdate, dates.todate, lv.person_type, Number(lv.person_id), lv.name, lv.dl_name, lv.id_number,
                    lv.person_type === 'driver' && lv.is_van ? 1 : 0, a.trips, a.duties, a.halts, a.rate, a.duty_amount, money(r.arrears), money(r.advances), a.final_amount,
                    String(r.remarks || '').slice(0, 2000), 'Pending', user.id, user.name, a.present_days, a.absent_days, lv.designation || null, payType, a.monthly_salary, a.paid_days, a.target_trips];
                });
                conn.query(`INSERT INTO salary_generated (c_number, period, fromdate, todate, person_type, person_id, name, dl_name, id_number,
                    is_van, trips, duties, halts, rate, duty_amount, arrears, advances, final_amount, remarks, status, generated_by_id, generated_by_name, present_days, absent_days, designation, pay_type, monthly_salary, paid_days, target_trips) VALUES ?`,
                  [values], function (iErr) {
                    if (iErr) return conn.rollback(function () { conn.release(); callback(iErr); });
                    conn.commit(function (cmErr) {
                      conn.release();
                      if (cmErr) return callback(cmErr);
                      callback(null, { status: 200, message: picked.length + ' salar' + (picked.length === 1 ? 'y' : 'ies') + ' moved to Salary Payments' });
                    });
                  });
          });
        });
      });
    });
  });
};

// Edit the typed amounts / remarks, optionally pulling the live counts in
// (refresh), or mark the salary Paid. A Paid row cannot change.
exports.updateMdl = function (auth, data, callback) {
  var id = Number(data.id);
  if (!id) return callback(null, { status: 400, message: 'Salary not found' });
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    sqldb.query('SELECT * FROM salary_generated WHERE id = ? AND d_in = 0', [id], function (err, rows) {
      if (err) return callback(err);
      var row = hideOldNumber(rows && rows[0]);
      if (!row) return callback(null, { status: 404, message: 'Salary not found' });
      if (row.status === 'Paid') return callback(null, { status: 409, message: refOf(row) + ' is already paid and cannot be changed' });
      if (data.action === 'pay') {
        if (!row.c_number) return callback(null, { status: 400, message: 'Generate ' + refOf(row) + ' first: tick it, pick the Debit and Credit ledgers and press Generate' });
        return sqldb.query("UPDATE salary_generated SET status = 'Paid', paid_by_name = ?, paid_at = NOW() WHERE id = ? AND d_in = 0", [user.name, id], function (pErr) {
          if (pErr) return callback(pErr);
          callback(null, { status: 200, message: refOf(row) + ' marked as paid' });
        });
      }
      var arrears = data.arrears === undefined ? row.arrears : money(data.arrears);
      var advances = data.advances === undefined ? row.advances : money(data.advances);
      if (arrears < 0 || advances < 0) return callback(null, { status: 400, message: 'Arrears and advances cannot be negative' });
      var remarks = data.remarks === undefined ? row.remarks : String(data.remarks || '').slice(0, 2000);
      var voucher = null;
      var save = function (counts) {
        var a = counts || { trips: row.trips, duties: row.duties, halts: row.halts, rate: row.rate, duty_amount: money(row.duty_amount), present_days: row.present_days, absent_days: row.absent_days, monthly_salary: row.monthly_salary, paid_days: row.paid_days, target_trips: row.target_trips };
        var finalAmount = money(money(a.duty_amount) + money(arrears) - money(advances));
        var sql = 'UPDATE salary_generated SET trips = ?, duties = ?, halts = ?, present_days = ?, absent_days = ?, monthly_salary = ?, paid_days = ?, target_trips = ?, rate = ?, duty_amount = ?, arrears = ?, advances = ?, final_amount = ?, remarks = ?, updated_by_name = ?, updated_at = NOW(), edit_reason = COALESCE(?, edit_reason)' +
          (counts ? ', refreshed_at = NOW()' : '') + ' WHERE id = ? AND d_in = 0';
        var params = [a.trips, a.duties, a.halts, a.present_days, a.absent_days, a.monthly_salary, a.paid_days, a.target_trips, a.rate, a.duty_amount, arrears, advances, finalAmount, remarks, user.name, data.reason ? String(data.reason).slice(0, 2000) : null, id];
        if (voucher && finalAmount <= 0) return callback(null, { status: 400, message: refOf(row) + ' has a voucher, so its final amount must stay above 0' });
        inTransaction(function (conn, done) {
          conn.query(sql, params, function (qErr) {
            if (qErr || !voucher) return done(qErr);
            syncVoucher(conn, row.c_number, voucher.id, user, done);
          });
        }, function (sErr) {
          if (sErr) return callback(sErr);
          callback(null, { status: 200, message: refOf(row) + (counts ? (row.pay_type === 'monthly' ? ' refreshed with the latest attendance and trips' : ' refreshed with the latest trips') : ' updated') });
        });
      };
      voucherOf(sqldb, row, function (vErr, v) {
      if (vErr) return callback(vErr);
      if (v && Number(v.status) === 1) return callback(null, { status: 409, message: 'The voucher of ' + row.c_number + ' is approved. Reopen it in Generated Vouchers before changing this salary' });
      voucher = v;
      if (!data.refresh) return save(null);
      liveSheet(row.period, row.pay_type, function (lErr, map) {
        if (lErr) return callback(lErr);
        var lv = map[row.person_type + '|' + row.person_id];
        if (row.pay_type === 'monthly' && !(lv && lv.monthly_salary > 0)) return callback(null, { status: 400, message: row.name + ' has no monthly salary now, or is off the register' });
        save(amountsOf(lv, arrears, advances));
      });
      });
    });
  });
};

exports.deleteMdl = function (auth, data, callback) {
  var id = Number(data.id);
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    sqldb.query('SELECT name, c_number, status, posted_at FROM salary_generated WHERE id = ? AND d_in = 0', [id], function (err, rows) {
      if (err) return callback(err);
      var row = hideOldNumber(rows && rows[0]);
      if (!row) return callback(null, { status: 404, message: 'Salary not found' });
      if (row.status === 'Paid') return callback(null, { status: 409, message: refOf(row) + ' is already paid and cannot be deleted' });
      voucherOf(sqldb, row, function (vErr, v) {
        if (vErr) return callback(vErr);
        if (v && Number(v.status) === 1) return callback(null, { status: 409, message: 'The voucher of ' + row.c_number + ' is approved. Reopen it in Generated Vouchers before deleting this salary' });
        var sql = 'UPDATE salary_generated SET d_in = 1, deleted_by_name = ?, deleted_at = NOW() WHERE id = ?', params = [user.name, id];
        inTransaction(function (conn, done) {
          conn.query(sql, params, function (qErr) {
            if (qErr || !v) return done(qErr);
            syncVoucher(conn, row.c_number, v.id, user, done);
          });
        }, function (dErr) {
          if (dErr) return callback(dErr);
          callback(null, { status: 200, message: refOf(row) + ' deleted' + (v ? ' and its voucher updated' : '') });
        });
      });
    });
  });
};
