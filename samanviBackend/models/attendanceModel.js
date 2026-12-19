// Staff attendance (Pay Roll > Staff Attendance).
//
// One row per staff member per day: Present or Absent. Every day is a working
// day (no week-offs or holidays); a day never marked is "Not marked". The
// register is kept by calendar month (1st to last day). Attendance stands on
// its own: it does not feed Salary Generation (driver / helper duties); it feeds
// Monthly Salaries (models/monthlySalaryModel.js).
//
// Van drivers (VD in the name) are marked here as well. They live on the driver
// register, so a row belongs to person_type 'staff' or 'driver' + that
// register's id, and the API hands a driver out as staff_id 'd<id>' to keep the
// two registers' ids apart. Monthly salary: staff_register.monthly_salary, or
// van_driver_salary for a van driver.
var sqldb = require('../config/dbconnect');
var moment = require('moment');

sqldb.query(`CREATE TABLE IF NOT EXISTS staff_attendance (
  id INT AUTO_INCREMENT PRIMARY KEY,
  staff_id INT NOT NULL,
  att_date DATE NOT NULL,
  status VARCHAR(10) NOT NULL,
  remarks VARCHAR(255) DEFAULT NULL,
  marked_by_id INT DEFAULT NULL,
  marked_by_name VARCHAR(150) DEFAULT NULL,
  marked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_staff_day (staff_id, att_date),
  KEY idx_att_date (att_date)
)`, function (err) { if (err) console.log('[DB] staff_attendance migration:', err.message); });

sqldb.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staff_register' AND COLUMN_NAME = 'monthly_salary'", function (err, rows) {
  if (err || (rows && rows.length)) return;
  sqldb.query('ALTER TABLE staff_register ADD COLUMN monthly_salary DECIMAL(12,2) NOT NULL DEFAULT 0', function (aErr) {
    if (aErr) console.log('[DB] staff_register.monthly_salary migration:', aErr.message);
  });
});

// Older tables hold staff only: one ALTER adds the person type and moves the
// one-mark-a-day key onto it.
sqldb.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staff_attendance' AND COLUMN_NAME = 'person_type'", function (err, rows) {
  if (err || (rows && rows.length)) return;
  sqldb.query("ALTER TABLE staff_attendance ADD COLUMN person_type VARCHAR(10) NOT NULL DEFAULT 'staff' AFTER id, DROP INDEX uq_staff_day, ADD UNIQUE KEY uq_person_day (person_type, staff_id, att_date)", function (aErr) {
    if (aErr) console.log('[DB] staff_attendance.person_type migration:', aErr.message);
  });
});
// A helper switched on to attendance keeps their monthly salary here.
sqldb.query(`CREATE TABLE IF NOT EXISTS helper_monthly_salary (
  helper_id INT NOT NULL PRIMARY KEY,
  monthly_salary DECIMAL(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`, function (err) { if (err) console.log('[DB] helper_monthly_salary migration:', err.message); });
sqldb.query(`CREATE TABLE IF NOT EXISTS van_driver_salary (
  driver_id INT NOT NULL PRIMARY KEY,
  monthly_salary DECIMAL(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`, function (err) { if (err) console.log('[DB] van_driver_salary migration:', err.message); });

// Monthly salary by month: a value set for a month holds for that month and
// every later one until it is set again, so nobody re-enters it each month and
// a raise does not rewrite the months before it. A month with no row before it
// falls back to the person's own column (staff_register.monthly_salary /
// van_driver_salary), which always holds the latest value.
sqldb.query(`CREATE TABLE IF NOT EXISTS monthly_salary_rates (
  person_type VARCHAR(10) NOT NULL,
  person_id INT NOT NULL,
  from_month CHAR(7) NOT NULL,
  amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  set_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (person_type, person_id, from_month)
)`, function (err) { if (err) console.log('[DB] monthly_salary_rates migration:', err.message); });
// Months before the first one set carry the value the person had then.
var BASE_MONTH = '2000-01';

// '12' = staff 12, 'd12' = driver 12, 'h12' = helper 12; null when it is none.
function parsePerson(key) {
  var m = /^([dh]?)([1-9]\d*)$/.exec(String(key == null ? '' : key));
  return m ? { type: m[1] === 'd' ? 'driver' : m[1] === 'h' ? 'helper' : 'staff', id: Number(m[2]) } : null;
}

