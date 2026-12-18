// Payables > Already Paid: a due that was paid some other way (an extra payment
// made before, cash, a voucher entered by hand). It is settled without making a
// Payment voucher, so nothing new is posted to the books. Each mark has its own
// AP number, which stands where a voucher number would in the payment history.
const TABLES = ['expensive_details', 'mainvoucher_subt', 'fuelentry_subt', 'laundrybill_subt', 'jobsheet_subt'];
const round = v => Math.round((Number(v) || 0) * 100) / 100;
const isMark = c => /^AP\d+$/.test(String(c || ''));

function createTable(pool) {
  pool.query(`CREATE TABLE IF NOT EXISTS payables_already_paid (
    id INT AUTO_INCREMENT PRIMARY KEY,
    source_table VARCHAR(50) NOT NULL,
    source_id INT NOT NULL,
    ledger_id INT NOT NULL,
    ref_number VARCHAR(100) DEFAULT NULL,
    row_date VARCHAR(40) DEFAULT NULL,
    amount DECIMAL(12,2) NOT NULL,
    remarks TEXT,
    prev_settled_by VARCHAR(50) DEFAULT NULL,
    marked_by_id INT DEFAULT NULL,
    marked_by_name VARCHAR(200) DEFAULT NULL,
    marked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    undone_by_name VARCHAR(200) DEFAULT NULL,
    undone_at DATETIME DEFAULT NULL,
    undo_reason TEXT,
    KEY idx_pap_ledger (ledger_id),
    KEY idx_pap_ref (ref_number)
  )`, err => { if (err) console.error('[DB] payables_already_paid:', err.message); });
}

const apNumber = id => 'AP' + String(id).padStart(5, '0');
const run = (conn, sql, values) => new Promise((resolve, reject) => conn.query(sql, values, (e, r) => e ? reject(e) : resolve(r)));
const refuse = message => Object.assign(new Error(message), { refuse: true });

async function actor(pool, auth) {
  const rows = await run(pool, 'SELECT id, name FROM users WHERE id = ? AND d_in = 0', [Number(auth && auth.usid) || 0]);
  if (!rows.length) throw refuse('Active user not found');
  return rows[0];
}

// The voucher (or mark) a row was last settled by. expensive_details has no
// column for it; its pointer is in payables_settled_links.
async function settledBy(conn, table, line) {
  if (table !== 'expensive_details') return line.payables_settled_by || null;
  const link = await run(conn, "SELECT c_number FROM payables_settled_links WHERE source_table = 'expensive_details' AND source_id = ?", [line.id]);
  return link.length ? link[0].c_number : null;
}
function setSettledBy(conn, table, id, ref) {
  if (table !== 'expensive_details') return run(conn, `UPDATE ${table} SET payables_settled_by = ? WHERE id = ?`, [ref, id]);
  if (!ref) return run(conn, "DELETE FROM payables_settled_links WHERE source_table = 'expensive_details' AND source_id = ?", [id]);
  return run(conn, "INSERT INTO payables_settled_links (source_table, source_id, c_number) VALUES ('expensive_details', ?, ?) ON DUPLICATE KEY UPDATE c_number = VALUES(c_number)", [id, ref]);
}

// The latest voucher still holding a share of a marked row. Not simply the one
// before the mark: that voucher may have been rejected since.
async function lastHolder(conn, m, ref) {
  const hist = await run(conn, 'SELECT c_number, action FROM payables_payment_history WHERE source_table = ? AND source_id = ? ORDER BY id', [m.source_table, m.source_id]);
  const holding = new Map();
  hist.forEach(h => { holding.delete(h.c_number); if (h.action === 'settled' && h.c_number !== ref) holding.set(h.c_number, true); });
  const last = [...holding.keys()].pop();
  return last || (hist.some(h => h.c_number === m.prev_settled_by) ? null : m.prev_settled_by);
}

