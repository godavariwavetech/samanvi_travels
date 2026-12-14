// Compresses large JSON answers for browsers that accept gzip. The trip list
// alone is several MB of JSON and every trip save downloads it again; gzipped it
// is a small fraction of that. Uses Node's own zlib: the server's node_modules are
// not updated by a deploy, so this must not need a package.
var zlib = require('zlib');
var MIN_BYTES = 2048;

module.exports = function gzipJson(req, res, next) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
  var plainJson = res.json.bind(res);
  res.json = function (body) {
    // The old res.json(status, body) form is passed through untouched.
    if (arguments.length !== 1) return plainJson.apply(null, arguments);
    var text;
    try { text = JSON.stringify(body); } catch (e) { return plainJson(body); }
    if (text === undefined || text.length < MIN_BYTES || res.headersSent) return plainJson(body);
    zlib.gzip(text, { level: 5 }, function (err, buf) {
      if (res.headersSent) return;
      if (err) return plainJson(body);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.vary('Accept-Encoding');
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
    });
    return res;
  };
  next();
};
