// One-time removal of the VAN trips dated 20–31 Oct 2026 (requested 11 Dec
// 2026; narrowed the same day from "all trips" to "only the van trips").
//
// Runs once on the live database after a deploy, in one of two ways:
//
// 1. The removal has not run yet: take a full backup (refuse to touch anything
//    if it fails), then in one transaction soft-delete (d_in = 1), exactly as
//    the app's own Delete does, the van trips of the range with their expense
//    headers, ledger lines and vouchers, and log each trip to Deleted Records.
//
// 2. The first version already ran and removed EVERY trip of the range: put the
//    non-van trips back. The rows to restore are read from the backup that run
//    took just before it removed anything ("before-oct-trip-removal"), so only
//    rows that were live then and belong to a non-van trip of the range come
//    back - a ledger line or voucher that was already deleted before the
//    removal stays deleted. Their Deleted Records entries are removed.
//
// Markers in app_settings stop either step from running twice. Local copies
// are left alone (database name check).
const fs = require('fs');
const zlib = require('zlib');
const readline = require('readline');
const pool = require('../config/dbconnect');
const backup = require('./dbBackup');

const FROM = '2026-10-20';
const TO = '2026-10-31';
const MARKER = 'oneoff_removed_trips_2026_10_20_31';
const RESTORE_MARKER = 'oneoff_restored_nonvan_trips_2026_10_20_31';
const VANS_ONLY = 'vans only: ';
const LIVE_DB = 'samanvitravelsor_db';
const ENDPOINT = 'one-off: remove trips 20-31 Oct 2026';
const REASON = 'Bulk removal of the van trips dated 20-31 Oct 2026, with their expenses, ledger lines and vouchers (requested 11 Dec 2026)';
const IS_VAN = "LOWER(TRIM(COALESCE(vehicle_type, ''))) = 'van'";
const isVan = (t) => String(t.vehicle_type || '').trim().toLowerCase() === 'van';

const q = (conn, sql, params) => new Promise((res, rej) => conn.query(sql, params || [], (e, r) => e ? rej(e) : res(r)));
const nowIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ');
const setMarker = (conn, key, value) => q(conn,
  'INSERT INTO app_settings (setting_key, setting_value, updated_by, u_ts) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
  [key, String(value).slice(0, 255), 'System']);
