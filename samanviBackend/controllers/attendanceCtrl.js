// Staff attendance: a day's marks, save a day, the period register, and the
// monthly salary per staff member. The acting user comes from the token.
var att = require('../models/attendanceModel');

function reply(res, tag) {
  return function (err, out) {
    if (err) {
      console.error('[attendance ' + tag + ']', err.message);
      return res.send({ status: 500, message: 'Server Error' });
    }
    res.send(out);
  };
}

exports.dayCtrl = function (req, res) { att.dayMdl(req.body || {}, reply(res, 'day')); };
exports.saveDayCtrl = function (req, res) { att.saveDayMdl(req.auth, req.body || {}, reply(res, 'save')); };
exports.saveBulkCtrl = function (req, res) { att.saveBulkMdl(req.auth, req.body || {}, reply(res, 'bulk')); };
exports.registerCtrl = function (req, res) { att.registerMdl(req.body || {}, reply(res, 'register')); };
exports.setActiveCtrl = function (req, res) { att.setActiveMdl(req.body || {}, reply(res, 'active')); };
exports.setSalaryCtrl = function (req, res) { att.setSalaryMdl(req.body || {}, reply(res, 'salary')); };
exports.setAttendanceCtrl = function (req, res) { att.setAttendanceMdl(req.body || {}, reply(res, 'attendance switch')); };
exports.payInfoCtrl = function (req, res) { att.payInfoMdl(req.body || {}, reply(res, 'pay info')); };