// Whether a person is on Staff Attendance (and so paid a monthly salary on it
// instead of per duty): the Attendance switch in Masters > Staff, or when it
// was never switched, the old rule - every staff member, drivers with "VD" in
// the name (van drivers), no helpers.
function onAttendance(type, row) {
  var own = row.on_attendance == null || row.on_attendance === '' ? null : Number(row.on_attendance);
  if (type === 'staff') return own !== 0;
  if (type === 'driver') return own === 1 || (own == null && require('./salaryModel').isVanName(row.nickname, row.driver_name));
  return own === 1;
}
exports.onAttendance = onAttendance;

// Everyone paid monthly: staff, then van drivers (not terminated). is_active
// says whether they are switched on in Masters > Staff; the attendance screens
// leave the inactive ones out.
function listPeople(callback) {
  sqldb.query(`SELECT s.id, s.idNumber AS id_number, COALESCE(NULLIF(TRIM(s.fullName), ''), s.nickName) AS name,
      s.designation, s.mobile, COALESCE(s.monthly_salary, 0) AS monthly_salary, COALESCE(s.is_active, 1) AS is_active, s.on_attendance
    FROM staff_register s WHERE s.d_in = 0 ORDER BY s.fullName`, function (err, staff) {
    if (err) return callback(err);
    sqldb.query(`SELECT d.*, COALESCE(v.monthly_salary, 0) AS van_monthly_salary
      FROM driver_register d LEFT JOIN van_driver_salary v ON v.driver_id = d.id
      WHERE d.d_in = 0 ORDER BY d.nickname`, function (dErr, drivers) {
      if (dErr) return callback(dErr);
      sqldb.query(`SELECT h.id, h.helper_id_number, h.helper_name, h.nickname, h.mobile_number, h.is_active, h.on_attendance, COALESCE(m.monthly_salary, 0) AS helper_monthly_salary
        FROM helper_register h LEFT JOIN helper_monthly_salary m ON m.helper_id = h.id
        WHERE h.d_in = 0 ORDER BY h.helper_name`, function (hErr, helpers) {
      if (hErr) return callback(hErr);
      require('./mainModel').readDutyRates(function (rErr, rates) {
      if (rErr) return callback(rErr);
      var defaultPerDay = Math.max(1, Number(rates && rates.van_trips_per_day) || 4);
      var out = (staff || []).map(function (s) {
        return { staff_id: s.id, person_type: 'staff', person_id: s.id, id_number: s.id_number, name: s.name, dl_name: '', designation: s.designation, mobile: s.mobile, monthly_salary: s.monthly_salary, is_active: Number(s.is_active) !== 0, on_attendance: onAttendance('staff', s), trips_per_day: null };
      });
      (drivers || []).forEach(function (d) {
        out.push({ staff_id: 'd' + d.id, person_type: 'driver', person_id: d.id, id_number: d.driver_id_number, name: String(d.nickname || d.driver_name || '').trim(), dl_name: d.driver_name || '', designation: require('./salaryModel').isVanName(d.nickname, d.driver_name) ? 'Van Driver' : 'Driver', mobile: d.mobile_number || '', monthly_salary: d.van_monthly_salary, is_active: d.is_active == null || Number(d.is_active) !== 0,
          on_attendance: onAttendance('driver', d),
          // Their own trips a day from Masters > Staff, else the Duty Rates default.
          trips_per_day: Number(d.trips_per_day) > 0 ? Number(d.trips_per_day) : defaultPerDay, trips_per_day_own: Number(d.trips_per_day) > 0,
          // Trips a month for the full salary (pays by the month instead of by the day).
          monthly_target_trips: Number(d.monthly_target_trips) > 0 ? Number(d.monthly_target_trips) : null });
      });
      (helpers || []).forEach(function (h) {
        out.push({ staff_id: 'h' + h.id, person_type: 'helper', person_id: h.id, id_number: h.helper_id_number, name: String(h.nickname || h.helper_name || '').trim(), dl_name: h.helper_name || '', designation: 'Helper', mobile: h.mobile_number || '', monthly_salary: h.helper_monthly_salary, is_active: h.is_active == null || Number(h.is_active) !== 0,
          on_attendance: onAttendance('helper', h), trips_per_day: null });
      });
      callback(null, out);
      });
      });
    });
  });
}
exports.listPeople = listPeople;

