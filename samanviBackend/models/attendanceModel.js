// Staff attendance (Pay Roll > Staff Attendance).
//
// One row per staff member per day: Present or Absent. Every day is a working
// day (no week-offs or holidays). A day that was never marked is "Not marked"
// and is not paid. The salary sheet takes each staff member's present days in
// the pay period (21st..20th): Amount = monthly salary / days in the period x
// present days. The monthly salary is kept on staff_register.monthly_salary
// and set from the attendance register.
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

// Active staff with their mark for one day.
exports.dayMdl = function (data, callback) {
  var date = String(data.date || '');
  if (!isDate(date)) return callback(null, { status: 400, message: 'Pick a date' });
  sqldb.query(`SELECT s.id AS staff_id, s.idNumber AS id_number, COALESCE(NULLIF(TRIM(s.fullName), ''), s.nickName) AS name,
      s.designation, s.mobile, COALESCE(s.monthly_salary, 0) AS monthly_salary,
      a.status, a.remarks, a.marked_by_name, a.marked_at
    FROM staff_register s
    LEFT JOIN staff_attendance a ON a.staff_id = s.id AND a.att_date = ?
    WHERE s.d_in = 0
    ORDER BY s.fullName`, [date], function (err, rows) {
    if (err) return callback(err);
    callback(null, { status: 200, data: rows || [] });
  });
};

