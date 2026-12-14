// Generated salaries: list / generate / edit (refresh, mark paid) / delete.
// The acting user is always the verified token's user (req.auth).
var salary = require('../models/salaryModel');

function reply(res, tag) {
  return function (err, out) {
    if (err) {
      console.error('[salary ' + tag + ']', err.message);
      return res.send({ status: 500, message: 'Server Error' });
    }
    res.send(out && out.status ? out : { status: 200, data: out });
  };
}

exports.listCtrl = function (req, res) { salary.listMdl(req.body || {}, reply(res, 'list')); };
// Staff and van drivers for a calendar month (Pay Roll > Monthly Salaries).
exports.monthlySheetCtrl = function (req, res) { require('../models/monthlySalaryModel').sheetMdl(req.body || {}, reply(res, 'monthly sheet')); };
exports.generateCtrl = function (req, res) { salary.generateMdl(req.auth, req.body || {}, reply(res, 'generate')); };
exports.postCtrl = function (req, res) { salary.postMdl(req.auth, req.body || {}, reply(res, 'post')); };
exports.vouchersCtrl = function (req, res) { salary.vouchersMdl(req.body || {}, reply(res, 'vouchers')); };
exports.deleteVoucherCtrl = function (req, res) { salary.deleteVoucherMdl(req.auth, req.body || {}, reply(res, 'delete voucher')); };
exports.updateCtrl = function (req, res) { salary.updateMdl(req.auth, req.body || {}, reply(res, 'update')); };
exports.deleteCtrl = function (req, res) { salary.deleteMdl(req.auth, req.body || {}, reply(res, 'delete')); };