const getMarker = async (key) => {
  const rows = await q(pool, 'SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return rows.length ? String(rows[0].setting_value || '') : null;
};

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

const transaction = async (work) => {
  const conn = await new Promise((res, rej) => pool.getConnection((e, c) => e ? rej(e) : res(c)));
  try {
    await q(conn, 'START TRANSACTION');
    const out = await work(conn);
    if (out && out.rollback) await q(conn, 'ROLLBACK');
    else await q(conn, 'COMMIT');
    return out;
  } catch (e) {
    await q(conn, 'ROLLBACK').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
};

// ── Step 1: remove the van trips ─────────────────────────────────────────────
// dryRun: does everything inside the transaction, then rolls back (no backup, no marker).
async function removeVans({ dryRun = false } = {}) {
  const trips = await q(pool, `SELECT * FROM trip_created WHERE d_in = 0 AND trip_date BETWEEN ? AND ? AND ${IS_VAN}`, [FROM, TO]);
  if (!trips.length) {
    if (!dryRun) {
      await setMarker(pool, MARKER, VANS_ONLY + 'nothing to remove');
      await setMarker(pool, RESTORE_MARKER, 'not needed (only van trips were removed)');
    }
    return { removed: 0 };
  }

  // Backup first; nothing is touched without one.
  const file = dryRun ? { name: '(dry run)' } : await backup.runBackup('before-oct-trip-removal');

  const ids = trips.map((t) => t.id);
  const cnums = trips.map((t) => t.c_number).filter(Boolean);
  const vouchers = Array.from(new Set(trips.map((t) => t.voucher_number).filter((v) => v && String(v).trim())));
  await q(pool, LOG_TABLE);

  return transaction(async (conn) => {
    const r1 = await q(conn, `UPDATE trip_created SET d_in = 1 WHERE d_in = 0 AND id IN (?)`, [ids]);
    const r2 = await q(conn, 'UPDATE tripexpenses_data SET d_in = 1 WHERE d_in = 0 AND (trip_creation_id IN (?) OR c_number IN (?))', [ids.map(String), cnums.length ? cnums : ['']]);
    const r3 = await q(conn, 'UPDATE expensive_details SET d_in = 1 WHERE d_in = 0 AND (trip_creation_id IN (?) OR c_number IN (?))', [ids.map(String), cnums.length ? cnums : ['']]);
    let r4 = { affectedRows: 0 }, r5 = { affectedRows: 0 };
    if (vouchers.length) {
      r4 = await q(conn, 'UPDATE mainvoucher_subt SET d_in = 1 WHERE d_in = 0 AND c_number IN (?)', [vouchers]);
      r5 = await q(conn, 'UPDATE mainvoucher_t SET d_in = 1 WHERE d_in = 0 AND c_number IN (?)', [vouchers]);
    }
    const now = nowIST();
    const logRows = trips.map((t) => ['Trips', 'Trip Creation', String(t.c_number || ''), REASON, ENDPOINT,
      JSON.stringify(t).slice(0, 60000), null, 'System (bulk removal)', now]);
    for (let i = 0; i < logRows.length; i += 200) {
      await q(conn, 'INSERT INTO deleted_records_log (module, page, reference, reason, endpoint, snapshot, deleted_by_id, deleted_by_name, deleted_at) VALUES ?', [logRows.slice(i, i + 200)]);
    }
    const summary = `${VANS_ONLY}${r1.affectedRows} van trips, ${r2.affectedRows} expense headers, ${r3.affectedRows} ledger lines, ${r5.affectedRows} vouchers (${r4.affectedRows} voucher lines) on ${now} IST; backup ${file.name}`;
    if (dryRun) return { rollback: true, dryRun: true, summary };
    await setMarker(conn, MARKER, summary);
    await setMarker(conn, RESTORE_MARKER, 'not needed (only van trips were removed)');
    console.log('[oct trip removal] removed ' + summary);
    return { removed: r1.affectedRows, summary };
  });
}

// ── Step 2: restore the non-van trips the first version removed ─────────────

// One row of a dump line "(v1,'v2',NULL,0x..)," -> array of strings / null.
function parseRow(line) {
  const out = [];
  let i = line.indexOf('(') + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "'") {
      let s = '';
      i++;
      while (i < line.length && line[i] !== "'") {
        if (line[i] === '\\') {
          const n = line[i + 1];
          s += n === 'n' ? '\n' : n === 'r' ? '\r' : n === '0' ? '\0' : n === 'Z' ? '\x1a' : n;
          i += 2;
        } else { s += line[i]; i++; }
      }
      i++; // closing quote
      out.push(s);
    } else {
      let j = i;
      while (j < line.length && line[j] !== ',' && line[j] !== ')') j++;
      const raw = line.slice(i, j).trim();
      out.push(raw === 'NULL' ? null : raw);
      i = j;
    }
    if (line[i] === ',') { i++; continue; }
    break; // ')'
  }
  return out;
}