var STATUSES = ['Present', 'Absent'];
var isDate = function (v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && moment(v, 'YYYY-MM-DD', true).isValid(); };
var todayIST = function () { return moment().utcOffset('+05:30').format('YYYY-MM-DD'); };

function userName(auth, cb) {
  var id = Number(auth && auth.usid);
  if (!Number.isSafeInteger(id) || id <= 0) return cb(new Error('Invalid user'));
  sqldb.query('SELECT id, name FROM users WHERE id = ? AND d_in = 0', [id], function (err, rows) {
    if (err) return cb(err);
    if (!rows || !rows.length) return cb(new Error('Active user not found'));
    cb(null, { id: rows[0].id, name: rows[0].name });
  });
}

// Active staff and van drivers with their mark for one day. An inactive person
// is listed only when they already have a mark that day.
exports.dayMdl = function (data, callback) {
  var date = String(data.date || '');
  if (!isDate(date)) return callback(null, { status: 400, message: 'Pick a date' });
  listPeople(function (err, people) {
    if (err) return callback(err);
    sqldb.query('SELECT person_type, staff_id, status, remarks, marked_by_name, marked_at FROM staff_attendance WHERE att_date = ?', [date], function (aErr, marks) {
      if (aErr) return callback(aErr);
      var by = {};
      (marks || []).forEach(function (m) { by[m.person_type + '|' + m.staff_id] = m; });
      callback(null, { status: 200, data: people.filter(function (p) { return (p.is_active && p.on_attendance) || by[p.person_type + '|' + p.person_id]; }).map(function (p) {
        var m = by[p.person_type + '|' + p.person_id] || {};
        return Object.assign({}, p, { status: m.status || null, remarks: m.remarks || null, marked_by_name: m.marked_by_name || null, marked_at: m.marked_at || null });
      }) });
    });
  });
};

// Save a day's marks: rows = [{ staff_id, status, remarks }], status '' taking
// the saved mark off. A future date is refused. All of it is saved or none.
exports.saveDayMdl = function (auth, data, callback) {
  var date = String(data.date || '');
  if (!isDate(date)) return callback(null, { status: 400, message: 'Pick a date' });
  if (date > todayIST()) return callback(null, { status: 400, message: 'Attendance cannot be marked for a future date' });
  var rows = (Array.isArray(data.rows) ? data.rows : []).filter(function (r) { return r && parsePerson(r.staff_id) && (r.status === '' || STATUSES.indexOf(r.status) >= 0); });
  if (!rows.length) return callback(null, { status: 400, message: 'Mark at least one staff member Present or Absent' });
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    var marks = rows.filter(function (r) { return r.status; }), clears = rows.filter(function (r) { return !r.status; });
    var values = marks.map(function (r) { var p = parsePerson(r.staff_id); return [p.type, p.id, date, r.status, String(r.remarks || '').slice(0, 255) || null, user.id, user.name]; });
    sqldb.getConnection(function (cErr, conn) {
      if (cErr) return callback(cErr);
      var fail = function (err) { conn.rollback(function () { conn.release(); callback(err); }); };
      conn.beginTransaction(function (tErr) {
        if (tErr) { conn.release(); return callback(tErr); }
        var clearMarks = function () {
          if (!clears.length) return finish();
          var params = [date];
          var where = clears.map(function (r) { var p = parsePerson(r.staff_id); params.push(p.type, p.id); return '(person_type = ? AND staff_id = ?)'; }).join(' OR ');
          conn.query('DELETE FROM staff_attendance WHERE att_date = ? AND (' + where + ')', params, function (e) { if (e) return fail(e); finish(); });
        };
        var finish = function () {
          conn.commit(function (cmErr) {
            if (cmErr) return fail(cmErr);
            conn.release();
            callback(null, { status: 200, message: [marks.length ? 'Attendance saved for ' + marks.length + ' staff' : '', clears.length ? (marks.length ? 'removed for ' : 'Attendance removed for ') + clears.length : ''].filter(Boolean).join(', ') });
          });
        };
        if (!marks.length) return clearMarks();
        conn.query(`INSERT INTO staff_attendance (person_type, staff_id, att_date, status, remarks, marked_by_id, marked_by_name) VALUES ?
          ON DUPLICATE KEY UPDATE status = VALUES(status), remarks = VALUES(remarks), marked_by_id = VALUES(marked_by_id), marked_by_name = VALUES(marked_by_name)`,
          [values], function (e) { if (e) return fail(e); clearMarks(); });
      });
    });
  });
};

