// One click, one record. The same save arriving twice from the same login
// (a double click, a second press while the first is still being answered)
// is refused the second time, so no duplicate entry is made. "The same" means
// same login, same address and the same content; it is held while the first
// is being answered and for a short moment after.
var crypto = require('crypto');

// Saves, by their address. Reads (get..., search..., history) pass straight through.
var WRITE = /(^|\/)(add|aditional|delete|dlt|edit|update|submit|save|mark|undo|set|create|bulk|generate|authorize|assign|terminate|rejoin|reactivate|move|upload|rundbbackup|tripcreated|changeJobSatus|problemdone|workflow-action|complete|sell|remove|link-job-card|postsalaries|postdistrictsdata|postusermenulist|postrepairentry|expensessubmit|cashreceiptsubmit|driverone$|sud$|equilitiessingle|incomesingle)/i;
// Quick repeated clicks that are meant (attendance cells, inline salary) and background notes.
var SKIP = /(^|\/)(logdeletedrecord|loginuser|setpersonattendance|savestaffattendance$|setstaffmonthlysalary|check-permission|price-history|job-approval-history|job-full-history|job-categories|battery\/history|battery\/ledgers|alldistrictsget)/i;
var HOLD_AFTER_MS = 2500, HOLD_MAX_MS = 60000;
var seen = new Map();

function isWrite(method, path) {
  var p = String(path || '').split('?')[0];
  if (SKIP.test(p)) return false;
  if (/^(put|delete|patch)$/i.test(method)) return true;
  return WRITE.test(p);
}

module.exports = function duplicateGuard(req, res, next) {
  if (req.method === 'OPTIONS' || !isWrite(req.method, req.path)) return next();
  var who = req.headers.authorization || req.ip || '';
  var body = '';
  try { body = JSON.stringify(req.body || {}); } catch (e) { body = ''; }
  var key = crypto.createHash('sha1').update(who + '|' + req.method + '|' + req.path + '|' + body).digest('hex');
  var now = Date.now(), hold = seen.get(key);
  if (hold && now < hold) {
    var text = 'This was already submitted a moment ago, so it was not entered again. Check the list before trying once more.';
    return res.json({ status: 409, duplicate: true, msg: text, message: text });
  }
  seen.set(key, now + HOLD_MAX_MS);
  var release = function () {
    seen.set(key, Date.now() + HOLD_AFTER_MS);
    setTimeout(function () { if ((seen.get(key) || 0) <= Date.now()) seen.delete(key); }, HOLD_AFTER_MS + 50).unref();
  };
  res.on('finish', release);
  res.on('close', release);
  next();
};
module.exports.isWrite = isWrite;
