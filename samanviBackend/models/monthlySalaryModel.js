// Monthly salaries (Pay Roll > Monthly Salaries): staff and van drivers.
//
// They are paid a monthly salary on attendance, not per duty like bus drivers
// and helpers (Salary Generation). Staff are paid by calendar month; van
// drivers by the same pay period as bus drivers, the 21st to the 20th, named
// after the month it ends in ('2026-12' = 21 Nov .. 20 Dec 2026).
//   Staff:       Amount = Monthly Salary / days in the month x Present days.
//   Van drivers: attendance is not used. A day with at least one approved trip
//                is a paid day; every other day of the period (up to today) is
//                a short day. Amount = Monthly Salary / days in the period x
//                paid days. Trips are shown against van_trips_per_day (4 unless
//                changed in Duty Rates, or the driver's own in Masters > Staff).
//   Monthly target: a driver with Monthly Target Trips set (Masters > Staff) is
//                paid Monthly Salary x approved trips in the period / target, at
//                most the full salary.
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

// The pay of one person. days: { date: 'Present' | 'Absent' } (staff); trips:
// { date: { trips, halts, pending, vehicles } } (van drivers only); perDay: the
// trips a day is measured against; dates: the period, for a van driver's day list.
function payFor(person, daysInMonth, days, trips, perDay, dates) {
  var van = person.person_type === 'driver';
  var salary = Number(person.monthly_salary) || 0;
  var out = { present_days: 0, absent_days: 0, not_marked: 0, trips: 0, halts: 0, pending_trips: 0, short_days: 0, short_trips: 0, unmarked_trips: 0, daily: [] };
  if (van) {
    trips = trips || {};
    // Every day of the period, 21st to 20th, with or without a trip. A day
    // still to come is listed as Upcoming and is not a short day.
    var today = moment().utcOffset('+05:30').format('YYYY-MM-DD');
    var list = [];
    if (dates) for (var d = moment(dates.fromdate, 'YYYY-MM-DD'); d.format('YYYY-MM-DD') <= dates.todate; d.add(1, 'day')) list.push(d.format('YYYY-MM-DD'));
    Object.keys(trips).forEach(function (k) { if (list.indexOf(k) < 0) list.push(k); });
    list.sort().forEach(function (day) {
      var t = trips[day] || { trips: 0, halts: 0, pending: 0, vehicles: [] };
      var paid = t.trips > 0 ? 1 : 0;
      out.trips += t.trips; out.halts += t.halts; out.pending_trips += t.pending;
      out.present_days += paid;
      var upcoming = !paid && day > today;
      if (upcoming) { /* not counted */ }
      else if (!paid) out.short_days++;
      else if (t.trips < perDay) out.short_trips += perDay - t.trips;
      out.daily.push({ date: day, status: paid ? 'Paid' : upcoming ? 'Upcoming' : 'Short', trips: t.trips, target: perDay, halts: t.halts, pending: t.pending, vehicles: (t.vehicles || []).join(', '), paid_day: paid });
    });
    out.paid_days = out.present_days;
    out.target_trips = out.paid_days * perDay;
    out.per_day = Math.round(salary / daysInMonth * 100) / 100;
    out.amount = Math.round(salary / daysInMonth * out.paid_days);
    // Paid by the period's trips instead of by the day.
    var monthTarget = Number(person.monthly_target_trips) || 0;
    out.monthly_target_trips = monthTarget || null;
    if (monthTarget > 0) {
      out.target_trips = monthTarget;
      out.short_trips = Math.max(0, monthTarget - out.trips);
      out.amount = Math.round(salary * Math.min(1, out.trips / monthTarget));
    }
    return out;
  }
  var paidDays = 0;
  Object.keys(days).sort().forEach(function (d) {
    if (days[d] === 'Present') { out.present_days++; paidDays++; }
    else if (days[d] === 'Absent') out.absent_days++;
    out.daily.push({ date: d, status: days[d] || 'Not marked', trips: 0, halts: 0, pending: 0, paid_day: days[d] === 'Present' ? 1 : 0 });
  });
  out.not_marked = daysInMonth - out.present_days - out.absent_days;
  out.paid_days = paidDays;
  out.target_trips = null;
  out.monthly_target_trips = null;
  out.per_day = Math.round(salary / daysInMonth * 100) / 100;
  out.amount = Math.round(salary / daysInMonth * paidDays);
  return out;
}
exports.payFor = payFor;

// { driverId: { date: { trips, halts, pending, vehicles } } }: vehicles of the approved trips.
function vanTrips(ids, dates, callback) {
  if (!ids.length) return callback(null, {});
  var list = ids.map(String);
  sqldb.query(`SELECT t.driver1_id, t.driver2_id, LEFT(t.trip_date, 10) AS d, t.admin_status, t.bus_no,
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
        var t = (day[r.d] = day[r.d] || { trips: 0, halts: 0, pending: 0, vehicles: [] });
        var n = Number(r.trip_count) || 1;
        if (Number(r.admin_status) !== 1) { if (!Number(r.halt)) t.pending += n; }
        else if (Number(r.halt)) t.halts++;
        else { t.trips += n; if (r.bus_no && t.vehicles.indexOf(r.bus_no) < 0) t.vehicles.push(r.bus_no); }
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
            var pay = payFor(p, dates.days, p.days, isVan(p) ? trips[String(p.person_id)] : null, need, dates);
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
