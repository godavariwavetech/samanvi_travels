// Monthly salaries (Pay Roll > Monthly Salaries): staff and van drivers.
//
// They are paid a monthly salary on attendance, not per duty like bus drivers
// and helpers (Salary Generation). Staff are paid by calendar month; van
// drivers by the same pay period as bus drivers, the 21st to the 20th, named
// after the month it ends in ('2026-12' = 21 Nov .. 20 Dec 2026).
//   Staff:       Amount = Monthly Salary / days in the month x Present days.
//   Van drivers: the same, but a Present day is a full day only when the driver
//                did the trips a day asks for (van_trips_per_day, 4 unless
//                changed in Duty Rates). Fewer trips pay that share of the day:
//                2 of 4 trips = half a day. More trips than that pay no extra.
//   Monthly target: a driver with Monthly Target Trips set (Masters > Staff) is
//                paid Monthly Salary x approved trips in the month / target, at
//                most the full salary; the day rule above is not used for them.
//   Helpers on attendance are paid like staff.
// A trip here is one service run: a van trip that merged 4 services is 4 trips.
// Only approved trips count; trips awaiting approval are reported so a short day
// can be told from one that is merely not approved yet. Halts are shown, not paid.
var sqldb = require('../config/dbconnect');
var moment = require('moment');
var attendance = require('./attendanceModel');

// '2026-12' = 1 Dec 2026 .. 31 Dec 2026.
function monthDates(month) {
  var m = moment(String(month || '') + '-01', 'YYYY-MM-DD', true);
  if (!/^\d{4}-\d{2}$/.test(String(month || '')) || !m.isValid()) return null;
  return { fromdate: m.format('YYYY-MM-DD'), todate: m.clone().endOf('month').format('YYYY-MM-DD'), days: m.daysInMonth() };
}
exports.monthDates = monthDates;
// Van drivers: '2026-12' = 21 Nov 2026 .. 20 Dec 2026.
function periodDates(month) {
  if (!monthDates(month)) return null;
  var end = moment(month + '-20', 'YYYY-MM-DD', true), start = end.clone().subtract(1, 'month').date(21);
  return { fromdate: start.format('YYYY-MM-DD'), todate: end.format('YYYY-MM-DD'), days: end.diff(start, 'days') + 1 };
}
exports.periodDates = periodDates;

// The pay of one person. days: { date: 'Present' | 'Absent' }; trips:
// { date: { trips, halts, pending } } (van drivers only); perDay: trips a full day needs.
function payFor(person, daysInMonth, days, trips, perDay) {
  var van = person.person_type === 'driver';
  trips = trips || {};
  var out = { present_days: 0, absent_days: 0, not_marked: 0, trips: 0, halts: 0, pending_trips: 0, short_days: 0, short_trips: 0, unmarked_trips: 0, daily: [] };
  var paid = 0;
  Object.keys(days).forEach(function (d) {
    if (days[d] === 'Present') out.present_days++;
    else if (days[d] === 'Absent') out.absent_days++;
  });
  out.not_marked = daysInMonth - out.present_days - out.absent_days;
  Array.from(new Set(Object.keys(days).concat(Object.keys(trips)))).sort().forEach(function (d) {
    var t = trips[d] || { trips: 0, halts: 0, pending: 0 };
    var share = days[d] !== 'Present' ? 0 : van ? Math.min(1, t.trips / perDay) : 1;
    paid += share;
    out.trips += t.trips; out.halts += t.halts; out.pending_trips += t.pending;
    if (van && days[d] === 'Present' && t.trips < perDay) { out.short_days++; out.short_trips += perDay - t.trips; }
    if (van && days[d] !== 'Present') out.unmarked_trips += t.trips;
    out.daily.push({ date: d, status: days[d] || 'Not marked', trips: t.trips, halts: t.halts, pending: t.pending, paid_day: Math.round(share * 100) / 100 });
  });
  var salary = Number(person.monthly_salary) || 0;
  out.paid_days = Math.round(paid * 100) / 100;
  out.target_trips = van ? out.present_days * perDay : null;
  out.per_day = Math.round(salary / daysInMonth * 100) / 100;
  out.amount = Math.round(salary / daysInMonth * paid);
  // Paid by the month's trips instead of by the day.
  var monthTarget = van ? Number(person.monthly_target_trips) || 0 : 0;
  out.monthly_target_trips = monthTarget || null;
  if (monthTarget > 0) {
    var share = Math.min(1, out.trips / monthTarget);
    out.target_trips = monthTarget;
    out.short_days = 0;
    out.short_trips = Math.max(0, monthTarget - out.trips);
    out.paid_days = Math.round(share * daysInMonth * 100) / 100;
    out.amount = Math.round(salary * share);
  }
  return out;
}
exports.payFor = payFor;