// Save many days at once from the register grid: rows = [{ staff_id, date,
// status }] where status is Present, Absent or '' (clear the mark). Future
// dates are refused. Runs in one transaction: all of it is saved or none.
exports.saveBulkMdl = function (auth, data, callback) {
  var rows = Array.isArray(data.rows) ? data.rows : [];
  var today = todayIST();
  var clean = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var person = parsePerson(r.staff_id), date = String(r.date || ''), status = String(r.status || '');
    if (!person || !isDate(date)) return callback(null, { status: 400, message: 'A row has no staff or date' });
    if (date > today) return callback(null, { status: 400, message: 'Attendance cannot be marked for a future date (' + date + ')' });
    if (status && STATUSES.indexOf(status) < 0) return callback(null, { status: 400, message: 'Status must be Present or Absent' });
    clean.push({ type: person.type, id: person.id, date: date, status: status });
  }
  if (!clean.length) return callback(null, { status: 400, message: 'Nothing to save' });
  if (clean.length > 5000) return callback(null, { status: 400, message: 'Too many changes at once - save a smaller range' });
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    var marks = clean.filter(function (c) { return c.status; });
    var clears = clean.filter(function (c) { return !c.status; });
    sqldb.getConnection(function (cErr, conn) {
      if (cErr) return callback(cErr);
      var fail = function (err) { conn.rollback(function () { conn.release(); callback(err); }); };
      conn.beginTransaction(function (tErr) {
        if (tErr) { conn.release(); return callback(tErr); }
        var doMarks = function (next) {
          if (!marks.length) return next();
          conn.query(`INSERT INTO staff_attendance (person_type, staff_id, att_date, status, marked_by_id, marked_by_name) VALUES ?
            ON DUPLICATE KEY UPDATE status = VALUES(status), marked_by_id = VALUES(marked_by_id), marked_by_name = VALUES(marked_by_name)`,
            [marks.map(function (m) { return [m.type, m.id, m.date, m.status, user.id, user.name]; })], function (e) { if (e) return fail(e); next(); });
        };
        var doClears = function (next) {
          if (!clears.length) return next();
          var where = clears.map(function () { return '(person_type = ? AND staff_id = ? AND att_date = ?)'; }).join(' OR ');
          var params = [];
          clears.forEach(function (c) { params.push(c.type, c.id, c.date); });
          conn.query('DELETE FROM staff_attendance WHERE ' + where, params, function (e) { if (e) return fail(e); next(); });
        };
        doMarks(function () {
          doClears(function () {
            conn.commit(function (cmErr) {
              if (cmErr) return fail(cmErr);
              conn.release();
              callback(null, { status: 200, message: clean.length + ' attendance change' + (clean.length === 1 ? '' : 's') + ' saved' });
            });
          });
        });
      });
    });
  });
};

// People with days = { 'YYYY-MM-DD': 'Present' | 'Absent' }.
// rateMonth: the month whose salary applies, when it is not the one the range starts in
// (a 21st-to-20th pay period is named after the month it ends in).
function registerRows(from, to, callback, rateMonth) {
  listPeople(function (err, people) {
    if (err) return callback(err);
    sqldb.query("SELECT person_type, staff_id, DATE_FORMAT(att_date, '%Y-%m-%d') AS d, status FROM staff_attendance WHERE att_date BETWEEN ? AND ?", [from, to], function (aErr, marks) {
      if (aErr) return callback(aErr);
      var by = {};
      (marks || []).forEach(function (m) { var k = m.person_type + '|' + m.staff_id; (by[k] = by[k] || {})[m.d] = m.status; });
      // The salary for the month the range starts in.
      var month = rateMonth || String(from).slice(0, 7);
      sqldb.query(`SELECT r.person_type, r.person_id, r.amount, r.from_month FROM monthly_salary_rates r
        WHERE r.from_month = (SELECT MAX(r2.from_month) FROM monthly_salary_rates r2
          WHERE r2.person_type = r.person_type AND r2.person_id = r.person_id AND r2.from_month <= ?)`, [month], function (sErr, rates) {
        if (sErr) return callback(sErr);
        var rate = {};
        (rates || []).forEach(function (x) { rate[x.person_type + '|' + x.person_id] = x; });
        // An inactive person stays in only for a range where they have marks, so
        // the days already marked are still seen and paid.
        callback(null, people.filter(function (p) { return (p.is_active && p.on_attendance) || by[p.person_type + '|' + p.person_id]; })
          .map(function (p) {
            var k = p.person_type + '|' + p.person_id, r = rate[k];
            return Object.assign({}, p, {
              days: by[k] || {},
              monthly_salary: r ? Number(r.amount) : p.monthly_salary,
              // The month this salary was set from ('' = before any month was set).
              salary_from: r && r.from_month !== BASE_MONTH ? r.from_month : '',
            });
          }));
      });
    });
  });
}
exports.registerRows = registerRows;