async function inTransaction(pool, work) {
  const conn = await new Promise((resolve, reject) => pool.getConnection((e, c) => e ? reject(e) : resolve(c)));
  try {
    await run(conn, 'START TRANSACTION');
    const out = await work(conn);
    await run(conn, 'COMMIT');
    return out;
  } catch (e) {
    await run(conn, 'ROLLBACK').catch(() => {});
    throw e;
  } finally { conn.release(); }
}

// rows: [{ source_table, source_id, due, remarks, date }]. `due` is what the
// screen showed; a row paid or changed meanwhile refuses the whole request.
async function mark(pool, auth, data) {
  const rows = Array.isArray(data.rows) ? data.rows : [];
  if (!rows.length) throw refuse('Tick at least one transaction');
  if (rows.length > 500) throw refuse('Mark at most 500 transactions at a time');
  const user = await actor(pool, auth);
  return inTransaction(pool, async conn => {
    let total = 0;
    for (const r of rows) {
      const table = String(r.source_table), id = Number(r.source_id);
      if (!TABLES.includes(table) || !Number.isSafeInteger(id) || id <= 0) throw refuse('Unknown transaction');
      const line = (await run(conn, `SELECT * FROM ${table} WHERE id = ? AND d_in = 0 FOR UPDATE`, [id]))[0];
      if (!line) throw refuse('A ticked transaction was deleted or changed. Refresh and try again.');
      if (![line.amount_type, line.account_type].includes('Credit Account')) throw refuse(`${line.c_number} is not an amount to pay`);
      const due = round(Number(line.isedited) ? line.balance : line.amount);
      if (!(due > 0) || Number(line.isedited) === 2) throw refuse(`${line.c_number} is already paid. Refresh and try again.`);
      if (due !== round(r.due)) throw refuse(`The amount due on ${line.c_number} has changed. Refresh and try again.`);
      const remarks = String(r.remarks || '').trim().slice(0, 2000) || null;
      const prev = await settledBy(conn, table, line);
      const made = await run(conn, `INSERT INTO payables_already_paid (source_table, source_id, ledger_id, ref_number, row_date, amount, remarks, prev_settled_by, marked_by_id, marked_by_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [table, id, Number(line.ledger_id) || Number(data.ledger_id) || 0, line.c_number, String(r.date || '').slice(0, 40) || null, due, remarks, prev, user.id, user.name]);
      const ref = apNumber(made.insertId);
      await run(conn, `UPDATE ${table} SET payment = amount, balance = 0, isedited = 2, payablesremarks = ? WHERE id = ?`, [remarks, id]);
      await setSettledBy(conn, table, id, ref);
      await run(conn, "INSERT INTO payables_payment_history (source_table, source_id, c_number, payment, balance_after, action, created_by_id, created_by_name) VALUES (?, ?, ?, ?, 0, 'settled', ?, ?)",
        [table, id, ref, due, String(user.id), user.name]);
      total += due;
    }
    return { count: rows.length, total: round(total) };
  });
}

// replaced = 1: the transaction was deleted or filed again after it was marked,
// so the mark no longer covers anything that is due now.
async function list(pool, ledgerId) {
  const rows = await run(pool, `SELECT p.*, CONCAT('AP', LPAD(p.id, 5, '0')) AS ap_number FROM payables_already_paid p WHERE p.ledger_id = ? ORDER BY p.id DESC`, [Number(ledgerId) || 0]);
  for (const table of TABLES) {
    const own = rows.filter(r => r.source_table === table);
    if (!own.length) continue;
    const live = new Set((await run(pool, `SELECT id FROM ${table} WHERE d_in = 0 AND id IN (?)`, [own.map(r => r.source_id)])).map(r => r.id));
    own.forEach(r => { r.replaced = live.has(r.source_id) ? 0 : 1; });
  }
  return rows;
}

// A Payables screen left open can still offer a row that was marked meanwhile.
// Returns the reference of the first such row in a voucher about to be saved,
// so the same due is not paid twice. `held` is what the voucher being edited
// may use of each row it already settled (getpayablessettledrowsMdl).
async function overpaidRow(pool, selected, held) {
  for (const r of Array.isArray(selected) ? selected : []) {
    if (!TABLES.includes(r.source_table)) continue;
    const marks = await run(pool, 'SELECT id FROM payables_already_paid WHERE source_table = ? AND source_id = ? AND undone_at IS NULL LIMIT 1', [r.source_table, Number(r.id) || 0]);
    if (!marks.length) continue;
    const line = (await run(pool, `SELECT * FROM ${r.source_table} WHERE id = ? AND d_in = 0`, [r.id]))[0];
    if (!line) continue;
    const own = (held || []).find(h => h.source_table === r.source_table && Number(h.id) === Number(r.id));
    const open = own ? Number(own.available_balance) : Number(line.isedited) ? Number(line.balance) : Number(line.amount);
    if (round(Number(r.payment) + Number(r.balance)) > round(open)) return line.c_number;
  }
  return null;
}

// Puts back exactly the amount that was marked, so a part paid by a voucher
// stays paid. (Not worked out again from the payment history, which on older
// rows does not always add up to the row's own balance.)
async function undo(pool, auth, data) {
  const id = Number(data.id) || 0, reason = String(data.reason || '').trim().slice(0, 2000);
  if (!reason) throw refuse('Enter the reason');
  const user = await actor(pool, auth);
  return inTransaction(pool, async conn => {
    const m = (await run(conn, 'SELECT * FROM payables_already_paid WHERE id = ? FOR UPDATE', [id]))[0];
    if (!m || m.undone_at) throw refuse('This is already undone');
    const table = m.source_table, ref = apNumber(m.id);
    if (!TABLES.includes(table)) throw refuse('Unknown transaction');
    await run(conn, 'UPDATE payables_already_paid SET undone_by_name = ?, undone_at = NOW(), undo_reason = ? WHERE id = ?', [user.name, reason, id]);
    const line = (await run(conn, `SELECT * FROM ${table} WHERE id = ? AND d_in = 0 FOR UPDATE`, [m.source_id]))[0];
    if (!line) return; // the transaction itself is gone; nothing to put back
    const due = round(Math.min(Number(line.amount), Number(line.balance) + Number(m.amount)));
    const paid = round(Number(line.amount) - due);
    await run(conn, `UPDATE ${table} SET payment = ?, balance = ?, isedited = ?, payablesremarks = NULL WHERE id = ?`, [paid, due, paid > 0 ? 1 : 0, line.id]);
    if (await settledBy(conn, table, line) === ref) await setSettledBy(conn, table, line.id, paid > 0 ? await lastHolder(conn, m, ref) : null);
    await run(conn, "INSERT INTO payables_payment_history (source_table, source_id, c_number, payment, balance_after, action, created_by_id, created_by_name) VALUES (?, ?, ?, ?, ?, 'reversed', ?, ?)",
      [table, line.id, ref, m.amount, due, String(user.id), user.name]);
  });
}

// For a record's own history (trip, voucher, fuel ...): its marks and undos.
async function eventsFor(pool, reference) {
  const rows = await run(pool, 'SELECT * FROM payables_already_paid WHERE ref_number = ? ORDER BY id', [reference]).catch(() => []);
  return (Array.isArray(rows) ? rows : []).flatMap(r => [
    { label: `Marked already paid (₹${Number(r.amount).toLocaleString('en-IN')})`, who: r.marked_by_name, when: r.marked_at, userId: r.marked_by_id },
    ...(r.undone_at ? [{ label: 'Already paid undone', who: r.undone_by_name, when: r.undone_at }] : []),
  ]);
}

module.exports = { createTable, mark, list, overpaidRow, undo, eventsFor, isMark };