// { driverId: { date: { trips, halts, pending } } }
function vanTrips(ids, dates, callback) {
  if (!ids.length) return callback(null, {});
  var list = ids.map(String);
  sqldb.query(`SELECT t.driver1_id, t.driver2_id, LEFT(t.trip_date, 10) AS d, t.admin_status,
      (COALESCE(t.trip_run_status, '') = 'Halt') AS halt,
      1 + (SELECT COUNT(*) FROM trip_merged_services ms WHERE ms.trip_id = t.id) AS trip_count
    FROM trip_created t
    WHERE t.d_in = 0 AND COALESCE(t.admin_status, 0) <> 2 AND LEFT(t.trip_date, 10) BETWEEN ? AND ?
      AND (t.driver1_id IN (?) OR t.driver2_id IN (?))`, [dates.fromdate, dates.todate, list, list], function (err, rows) {
    if (err) return callback(err);
    var out = {};
    (rows || []).forEach(function (r) {
      // Once per person, even when they hold both driver slots.
      Array.from(new Set([String(r.driver1_id), String(r.driver2_id)])).forEach(function (id) {
        if (list.indexOf(id) < 0) return;
        var day = (out[id] = out[id] || {});
        var t = (day[r.d] = day[r.d] || { trips: 0, halts: 0, pending: 0 });
        var n = Number(r.trip_count) || 1;
        if (Number(r.admin_status) !== 1) { if (!Number(r.halt)) t.pending += n; }
        else if (Number(r.halt)) t.halts++;
        else t.trips += n;
      });
    });
    callback(null, out);
  });
}

// One row per active staff member / van driver: staff for the calendar month,
// van drivers for the pay period (21st to 20th) that ends in it.
exports.sheetRows = function (month, callback) {
  var cal = monthDates(month), per = periodDates(month);
  if (!cal) return callback(new Error('Pick a month'));
  var isVan = function (p) { return p.person_type === 'driver'; };
  attendance.registerRows(cal.fromdate, cal.todate, function (err, monthPeople) {
    if (err) return callback(err);
    attendance.registerRows(per.fromdate, per.todate, function (pErr, periodPeople) {
      if (pErr) return callback(pErr);
      var people = monthPeople.filter(function (p) { return !isVan(p); }).concat(periodPeople.filter(isVan));
      require('./mainModel').readDutyRates(function (rErr, rates) {
        if (rErr) return callback(rErr);
        var perDay = Math.max(1, Number(rates.van_trips_per_day) || 4);
        var ids = people.filter(isVan).map(function (p) { return p.person_id; });
        vanTrips(ids, per, function (tErr, trips) {
          if (tErr) return callback(tErr);
          callback(null, people.map(function (p) {
            var dates = isVan(p) ? per : cal;
            // A van driver's own trips a day (Masters > Staff) before the Duty Rates default.
            var need = isVan(p) && Number(p.trips_per_day) > 0 ? Number(p.trips_per_day) : perDay;
            var pay = payFor(p, dates.days, p.days, isVan(p) ? trips[String(p.person_id)] : null, need);
            return Object.assign({
              person_type: p.person_type, person_id: p.person_id, id_number: p.id_number || '', name: p.name || '', dl_name: p.dl_name || '',
              designation: p.designation || '', is_van: isVan(p), monthly_salary: Number(p.monthly_salary) || 0, salary_from: p.salary_from || '',
              days_in_month: dates.days, trips_per_day: need, fromdate: dates.fromdate, todate: dates.todate,
            }, pay, { rate: pay.per_day, totalduties: pay.present_days });
          }));
        });
      });
    }, month);
  });
};

exports.sheetMdl = function (data, callback) {
  if (!monthDates(data.month)) return callback(null, { status: 400, message: 'Pick a month' });
  exports.sheetRows(String(data.month), function (err, rows) {
    if (err) return callback(err);
    callback(null, { status: 200, data: rows });
  });
};
