// One-time payables repair on the live database (Dec 2026).
//
// Trip T261107007 had its expense filed twice. Voucher V261123022 paid the
// older filing (ledger line 1801); the 10 Dec duplicate clean-up then retired
// that one and kept the unpaid copy (line 1803), so Payables showed Rs 1,250
// as due again. This moves the settlement onto the kept line.
//
// A full backup is taken first. The rows are locked and compared with the
// exact state found in the 18 Dec backup: if anything differs nothing is
// written. The outcome goes to app_settings, so it runs once;
// `node utils/repairTripPayment.js --status` (used by the deploy) prints it.
const pool = require('../config/dbconnect');

const MARKER = 'oneoff_repair_payment_T261107007';
const LIVE_DB = 'samanvitravelsor_db';
const TRIP = 'T261107007';
const VOUCHER = 'V261123022';
const OLD_LINE = 1801;
const KEPT_LINE = 1803;
const AMOUNT = 1250;

const q = (conn, sql, params) => new Promise((res, rej) => conn.query(sql, params || [], (e, r) => e ? rej(e) : res(r)));
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
const getMarker = async () => {
  const rows = await q(pool, 'SELECT setting_value FROM app_settings WHERE setting_key = ?', [MARKER]);
  return rows.length ? String(rows[0].setting_value || '') : null;
};
const setMarker = (conn, value) => q(conn,
  'INSERT INTO app_settings (setting_key, setting_value, updated_by, u_ts) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
  [MARKER, String(value).slice(0, 255), 'System']);

const voucherSettled = async (conn) => Number((await q(conn,
  `SELECT COALESCE(SUM(e.payment), 0) AS s FROM payables_settled_links l JOIN expensive_details e ON e.id = l.source_id
   WHERE l.source_table = 'expensive_details' AND l.c_number = ?`, [VOUCHER]))[0].s);

// Reason the rows are not in the expected state, or null when they are.
async function mismatch(conn) {
  const lines = await q(conn, 'SELECT id, c_number, ledger_id, amount, payment, isedited, d_in FROM expensive_details WHERE id IN (?, ?) FOR UPDATE', [OLD_LINE, KEPT_LINE]);
  const is = (id, want) => {
    const r = lines.find((x) => Number(x.id) === id);
    return !!r && r.c_number === TRIP && Number(r.ledger_id) === 214 && Number(r.amount) === AMOUNT &&
      Number(r.payment) === want.payment && Number(r.isedited) === want.isedited && Number(r.d_in) === want.d_in;
  };
  if (!is(OLD_LINE, { payment: AMOUNT, isedited: 2, d_in: 2 })) return 'the retired line has changed';
  if (!is(KEPT_LINE, { payment: 0, isedited: 0, d_in: 0 })) return 'the kept line has changed';
  const links = await q(conn, "SELECT source_id, c_number FROM payables_settled_links WHERE source_table = 'expensive_details' AND source_id IN (?, ?) FOR UPDATE", [OLD_LINE, KEPT_LINE]);
  if (links.length !== 1 || Number(links[0].source_id) !== OLD_LINE || links[0].c_number !== VOUCHER) return 'the settlement link has changed';
  const live = await q(conn, 'SELECT id FROM mainvoucher_t WHERE c_number = ? AND d_in = 0 AND status = 1', [VOUCHER]);
  return live.length ? null : 'the payment voucher is no longer live';
}

async function apply(backupName) {
  const conn = await new Promise((res, rej) => pool.getConnection((e, c) => e ? rej(e) : res(c)));
  try {
    await q(conn, 'START TRANSACTION');
    const why = await mismatch(conn);
    if (why) {
      await q(conn, 'ROLLBACK');
      const msg = 'NOT APPLIED: ' + why;
      await setMarker(conn, msg);
      return msg;
    }
    const before = await voucherSettled(conn);
    const r1 = await q(conn, 'UPDATE expensive_details SET payment = amount, balance = 0, isedited = 2 WHERE id = ?', [KEPT_LINE]);
    const r2 = await q(conn,
      `INSERT INTO payables_payment_history (source_table, source_id, c_number, payment, balance_after, action, created_by_id, created_by_name, created_at)
       SELECT source_table, ?, c_number, payment, balance_after, action, created_by_id, created_by_name, created_at
       FROM payables_payment_history WHERE source_table = 'expensive_details' AND source_id = ? AND c_number = ? AND action = 'settled'`,
      [KEPT_LINE, OLD_LINE, VOUCHER]);
    const r3 = await q(conn, "UPDATE payables_settled_links SET source_id = ? WHERE source_table = 'expensive_details' AND source_id = ?", [KEPT_LINE, OLD_LINE]);
    const after = await voucherSettled(conn);
    if (r1.affectedRows !== 1 || r2.affectedRows !== 1 || r3.affectedRows !== 1 || before !== after) {
      throw new Error(`unexpected result (${r1.affectedRows}/${r2.affectedRows}/${r3.affectedRows}, voucher ${before} -> ${after})`);
    }
    const msg = `APPLIED: ${TRIP} line ${KEPT_LINE} paid ${AMOUNT} by ${VOUCHER}; voucher settles ${after}; backup ${backupName}`;
    await setMarker(conn, msg);
    await q(conn, 'COMMIT');
    return msg;
  } catch (e) {
    await q(conn, 'ROLLBACK').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

async function run({ dbName = LIVE_DB } = {}) {
  const [{ db }] = await q(pool, 'SELECT DATABASE() AS db');
  if (db !== dbName) return null; // local and test copies are left alone
  if (await getMarker() !== null) return null;
  // Nothing is touched without a backup; a failure leaves it for the next start.
  const file = await require('./dbBackup').runBackup('before-payment-repair');
  const msg = await apply(file.name);
  console.log('[payment repair] ' + msg);
  return msg;
}

module.exports = { run, getMarker };

if (require.main === module) {
  // Read-only: wait for the running app to record the outcome, and print it.
  (async () => {
    let value = null;
    for (let i = 0; i < 40 && value === null; i++) {
      if (i) await wait(3000);
      value = await getMarker();
    }
    console.log('[payment repair] ' + (value === null ? 'no result recorded yet' : value));
    process.exit(value !== null && value.startsWith('APPLIED') ? 0 : 1);
  })().catch((e) => { console.error('[payment repair] status check failed:', e.message); process.exit(1); });
} else {
  setTimeout(() => { run().catch((e) => console.log('[payment repair] failed, nothing changed:', e.message)); }, 8000).unref();
}
