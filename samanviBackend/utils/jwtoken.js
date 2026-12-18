var jwt = require('jsonwebtoken');
var sqldb = require('../config/dbconnect');
const JWT_SECRET = '7b4743fec0c12eb2da50be672c3988a4';

// Middleware to verify token
function verifyToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ "status": 401, "msg": 'Access Denied' });
    }
    const token = authHeader.split(' ')[1];
    if (!token) {
        return res.status(401).json({ "status": 401, "msg": 'No Token' });
    }
    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(403).json({ "status": 403, "msg": 'Token expired' });
        }
        req.auth = decoded;
        // A token lasts 24 hours, so a user made inactive after signing in is
        // stopped here. The app treats 401 as signed out.
        sqldb.query('SELECT is_active FROM users WHERE id = ?', [decoded.usid], (dbErr, rows) => {
            // Until the startup migration has added the column nobody can be
            // inactive, so a restart must not turn every request away.
            if (dbErr && dbErr.code === 'ER_BAD_FIELD_ERROR') return next();
            if (dbErr) {
                console.error('[verifyToken]', dbErr.message);
                return res.status(500).json({ "status": 500, "msg": 'Server Error' });
            }
            if (rows[0] && Number(rows[0].is_active) === 0) {
                return res.status(401).json({ "status": 401, "msg": 'User is inactive' });
            }
            next();
        });
    });
}

module.exports = { verifyToken };