// Save a day's marks: rows = [{ staff_id, status, remarks }]. A future date is refused.
exports.saveDayMdl = function (auth, data, callback) {
  var date = String(data.date || '');
  if (!isDate(date)) return callback(null, { status: 400, message: 'Pick a date' });
  if (date > todayIST()) return callback(null, { status: 400, message: 'Attendance cannot be marked for a future date' });
  var rows = (Array.isArray(data.rows) ? data.rows : []).filter(function (r) { return r && Number(r.staff_id) > 0 && STATUSES.indexOf(r.status) >= 0; });
  if (!rows.length) return callback(null, { status: 400, message: 'Mark at least one staff member Present or Absent' });
  userName(auth, function (uErr, user) {
    if (uErr) return callback(uErr);
    var values = rows.map(function (r) { return [Number(r.staff_id), date, r.status, String(r.remarks || '').slice(0, 255) || null, user.id, user.name]; });
    sqldb.query(`INSERT INTO staff_attendance (staff_id, att_date, status, remarks, marked_by_id, marked_by_name) VALUES ?
      ON DUPLICATE KEY UPDATE status = VALUES(status), remarks = VALUES(remarks), marked_by_id = VALUES(marked_by_id), marked_by_name = VALUES(marked_by_name)`,
      [values], function (err) {
        if (err) return callback(err);
        callback(null, { status: 200, message: 'Attendance saved for ' + rows.length + ' staff' });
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
    var id = Number(r.staff_id), date = String(r.date || ''), status = String(r.status || '');
    if (!id || !isDate(date)) return callback(null, { status: 400, message: 'A row has no staff or date' });
    if (date > today) return callback(null, { status: 400, message: 'Attendance cannot be marked for a future date (' + date + ')' });
    if (status && STATUSES.indexOf(status) < 0) return callback(null, { status: 400, message: 'Status must be Present or Absent' });
    clean.push({ id: id, date: date, status: status });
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
          conn.query(`INSERT INTO staff_attendance (staff_id, att_date, status, marked_by_id, marked_by_name) VALUES ?
            ON DUPLICATE KEY UPDATE status = VALUES(status), marked_by_id = VALUES(marked_by_id), marked_by_name = VALUES(marked_by_name)`,
            [marks.map(function (m) { return [m.id, m.date, m.status, user.id, user.name]; })], function (e) { if (e) return fail(e); next(); });
        };
        var doClears = function (next) {
          if (!clears.length) return next();
          var where = clears.map(function () { return '(staff_id = ? AND att_date = ?)'; }).join(' OR ');
          var params = [];
          clears.forEach(function (c) { params.push(c.id, c.date); });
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

// Register for a date range: every active staff member with each day's mark.
exports.registerMdl = function (data, callback) {
  var from = String(data.fromdate || ''), to = String(data.todate || '');
  if (!isDate(from) || !isDate(to) || from > to) return callback(null, { status: 400, message: 'Pick a valid period' });
  sqldb.query(`SELECT s.id AS staff_id, s.idNumber AS id_number, COALESCE(NULLIF(TRIM(s.fullName), ''), s.nickName) AS name,
      s.designation, COALESCE(s.monthly_salary, 0) AS monthly_salary
    FROM staff_register s WHERE s.d_in = 0 ORDER BY s.fullName`, function (err, staff) {
    if (err) return callback(err);
    sqldb.query("SELECT staff_id, DATE_FORMAT(att_date, '%Y-%m-%d') AS d, status FROM staff_attendance WHERE att_date BETWEEN ? AND ?", [from, to], function (aErr, marks) {
      if (aErr) return callback(aErr);
      var byStaff = {};
      (marks || []).forEach(function (m) { (byStaff[m.staff_id] = byStaff[m.staff_id] || {})[m.d] = m.status; });
      callback(null, { status: 200, data: (staff || []).map(function (s) { return Object.assign({}, s, { days: byStaff[s.staff_id] || {} }); }) });
    });
  });
};

exports.setSalaryMdl = function (data, callback) {
  var id = Number(data.staff_id), amount = Number(data.monthly_salary);
  if (!id) return callback(null, { status: 400, message: 'Staff not found' });
  if (!isFinite(amount) || amount < 0) return callback(null, { status: 400, message: 'Monthly salary must be 0 or more' });
  sqldb.query('UPDATE staff_register SET monthly_salary = ? WHERE id = ? AND d_in = 0', [Math.round(amount * 100) / 100, id], function (err, res) {
    if (err) return callback(err);
    if (!res || !res.affectedRows) return callback(null, { status: 404, message: 'Staff not found' });
    callback(null, { status: 200, message: 'Monthly salary saved' });
  });
};

// Salary sheet rows for staff over a pay period: every active staff member
// with a mark in the period or a monthly salary set.
exports.staffSalaryRows = function (from, to, callback) {
  var periodDays = moment(to, 'YYYY-MM-DD').diff(moment(from, 'YYYY-MM-DD'), 'days') + 1;
  sqldb.query(`SELECT s.id, s.idNumber, COALESCE(NULLIF(TRIM(s.fullName), ''), s.nickName) AS name, s.designation,
      COALESCE(s.monthly_salary, 0) AS monthly_salary,
      SUM(a.status = 'Present') AS present, SUM(a.status = 'Absent') AS absent
    FROM staff_register s
    LEFT JOIN staff_attendance a ON a.staff_id = s.id AND a.att_date BETWEEN ? AND ?
    WHERE s.d_in = 0
    GROUP BY s.id
    HAVING COUNT(a.id) > 0 OR monthly_salary > 0
    ORDER BY name`, [from, to], function (err, rows) {
    if (err) return callback(err);
    callback(null, (rows || []).map(function (r) {
      var present = Number(r.present) || 0, absent = Number(r.absent) || 0;
      var monthly = Number(r.monthly_salary) || 0;
      var perDay = periodDays > 0 ? monthly / periodDays : 0;
      return {
        person_type: 'staff',
        person_id: r.id,
        id_number: r.idNumber || '',
        name: r.name || ('#' + r.id),
        dl_name: '',
        designation: r.designation || '',
        is_van: false,
        driver1_count: 0, driver2_count: 0,
        // For staff a "duty" is a present day; nothing halts.
        totalduties: present,
        halts: 0,
        present_days: present,
        absent_days: absent,
        not_marked: Math.max(0, periodDays - present - absent),
        period_days: periodDays,
        monthly_salary: monthly,
        rate: Math.round(perDay * 100) / 100,
        amount: Math.round(perDay * present),
      };
    }));
  });
};