// Register for a date range: everyone paid monthly with each day's mark.
exports.registerMdl = function (data, callback) {
  var from = String(data.fromdate || ''), to = String(data.todate || '');
  if (!isDate(from) || !isDate(to) || from > to) return callback(null, { status: 400, message: 'Pick a valid period' });
  registerRows(from, to, function (err, rows) {
    if (err) return callback(err);
    callback(null, { status: 200, data: rows });
  });
};

// Masters > Staff: switch a staff member, driver or helper Active / Inactive.
exports.setActiveMdl = function (data, callback) {
  var table = { staff: 'staff_register', driver: 'driver_register', helper: 'helper_register' }[String(data.staff_type || '')];
  var id = Number(data.id);
  if (!table || !Number.isSafeInteger(id) || id <= 0) return callback(null, { status: 400, message: 'Person not found' });
  var on = data.is_active === true || data.is_active === 1 || data.is_active === '1' ? 1 : 0;
  sqldb.query('UPDATE ' + table + ' SET is_active = ? WHERE id = ? AND d_in = 0', [on, id], function (err, res) {
    if (err) return callback(err);
    if (!res || !res.affectedRows) return callback(null, { status: 404, message: 'Person not found' });
    callback(null, { status: 200, message: on ? 'Marked Active' : 'Marked Inactive' });
  });
};

// Masters > Staff: put a staff member, driver or helper on Staff Attendance
// (monthly salary on attendance) or take them off it (per-duty pay).
exports.setAttendanceMdl = function (data, callback) {
  var table = { staff: 'staff_register', driver: 'driver_register', helper: 'helper_register' }[String(data.staff_type || '')];
  var id = Number(data.id);
  if (!table || !Number.isSafeInteger(id) || id <= 0) return callback(null, { status: 400, message: 'Person not found' });
  var on = data.on_attendance === true || data.on_attendance === 1 || data.on_attendance === '1' ? 1 : 0;
  sqldb.query('UPDATE ' + table + ' SET on_attendance = ? WHERE id = ? AND d_in = 0', [on, id], function (err, res) {
    if (err) return callback(err);
    if (!res || !res.affectedRows) return callback(null, { status: 404, message: 'Person not found' });
    callback(null, { status: 200, message: on ? 'On Staff Attendance: paid a monthly salary on attendance' : 'Off Staff Attendance: paid per duty' });
  });
};

// Masters > Staff: each person's attendance switch, monthly salary (this
// month's), trips a day and monthly target trips, keyed by staff_id.
exports.payInfoMdl = function (data, callback) {
  listPeople(function (err, people) {
    if (err) return callback(err);
    var month = todayIST().slice(0, 7);
    sqldb.query(`SELECT r.person_type, r.person_id, r.amount FROM monthly_salary_rates r
      WHERE r.from_month = (SELECT MAX(r2.from_month) FROM monthly_salary_rates r2
        WHERE r2.person_type = r.person_type AND r2.person_id = r.person_id AND r2.from_month <= ?)`, [month], function (sErr, rates) {
      if (sErr) return callback(sErr);
      var rate = {};
      (rates || []).forEach(function (x) { rate[x.person_type + '|' + x.person_id] = Number(x.amount); });
      var out = {};
      people.forEach(function (p) {
        var k = p.person_type + '|' + p.person_id;
        out[p.staff_id] = { on_attendance: !!p.on_attendance, monthly_salary: rate[k] != null ? rate[k] : Number(p.monthly_salary) || 0,
          trips_per_day: p.trips_per_day, monthly_target_trips: p.monthly_target_trips || null };
      });
      callback(null, { status: 200, data: out, month: month });
    });
  });
};