// Rows of the given tables from a backup written by utils/dbBackup.js, as
// objects keyed by column name.
async function readBackupTables(file, wanted) {
  const tables = {};
  wanted.forEach((t) => { tables[t] = []; });
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let current = null, columns = null, inCreate = false;
  for await (const line of rl) {
    const head = line.match(/^-- Table (\S+)$/);
    if (head) { current = wanted.includes(head[1]) ? head[1] : null; columns = null; inCreate = false; continue; }
    if (!current) continue;
    if (line.startsWith('CREATE TABLE')) { inCreate = true; columns = []; continue; }
    if (inCreate) {
      const col = line.match(/^ {2}`([^`]+)` /);
      if (col) { columns.push(col[1]); continue; }
      if (line.startsWith(')')) inCreate = false;
      continue;
    }
    if (columns && line.startsWith('(')) {
      const vals = parseRow(line);
      const row = {};
      columns.forEach((c, k) => { row[c] = vals[k]; });
      tables[current].push(row);
    }
  }
  return tables;
}

const key = (v) => String(v == null ? '' : v).trim().toLowerCase();

// conn / backupName: for tests - run inside the caller's transaction.
async function restoreNonVans({ dryRun = false, conn: given = null, backupName = null } = {}) {
  const removal = given ? '' : await getMarker(MARKER);
  // The backup named in the marker, else the newest one taken for this removal.
  const name = backupName || (removal.match(/backup (\S+\.sql\.gz)/) || [])[1] ||
    (backup.listBackups().find((f) => f.kind === 'before-oct-trip-removal') || {}).name;
  if (!name) throw new Error('no before-oct-trip-removal backup found; nothing restored');
  const file = backup.backupPath(name);
  if (!file) throw new Error('backup not found in ' + backup.backupDir() + ': ' + name);

  const b = await readBackupTables(file, ['trip_created', 'tripexpenses_data', 'expensive_details', 'mainvoucher_t', 'mainvoucher_subt']);
  const live = (r) => String(r.d_in) === '0';

  // The trips the first run removed that are not vans.
  const trips = b.trip_created.filter((t) => live(t) && String(t.trip_date || '') >= FROM && String(t.trip_date || '') <= TO && !isVan(t));
  if (!trips.length) {
    if (!dryRun) await setMarker(pool, RESTORE_MARKER, 'nothing to restore (no non-van trips in the backup)');
    return { restored: 0 };
  }
  const tripIds = new Set(trips.map((t) => String(t.id)));
  const cnums = new Set(trips.map((t) => key(t.c_number)).filter(Boolean));
  const vouchers = new Set(trips.map((t) => key(t.voucher_number)).filter(Boolean));
  const byTrip = (r) => live(r) && (tripIds.has(String(r.trip_creation_id || '').trim()) || cnums.has(key(r.c_number)));
  const byVoucher = (r) => live(r) && vouchers.has(key(r.c_number));
  const idsOf = (rows) => rows.map((r) => Number(r.id)).filter((n) => n > 0);

  const sets = {
    trip_created: idsOf(trips),
    tripexpenses_data: idsOf(b.tripexpenses_data.filter(byTrip)),
    expensive_details: idsOf(b.expensive_details.filter(byTrip)),
    mainvoucher_t: idsOf(b.mainvoucher_t.filter(byVoucher)),
    mainvoucher_subt: idsOf(b.mainvoucher_subt.filter(byVoucher)),
  };

  const work = async (conn) => {
    const counts = {};
    for (const [table, ids] of Object.entries(sets)) {
      counts[table] = 0;
      for (let i = 0; i < ids.length; i += 500) {
        const r = await q(conn, `UPDATE ${table} SET d_in = 0 WHERE d_in = 1 AND id IN (?)`, [ids.slice(i, i + 500)]);
        counts[table] += r.affectedRows;
      }
    }
    // Their Deleted Records entries go too; the van trips' entries stay.
    const refs = trips.map((t) => String(t.c_number || '')).filter(Boolean);
    let logs = { affectedRows: 0 };
    if (refs.length) logs = await q(conn, 'DELETE FROM deleted_records_log WHERE endpoint = ? AND reference IN (?)', [ENDPOINT, refs]);
    const summary = `${counts.trip_created} non-van trips, ${counts.tripexpenses_data} expense headers, ${counts.expensive_details} ledger lines, ${counts.mainvoucher_t} vouchers (${counts.mainvoucher_subt} voucher lines) restored on ${nowIST()} IST from ${name}; ${logs.affectedRows} Deleted Records entries cleared`;
    if (dryRun) return { rollback: true, dryRun: true, summary };
    await setMarker(conn, RESTORE_MARKER, summary);
    console.log('[oct trip removal] ' + summary);
    return { restored: counts.trip_created, summary };
  };
  return given ? work(given) : transaction(work);
}

async function run({ force = false, dryRun = false } = {}) {
  const db = (await q(pool, 'SELECT DATABASE() AS db'))[0].db;
  if (db !== LIVE_DB && !force) return { skipped: 'not the live database (' + db + ')' };
  const removal = await getMarker(MARKER);
  if (removal === null) return removeVans({ dryRun });
  if (removal.startsWith(VANS_ONLY) || removal === 'nothing to remove') return { skipped: 'already done: ' + removal };
  const restored = await getMarker(RESTORE_MARKER);
  if (restored !== null) return { skipped: 'already done: ' + restored };
  return restoreNonVans({ dryRun });
}

// After boot (tables and the backup module are ready); not in short test runs.
setTimeout(() => {
  run().then((r) => { if (r && r.skipped) return; console.log('[oct trip removal]', JSON.stringify(r)); })
    .catch((e) => console.error('[oct trip removal] FAILED, nothing changed:', e.message));
}, 30000).unref();

module.exports = { run, parseRow, readBackupTables, restoreNonVans };
