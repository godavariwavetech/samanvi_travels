// One-time removal of the trips dated 20–31 Oct 2026 (requested 11 Dec 2026).
//
// Runs once on the live database after a deploy. It first takes a full
// backup (refuses to touch anything if the backup fails), then in one
// transaction soft-deletes (d_in = 1), exactly as the app's own Delete does:
//   - the trips (trip_created)
//   - their expense headers (tripexpenses_data) and ledger lines (expensive_details)
//   - their vouchers (mainvoucher_t / mainvoucher_subt); each one carries the
//     trip's own number, so none is shared with another trip
// Every trip is written to deleted_records_log, so they appear on the Deleted
// Records page and can be traced back. A marker in app_settings stops it from
// ever running twice. Local copies are left alone (database name check).
const pool = require('../config/dbconnect');
const backup = require('./dbBackup');

const FROM = '2026-10-20';
const TO = '2026-10-31';
const MARKER = 'oneoff_removed_trips_2026_10_20_31';
const LIVE_DB = 'samanvitravelsor_db';
const REASON = 'Bulk removal of all trips dated 20-31 Oct 2026, with their expenses, ledger lines and vouchers (requested 11 Dec 2026)';

const q = (conn, sql, params) => new Promise((res, rej) => conn.query(sql, params || [], (e, r) => e ? rej(e) : res(r)));

const LOG_TABLE = `CREATE TABLE IF NOT EXISTS deleted_records_log (
  id INT AUTO_INCREMENT PRIMARY KEY,
  module VARCHAR(80) NOT NULL DEFAULT '',
  page VARCHAR(120) NOT NULL DEFAULT '',
  reference VARCHAR(150) NOT NULL DEFAULT '',
  reason TEXT,
  endpoint VARCHAR(200) NOT NULL DEFAULT '',
  snapshot LONGTEXT,
  deleted_by_id INT DEFAULT NULL,
  deleted_by_name VARCHAR(150) DEFAULT NULL,
  deleted_at DATETIME NOT NULL,
  KEY idx_deleted_at (deleted_at),
  KEY idx_reference (reference)
)`;

// dryRun: does everything inside the transaction, then rolls back (no backup, no marker).
async function run({ force = false, dryRun = false } = {}) {
  const db = (await q(pool, 'SELECT DATABASE() AS db'))[0].db;
  if (db !== LIVE_DB && !force) return { skipped: 'not the live database (' + db + ')' };
  const done = await q(pool, 'SELECT setting_value FROM app_settings WHERE setting_key = ?', [MARKER]);
  if (done.length) return { skipped: 'already done: ' + done[0].setting_value };

  const trips = await q(pool, 'SELECT * FROM trip_created WHERE d_in = 0 AND trip_date BETWEEN ? AND ?', [FROM, TO]);
  if (!trips.length) {
    await q(pool, 'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [MARKER, 'nothing to remove']);
    return { removed: 0 };
  }

  // Backup first; nothing is touched without one.
  const file = dryRun ? { name: '(dry run)' } : await backup.runBackup('before-oct-trip-removal');

  const ids = trips.map((t) => t.id);
  const cnums = trips.map((t) => t.c_number).filter(Boolean);
  const vouchers = Array.from(new Set(trips.map((t) => t.voucher_number).filter((v) => v && String(v).trim())));
  await q(pool, LOG_TABLE);

  const conn = await new Promise((res, rej) => pool.getConnection((e, c) => e ? rej(e) : res(c)));
  try {
    await q(conn, 'START TRANSACTION');
    const r1 = await q(conn, 'UPDATE trip_created SET d_in = 1 WHERE d_in = 0 AND id IN (?)', [ids]);
    const r2 = await q(conn, 'UPDATE tripexpenses_data SET d_in = 1 WHERE d_in = 0 AND (trip_creation_id IN (?) OR c_number IN (?))', [ids.map(String), cnums]);
    const r3 = await q(conn, 'UPDATE expensive_details SET d_in = 1 WHERE d_in = 0 AND (trip_creation_id IN (?) OR c_number IN (?))', [ids.map(String), cnums]);
    let r4 = { affectedRows: 0 }, r5 = { affectedRows: 0 };
    if (vouchers.length) {
      r4 = await q(conn, 'UPDATE mainvoucher_subt SET d_in = 1 WHERE d_in = 0 AND c_number IN (?)', [vouchers]);
      r5 = await q(conn, 'UPDATE mainvoucher_t SET d_in = 1 WHERE d_in = 0 AND c_number IN (?)', [vouchers]);
    }
    const now = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ');
    const logRows = trips.map((t) => ['Trips', 'Trip Creation', String(t.c_number || ''), REASON, 'one-off: remove trips 20-31 Oct 2026',
      JSON.stringify(t).slice(0, 60000), null, 'System (bulk removal)', now]);
    for (let i = 0; i < logRows.length; i += 200) {
      await q(conn, 'INSERT INTO deleted_records_log (module, page, reference, reason, endpoint, snapshot, deleted_by_id, deleted_by_name, deleted_at) VALUES ?', [logRows.slice(i, i + 200)]);
    }
    const summary = `${r1.affectedRows} trips, ${r2.affectedRows} expense headers, ${r3.affectedRows} ledger lines, ${r5.affectedRows} vouchers (${r4.affectedRows} voucher lines) on ${now} IST; backup ${file.name}`;
    if (dryRun) { await q(conn, 'ROLLBACK'); return { dryRun: true, summary }; }
    await q(conn, 'INSERT INTO app_settings (setting_key, setting_value, updated_by, u_ts) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [MARKER, summary.slice(0, 255), 'System']);
    await q(conn, 'COMMIT');
    console.log('[oct trip removal] removed ' + summary);
    return { removed: r1.affectedRows, summary };
  } catch (e) {
    await q(conn, 'ROLLBACK').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

// After boot (tables and the backup module are ready); not in short test runs.
setTimeout(() => {
  run().then((r) => { if (r && r.skipped) return; console.log('[oct trip removal]', JSON.stringify(r)); })
    .catch((e) => console.error('[oct trip removal] FAILED, nothing removed:', e.message));
}, 30000).unref();

module.exports = { run };