// Set a monthly salary from a month on (data.month 'YYYY-MM', this month when
// not given). Later months that have their own value keep it.
exports.setSalaryMdl = function (data, callback) {
  var person = parsePerson(data.staff_id), amount = Number(data.monthly_salary);
  if (!person) return callback(null, { status: 400, message: 'Staff not found' });
  if (!isFinite(amount) || amount < 0) return callback(null, { status: 400, message: 'Monthly salary must be 0 or more' });
  amount = Math.round(amount * 100) / 100;
  var month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(data.month || '')) ? String(data.month) : todayIST().slice(0, 7);
  var current = person.type === 'driver'
    ? 'SELECT d.id, COALESCE(v.monthly_salary, 0) AS amt FROM driver_register d LEFT JOIN van_driver_salary v ON v.driver_id = d.id WHERE d.id = ? AND d.d_in = 0'
    : person.type === 'helper'
    ? 'SELECT h.id, COALESCE(m.monthly_salary, 0) AS amt FROM helper_register h LEFT JOIN helper_monthly_salary m ON m.helper_id = h.id WHERE h.id = ? AND h.d_in = 0'
    : 'SELECT id, COALESCE(monthly_salary, 0) AS amt FROM staff_register WHERE id = ? AND d_in = 0';
  sqldb.query(current + '; SELECT COUNT(*) AS n FROM monthly_salary_rates WHERE person_type = ? AND person_id = ?', [person.id, person.type, person.id], function (err, res) {
    if (err) return callback(err);
    var who = res[0] && res[0][0];
    if (!who) return callback(null, { status: 404, message: person.type === 'driver' ? 'Driver not found' : person.type === 'helper' ? 'Helper not found' : 'Staff not found' });
    // The first month ever set: the months before it keep the value they had.
    var base = !Number(res[1][0].n) && Number(who.amt) > 0 && month > BASE_MONTH ? [[person.type, person.id, BASE_MONTH, Number(who.amt)]] : [];
    sqldb.query('INSERT INTO monthly_salary_rates (person_type, person_id, from_month, amount) VALUES ? ON DUPLICATE KEY UPDATE amount = VALUES(amount)',
      [base.concat([[person.type, person.id, month, amount]])], function (iErr) {
        if (iErr) return callback(iErr);
        // The person's own column follows the latest month set.
        sqldb.query('SELECT amount FROM monthly_salary_rates WHERE person_type = ? AND person_id = ? ORDER BY from_month DESC LIMIT 1', [person.type, person.id], function (lErr, latest) {
          if (lErr) return callback(lErr);
          writeSalaryColumn(person, Number(latest[0].amount), function (wErr, out) {
            if (wErr || out.status !== 200) return callback(wErr, out);
            callback(null, { status: 200, message: 'Monthly salary saved from ' + moment(month + '-01').format('MMM YYYY') + ' onward' });
          });
        });
      });
  });
};

function writeSalaryColumn(person, amount, callback) {
  if (person.type === 'helper') {
    return sqldb.query('INSERT INTO helper_monthly_salary (helper_id, monthly_salary) SELECT id, ? FROM helper_register WHERE id = ? AND d_in = 0 ON DUPLICATE KEY UPDATE monthly_salary = VALUES(monthly_salary)', [amount, person.id], function (err, res) {
      if (err) return callback(err);
      if (!res || !res.affectedRows) return callback(null, { status: 404, message: 'Helper not found' });
      callback(null, { status: 200, message: 'Monthly salary saved' });
    });
  }
  if (person.type === 'driver') {
    return sqldb.query('INSERT INTO van_driver_salary (driver_id, monthly_salary) SELECT id, ? FROM driver_register WHERE id = ? AND d_in = 0 ON DUPLICATE KEY UPDATE monthly_salary = VALUES(monthly_salary)', [amount, person.id], function (err, res) {
      if (err) return callback(err);
      if (!res || !res.affectedRows) return callback(null, { status: 404, message: 'Van driver not found' });
      callback(null, { status: 200, message: 'Monthly salary saved' });
    });
  }
  sqldb.query('UPDATE staff_register SET monthly_salary = ? WHERE id = ? AND d_in = 0', [amount, person.id], function (err, res) {
    if (err) return callback(err);
    if (!res || !res.affectedRows) return callback(null, { status: 404, message: 'Staff not found' });
    callback(null, { status: 200, message: 'Monthly salary saved' });
  });
};
