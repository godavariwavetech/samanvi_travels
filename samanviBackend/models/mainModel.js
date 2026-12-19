var sqldb = require("../config/dbconnect");
const { tripAuthorizersSql } = require('../utils/tripAuthorization');
const { tripRowsWithoutVoucher } = require('../utils/tripAccounting');
// config/dbconnect.js belongs to each server (deploys never overwrite it), so
// the option that makes DATE columns (dob, dl_dob, reg_date, due_date, ...)
// arrive as plain "YYYY-MM-DD" strings is enforced here, on the pool every
// deploy ships. Without it mysql2 builds a JS Date at local midnight (IST),
// which JSON-serialises as the previous day at 18:30Z, so a helper imported
// with dob 1990-01-01 reached the UI as 1989-12-31. mysql2 reads the option
// from the shared connection config at query time, and this file is loaded
// (via the controllers) before app.js runs its first query, so it applies to
// every connection. DATETIME/TIMESTAMP columns are left as Date objects.
if (!sqldb.config.connectionConfig.dateStrings) sqldb.config.connectionConfig.dateStrings = ["DATE"];
var dbutil = require(appRoot + "/utils/assets_dbutils");
var refnum = require(appRoot + "/utils/refnumber");
var ensureColumn = require(appRoot + "/utils/ensurecolumn");
var moment = require("moment");

// The Resolve-a-ticket form has always had a Remarks box, but help_desk has never
// had the column, so every resolution note was silently thrown away. Added the
// same guarded way as the other migrations here - the model leaves it out of its
// SQL until the column is confirmed, so a database where the ALTER cannot run
// still resolves tickets, just without the note.
var helpDeskRemarks = ensureColumn(sqldb, 'help_desk', 'remarks', 'TEXT DEFAULT NULL');

// app.js also asks for driver_register.medical_validity, but it runs after this
// file loads, so the model has to ask for it itself to know whether it is there.
// Naming the column outright made the Medical Fitness date on the Driver
// Validations page answer 500 on any database where the ALTER had not taken -
// exactly the case ensurecolumn exists to handle. The other two dates in the
// whitelist (dl_expiry_date, transportvalidityto) have been in the schema from
// the start and need no guard.
var driverMedicalValidity = ensureColumn(sqldb, 'driver_register', 'medical_validity', 'VARCHAR(255) DEFAULT NULL');

// A trip expense is written twice: its own rows in expensive_details, which
// the trip screens work from, and a Journal voucher in mainvoucher_subt, which
// the books work from. Reports and Payables read both tables, so a trip that
// has its voucher used to show, and count, twice - once under the trip number
// and once under the voucher number. Trip rows belong in the books only for a
// trip with no voucher (filed before vouchers were posted for trips, or filed
// with nobody paid through the books), which is what this clause selects.
// `alias` is the expensive_details alias in the query, or '' for a bare SELECT.

// A voucher line only counts once its voucher header is approved too. Lines
// carry their own status copy, which can drift from the header (e.g. a trip
// voucher re-filed after approval), so reports check both.
function voucherHeaderApproved(alias) {
  return "EXISTS (SELECT 1 FROM mainvoucher_t vh WHERE vh.c_number = " + alias + ".c_number AND vh.d_in = 0 AND vh.status = 1)";
}

// Approve / Reject is its own grant on a sub-module (permissions.can_approve),
// no longer implied by Add or Edit. A database that already has people
// approving gets the column filled once from the old rule (View + Add/Edit),
// so nobody loses access on deploy; untick it per user on User Management.
// `present` lets the queries below leave the column out if the ALTER could not
// run, instead of failing login.
var approveCol = { present: false };
(function initApproveColumn() {
  sqldb.query(`SELECT COUNT(*) AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'permissions' AND COLUMN_NAME = 'can_approve'`, function (err, rows) {
    if (err) return console.log('[DB] permissions.can_approve check:', err.message);
    if (rows && rows[0] && Number(rows[0].c) > 0) { approveCol.present = true; return; }
    sqldb.query(`ALTER TABLE permissions ADD COLUMN can_approve TINYINT(1) NOT NULL DEFAULT 0`, function (err) {
      if (err) return console.log('[DB] permissions.can_approve migration:', err.message);
      approveCol.present = true;
      console.log('[DB] permissions.can_approve column added');
      sqldb.query(`UPDATE permissions SET can_approve = 1 WHERE can_view = 1 AND (can_add = 1 OR can_edit = 1)`, function (err2) {
        if (err2) console.log('[DB] permissions.can_approve backfill:', err2.message);
      });
    });
  });
})();
// Authorize is a second grant beside Approve (permissions.can_authorize): the
// person who checks a filed trip before the approver sees it. Nobody has it
// until it is ticked on User Management, so adding the column changes nothing
// for existing users.
var authorizeCol = { present: false };
(function initAuthorizeColumn() {
  sqldb.query(`SELECT COUNT(*) AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'permissions' AND COLUMN_NAME = 'can_authorize'`, function (err, rows) {
    if (err) return console.log('[DB] permissions.can_authorize check:', err.message);
    if (rows && rows[0] && Number(rows[0].c) > 0) { authorizeCol.present = true; return; }
    sqldb.query(`ALTER TABLE permissions ADD COLUMN can_authorize TINYINT(1) NOT NULL DEFAULT 0`, function (err) {
      if (err) return console.log('[DB] permissions.can_authorize migration:', err.message);
      authorizeCol.present = true;
      console.log('[DB] permissions.can_authorize column added');
    });
  });
})();
function authorizeSel(alias) { return authorizeCol.present ? alias + '.can_authorize' : '0 AS can_authorize'; }

// Who authorized a trip and when. Kept in its own table - trip_created is on
// the row-size limit and cannot take more columns. One row per trip.
var tripAuthTable = { present: false };
(function initTripAuthorizations() {
  sqldb.query(`CREATE TABLE IF NOT EXISTS trip_authorizations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    c_number VARCHAR(40) NOT NULL,
    trip_id INT DEFAULT NULL,
    authorized_by_id INT DEFAULT NULL,
    authorized_by_name VARCHAR(120) DEFAULT NULL,
    authorized_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_trip_auth_c_number (c_number)
  )`, function (err) {
    if (err) return console.log('[DB] trip_authorizations create:', err.message);
    tripAuthTable.present = true;
  });
})();
// Authorization columns for the trip lists, or nothing while the table is missing.
function tripAuthSelect() {
  return tripAuthTable.present && authorizeCol.present
    ? `, ta.authorized_by_name AS authorized_by_name, ta.authorized_at AS authorized_at,
  ((${tripAuthorizersSql}) > 0) AS auth_required`
    : '';
}
function tripAuthJoin() {
  return tripAuthTable.present ? 'LEFT JOIN trip_authorizations ta ON ta.c_number = t.c_number' : '';
}

// ps.can_approve in a SELECT list, or a constant 0 while the column is missing.
function approveSel(alias) { return approveCol.present ? alias + '.can_approve' : '0 AS can_approve'; }

// Lookup indexes (run once on startup, skipping any already there). Lists and
// reports look up voucher lines, fuel lines, expenses and trips row by row
// (by reference number, fuel entry id, trip id, bus + date). None of those
// columns had an index, so every lookup scanned the whole table and Trips,
// Trip Approvals, Expenses, Groups, Day Book, Trial Balance, Fuel and the
// reports took seconds. Most columns are TEXT, hence the prefix lengths.
(function ensureLookupIndexes() {
  [
    ['mainvoucher_subt', 'idx_mvs_c_number', 'c_number(40)'],
    ['mainvoucher_subt', 'idx_mvs_voucherdate', 'voucherdate(10)'],
    ['mainvoucher_t', 'idx_mvt_c_number', 'c_number(40)'],
    ['expensive_details', 'idx_ed_c_number', 'c_number(40)'],
    ['expensive_details', 'idx_ed_trip_creation_id', 'trip_creation_id(20)'],
    ['trip_created', 'idx_tc_c_number', 'c_number(40)'],
    ['trip_created', 'idx_tc_voucher_number', 'voucher_number'],
    ['trip_created', 'idx_tc_bus_date', 'bus_no(20), trip_date(10)'],
    ['tripexpenses_data', 'idx_te_c_number', 'c_number(40)'],
    ['tripexpenses_data', 'idx_te_trip_creation_id', 'trip_creation_id(20)'],
    ['fuelentry_subt', 'idx_fes_lastinsert_id', 'lastinsert_id(20)'],
    ['fuelentry_subt', 'idx_fes_c_number', 'c_number(40)'],
    ['fuel_entry', 'idx_fe_c_number', 'c_number(40)'],
    ['jobsheet_subt', 'idx_js_c_number', 'c_number(40)'],
    ['laundrybill_subt', 'idx_lb_c_number', 'c_number(40)'],
  ].forEach(function (spec) {
    var table = spec[0], name = spec[1], cols = spec[2];
    var firstCol = cols.split(/[\s(,]/)[0];
    sqldb.query(
      'SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? AND seq_in_index = 1 LIMIT 1',
      [table, firstCol],
      function (err, rows) {
        if (err || (rows && rows.length)) return;
        sqldb.query('ALTER TABLE `' + table + '` ADD INDEX `' + name + '` (' + cols + ')', function (e) {
          if (e) console.error('ensureLookupIndexes ' + table + '.' + firstCol + ':', e.message);
        });
      }
    );
  });
})();

// Garage approval workflow schema migration (runs once on startup)
(function initGarageWorkflow() {
  sqldb.query(`CREATE TABLE IF NOT EXISTS job_approval_stages (
    id INT PRIMARY KEY AUTO_INCREMENT,
    job_card_id INT NOT NULL,
    job_card_number VARCHAR(30),
    stage VARCHAR(50) NOT NULL,
    action VARCHAR(30) NOT NULL,
    action_by_id INT DEFAULT 0,
    action_by_name VARCHAR(255) DEFAULT '',
    action_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    remarks TEXT,
    d_in INT DEFAULT 0
  )`, function (err) { if (err) console.log('[DB] job_approval_stages init:', err.message) });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicle_jobs' AND COLUMN_NAME = 'current_stage'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE vehicle_jobs ADD COLUMN current_stage VARCHAR(50) DEFAULT 'open'`, function (err) {
        if (err) console.log('[DB] current_stage migration:', err.message);
        else console.log('[DB] current_stage column added to vehicle_jobs');
      });
    }
  });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicle_jobs' AND COLUMN_NAME = 'job_date'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE vehicle_jobs ADD COLUMN job_date DATE DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] job_date migration:', err.message);
        else console.log('[DB] job_date column added to vehicle_jobs');
      });
    }
  });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicle_jobs' AND COLUMN_NAME = 'created_by'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE vehicle_jobs ADD COLUMN created_by VARCHAR(255) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] created_by migration:', err.message);
        else console.log('[DB] created_by column added to vehicle_jobs');
      });
    }
  });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicle_jobs' AND COLUMN_NAME = 'finish_remarks'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE vehicle_jobs ADD COLUMN finish_remarks TEXT DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] finish_remarks migration:', err.message);
        else console.log('[DB] finish_remarks column added to vehicle_jobs');
      });
    }
  });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicle_jobs' AND COLUMN_NAME = 'approval_remarks'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE vehicle_jobs ADD COLUMN approval_remarks TEXT DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] approval_remarks migration:', err.message);
        else console.log('[DB] approval_remarks column added to vehicle_jobs');
      });
    }
  });
  // Create parts_price_history table if it doesn't exist
  sqldb.query(`CREATE TABLE IF NOT EXISTS parts_price_history (
    id INT PRIMARY KEY AUTO_INCREMENT,
    part_id INT NOT NULL,
    old_price DECIMAL(10,2) NOT NULL DEFAULT 0,
    new_price DECIMAL(10,2) NOT NULL DEFAULT 0,
    changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] parts_price_history init:', err.message); else console.log('[DB] parts_price_history ready'); });
  // Seed garage workflow sub-modules for the permissions module (id=200,201 to avoid conflicts)
  sqldb.query(`INSERT IGNORE INTO sub_modules (id,title,path,module_id,module_order,d_in) VALUES (200,'Job Approval','/garage/repairtracking',19,5,0)`, function(err){ if(err) console.log('[DB] Job Approval sub_module:', err.message); });
  sqldb.query(`INSERT IGNORE INTO sub_modules (id,title,path,module_id,module_order,d_in) VALUES (201,'Job Completion','/garage/repairtracking',19,6,0)`, function(err){ if(err) console.log('[DB] Job Completion sub_module:', err.message); });
  // Repeat-job traceability columns
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vehicle_jobs' AND COLUMN_NAME='parent_job_card_id'`, function(err, rows){
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE vehicle_jobs ADD COLUMN parent_job_card_id INT DEFAULT NULL, ADD COLUMN parent_job_card_number VARCHAR(30) DEFAULT NULL, ADD COLUMN insertion_type VARCHAR(30) DEFAULT NULL`, function(e){ console.log(e ? '[DB] parent cols err:'+e.message : '[DB] parent_job_card cols added'); });
    }
  });
  // Hire Bus + extended vehicle detail columns
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='busses' AND COLUMN_NAME='bus_category'`, function(err, rows){
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE busses
        ADD COLUMN bus_category VARCHAR(20) DEFAULT 'normal',
        ADD COLUMN luxury_type VARCHAR(20) DEFAULT NULL,
        ADD COLUMN seating_capacity INT DEFAULT NULL,
        ADD COLUMN chassis_make VARCHAR(100) DEFAULT NULL,
        ADD COLUMN body_made VARCHAR(100) DEFAULT NULL,
        ADD COLUMN chassis_model VARCHAR(100) DEFAULT NULL,
        ADD COLUMN mfg_year VARCHAR(10) DEFAULT NULL,
        ADD COLUMN reg_date DATE DEFAULT NULL`, function(e){
        if (e) { console.log('[DB] busses hire-bus cols err:'+e.message); return; }
        console.log('[DB] busses hire-bus cols added');
        sqldb.query(`UPDATE busses SET bus_category='spare' WHERE issparetank=1`, function(e2){ if (e2) console.log('[DB] busses bus_category backfill err:'+e2.message); });
      });
    }
  });
  // Sold Out / Service Out description — service_out_date already existed as a plain
  // form field with no way to say *why*; this backs the new Service Out / Reactivate flow.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='busses' AND COLUMN_NAME='service_out_reason'`, function(err, rows){
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE busses ADD COLUMN service_out_reason VARCHAR(255) DEFAULT NULL`, function(e){
        if (e) { console.log('[DB] busses service_out_reason col err:'+e.message); return; }
        console.log('[DB] busses service_out_reason col added');
      });
    }
  });
  // Seating Capacity master (predefined dropdown values for Add Bus form)
  sqldb.query(`CREATE TABLE IF NOT EXISTS seating_capacities (
    id INT PRIMARY KEY AUTO_INCREMENT,
    capacity INT NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] seating_capacities init:', err.message); else console.log('[DB] seating_capacities ready'); });
  // Chassis Model master (predefined dropdown values for Add Bus form)
  sqldb.query(`CREATE TABLE IF NOT EXISTS chassis_models (
    id INT PRIMARY KEY AUTO_INCREMENT,
    model_name VARCHAR(100) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] chassis_models init:', err.message); else console.log('[DB] chassis_models ready'); });
  // Body Builder master (predefined dropdown values for the Bus master's "Body Made" field) —
  // this master was missing entirely; the field silently reused the vehicle_companies (chassis
  // manufacturer) master instead, which is a different real-world category from who built the body.
  sqldb.query(`CREATE TABLE IF NOT EXISTS body_builders (
    id INT PRIMARY KEY AUTO_INCREMENT,
    builder_name VARCHAR(100) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){
    if (err) { console.log('[DB] body_builders init:', err.message); return; }
    console.log('[DB] body_builders ready');
    sqldb.query(`SELECT COUNT(*) as cnt FROM body_builders`, function(cErr, rows){
      if (!cErr && rows && rows[0].cnt === 0) {
        sqldb.query(`INSERT INTO body_builders (builder_name) VALUES ('MG Veera')`, function(sErr){
          if (sErr) console.log('[DB] body_builders seed err:', sErr.message); else console.log('[DB] body_builders seeded');
        });
      }
    });
  });
  // Luxury Type master (predefined dropdown values for Add Bus form)
  sqldb.query(`CREATE TABLE IF NOT EXISTS luxury_types (
    id INT PRIMARY KEY AUTO_INCREMENT,
    type_name VARCHAR(50) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){
    if (err) { console.log('[DB] luxury_types init:', err.message); return; }
    console.log('[DB] luxury_types ready');
    sqldb.query(`SELECT COUNT(*) as cnt FROM luxury_types`, function(cErr, rows){
      if (!cErr && rows && rows[0].cnt === 0) {
        sqldb.query(`INSERT INTO luxury_types (type_name) VALUES ('AC'), ('Non AC')`, function(sErr){
          if (sErr) console.log('[DB] luxury_types seed err:', sErr.message); else console.log('[DB] luxury_types seeded');
        });
      }
    });
  });
  // Mfg Year master (predefined dropdown values for Add Bus form)
  sqldb.query(`CREATE TABLE IF NOT EXISTS mfg_years (
    id INT PRIMARY KEY AUTO_INCREMENT,
    year_value INT NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){
    if (err) { console.log('[DB] mfg_years init:', err.message); return; }
    console.log('[DB] mfg_years ready');
    sqldb.query(`SELECT COUNT(*) as cnt FROM mfg_years`, function(cErr, rows){
      if (!cErr && rows && rows[0].cnt === 0) {
        var currentYear = new Date().getFullYear();
        var values = [];
        for (var y = currentYear; y >= 1990; y--) values.push(`(${y})`);
        sqldb.query(`INSERT INTO mfg_years (year_value) VALUES ${values.join(',')}`, function(sErr){
          if (sErr) console.log('[DB] mfg_years seed err:', sErr.message); else console.log('[DB] mfg_years seeded');
        });
      }
    });
  });
  // City List master (Service No form: From/To boarding-city dropdowns)
  sqldb.query(`CREATE TABLE IF NOT EXISTS city_list (
    id INT PRIMARY KEY AUTO_INCREMENT,
    city_name VARCHAR(100) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] city_list init:', err.message); else console.log('[DB] city_list ready'); });
  // Boarding Points master (Service No form: start/end boarding point dropdowns)
  sqldb.query(`CREATE TABLE IF NOT EXISTS boarding_points (
    id INT PRIMARY KEY AUTO_INCREMENT,
    point_name VARCHAR(100) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] boarding_points init:', err.message); else console.log('[DB] boarding_points ready'); });
  // Bus Operator master
  sqldb.query(`CREATE TABLE IF NOT EXISTS bus_operators (
    id INT PRIMARY KEY AUTO_INCREMENT,
    operator_name VARCHAR(100) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] bus_operators init:', err.message); else console.log('[DB] bus_operators ready'); });
  // Line Code master (Service No form)
  sqldb.query(`CREATE TABLE IF NOT EXISTS line_codes (
    id INT PRIMARY KEY AUTO_INCREMENT,
    line_code VARCHAR(50) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] line_codes init:', err.message); else console.log('[DB] line_codes ready'); });
  // Route ID master (Service No form)
  sqldb.query(`CREATE TABLE IF NOT EXISTS route_ids (
    id INT PRIMARY KEY AUTO_INCREMENT,
    route_id_name VARCHAR(50) NOT NULL,
    d_in TINYINT DEFAULT 0
  )`, function(err){ if(err) console.log('[DB] route_ids init:', err.message); else console.log('[DB] route_ids ready'); });
  // Service Route (driverone) — Line Code / Route ID / Boarding Point + time columns
  [
    ['line_code', "VARCHAR(50) DEFAULT NULL"],
    ['route_id', "VARCHAR(50) DEFAULT NULL"],
    ['start_boarding_point', "VARCHAR(100) DEFAULT NULL"],
    ['start_boarding_time', "VARCHAR(10) DEFAULT NULL"],
    ['end_boarding_point', "VARCHAR(100) DEFAULT NULL"],
    ['end_boarding_time', "VARCHAR(10) DEFAULT NULL"],
    ['vehicle_type', "VARCHAR(10) DEFAULT 'bus'"],
    ['bus_operator_id', "TEXT DEFAULT NULL"],
    ['bus_operator_name', "TEXT DEFAULT NULL"],
    ['trip_type', "VARCHAR(30) DEFAULT NULL"],
  ].forEach(function (col) {
    var colName = col[0], colDef = col[1];
    sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driverone' AND COLUMN_NAME = '${colName}'`, function (err, rows) {
      if (!err && rows && rows.length === 0) {
        sqldb.query(`ALTER TABLE driverone ADD COLUMN ${colName} ${colDef}`, function (err) {
          if (err) console.log('[DB] driverone.' + colName + ' migration:', err.message);
          else console.log('[DB] driverone.' + colName + ' column added');
        });
      }
    });
  });
  // Trip Created — run status (Running/Halt), separate from the existing `status`
  // column which already means "converted to an expense entry" (see mainModel.js
  // trip_created update calls that set status='1').
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_created' AND COLUMN_NAME = 'trip_run_status'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE trip_created ADD COLUMN trip_run_status VARCHAR(20) DEFAULT 'Running'`, function (err) {
        if (err) console.log('[DB] trip_created.trip_run_status migration:', err.message);
        else console.log('[DB] trip_created.trip_run_status column added');
      });
    }
  });
  // Trip Creation ledger wiring — Paid-To advance / Van hirer receivable vouchers.
  // phone_number on mainmasterssubchildtwo lets a Van hirer's ledger be found again
  // by phone on a repeat booking (temple_name-only dedupe would create a duplicate
  // ledger for the same person spelled differently the second time).
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mainmasterssubchildtwo' AND COLUMN_NAME = 'phone_number'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE mainmasterssubchildtwo ADD COLUMN phone_number VARCHAR(10) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] mainmasterssubchildtwo.phone_number migration:', err.message);
        else console.log('[DB] mainmasterssubchildtwo.phone_number column added');
      });
    }
  });
  // The hire-bus owner's ledger, chosen on the Bus Masters "Hire Bus" form.
  // VARCHAR rather than INT on purpose: updatebusnumber quotes every value into
  // its SET clause, so an unset id arrives as '' and a strict server rejects
  // that for an integer column - the same trap that broke expense filing.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'busses' AND COLUMN_NAME = 'owner_ledger_id'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE busses ADD COLUMN owner_ledger_id VARCHAR(20) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] busses.owner_ledger_id migration:', err.message);
        else console.log('[DB] busses.owner_ledger_id column added');
      });
    }
  });
  // Legacy: Halt Beta started as a per-service-number rate on driverone. It is now
  // one company-wide amount in app_settings (see below) and nothing reads or
  // writes this column any more; the migration stays so older rows keep loading.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driverone' AND COLUMN_NAME = 'halt_beta'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE driverone ADD COLUMN halt_beta VARCHAR(50) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] driverone.halt_beta migration:', err.message);
        else console.log('[DB] driverone.halt_beta column added');
      });
    }
  });
  // Halt Beta is a single company-wide amount, not a per-service-number rate, so
  // it lives in app_settings under the key 'halt_beta' rather than on driverone.
  // Generic key/value table so later one-off settings need no new migration.
  sqldb.query(`CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(100) NOT NULL PRIMARY KEY,
    setting_value VARCHAR(255) DEFAULT NULL,
    updated_by VARCHAR(100) DEFAULT NULL,
    updated_userid VARCHAR(20) DEFAULT NULL,
    u_ts DATETIME DEFAULT NULL
  )`, function (err) {
    if (err) console.log('[DB] app_settings migration:', err.message);
  });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driver_register' AND COLUMN_NAME = 'driver_type'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE driver_register ADD COLUMN driver_type VARCHAR(30) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] driver_register.driver_type migration:', err.message);
        else console.log('[DB] driver_register.driver_type column added');
      });
    }
  });
  // ledger_id links a registered person to the Payables ledger auto-created for
  // them. adddriverMdl/addstaffMdl/addhelperMdl write it, and the edit path uses
  // it to decide between renaming an existing ledger and backfilling a missing
  // one — but nothing ever created the column, so on a database seeded from the
  // production dump those writes fail with "Unknown column" and are swallowed by
  // the ignore-everything callbacks around them. Add it wherever it is absent.
  ['staff_register', 'driver_register', 'helper_register'].forEach(function (tbl) {
    sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'ledger_id'`, [tbl], function (err, rows) {
      if (!err && rows && rows.length === 0) {
        sqldb.query(`ALTER TABLE \`${tbl}\` ADD COLUMN ledger_id INT DEFAULT NULL`, function (err) {
          if (err) console.log('[DB] ' + tbl + '.ledger_id migration:', err.message);
          else console.log('[DB] ' + tbl + '.ledger_id column added');
        });
      }
    });
  });
  // Van trips merged by driver: one trip_created row per driver per day, and
  // the other van services it covers are listed here (kept out of
  // trip_created, which sits at InnoDB's row-size limit).
  sqldb.query(`CREATE TABLE IF NOT EXISTS trip_merged_services (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      trip_date DATE NULL,
      service_no_id VARCHAR(50) NOT NULL,
      service_no VARCHAR(255) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY idx_tms_trip (trip_id),
      KEY idx_tms_date (trip_date)
    )`, function (err) { if (err) console.log('[DB] trip_merged_services migration:', err.message); });
  // Each van service's own Amount as entered on Trip Creation. A merged van
  // trip's booking_amount is the total of these; the creation grid shows each
  // service its own, so one service's amount never shows on the others.
  sqldb.query(`CREATE TABLE IF NOT EXISTS trip_service_amounts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      service_no_id VARCHAR(50) NOT NULL,
      amount DECIMAL(12,2) NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_tsa_trip_service (trip_id, service_no_id)
    )`, function (err) { if (err) console.log('[DB] trip_service_amounts migration:', err.message); });
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_created' AND COLUMN_NAME = 'voucher_number'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE trip_created ADD COLUMN voucher_number VARCHAR(30) DEFAULT NULL, ADD COLUMN hirer_ledger_id INT DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] trip_created.voucher_number/hirer_ledger_id migration:', err.message);
        else console.log('[DB] trip_created.voucher_number/hirer_ledger_id columns added');
      });
    }
  });
  // One-time payables repair (2026-12-04). Two driver payables kept the share
  // of a payment voucher that was deleted while a later voucher also paid the
  // row (fixed in unsettlePayablesRowsMdl). Every statement is guarded on the
  // exact wrong values, so it changes nothing once applied, or on any other DB.
  //   T261125009 Shaik NabiShareef 2050: V261204085 + V261204086 both deleted -> 2050 due
  //   T261127020 Pithani Raju 1600: V261204081 (150) deleted; 083+084 = 1450 paid -> 150 due
  sqldb.query(`
    INSERT INTO payables_payment_history (source_table, source_id, c_number, payment, balance_after, action, created_by_id, created_by_name)
      SELECT 'expensive_details', 3343, 'V261204085', 1600, 2050, 'reversed', '909', 'DSP'
      FROM expensive_details WHERE id = 3343 AND c_number = 'T261125009' AND amount = 2050 AND payment = 1600 AND balance = 450;
    UPDATE expensive_details SET payment = 0, balance = amount, isedited = 0, payablesremarks = NULL
      WHERE id = 3343 AND c_number = 'T261125009' AND amount = 2050 AND payment = 1600 AND balance = 450;
    DELETE FROM payables_settled_links WHERE source_table = 'expensive_details' AND source_id = 3343 AND c_number = 'V261204085';
    INSERT INTO payables_payment_history (source_table, source_id, c_number, payment, balance_after, action, created_by_id, created_by_name)
      SELECT 'expensive_details', 3671, 'V261204081', 150, 150, 'reversed', '909', 'DSP'
      FROM expensive_details WHERE id = 3671 AND c_number = 'T261127020' AND amount = 1600 AND payment = 1600 AND balance = 0;
    UPDATE expensive_details SET payment = 1450, balance = 150, isedited = 1
      WHERE id = 3671 AND c_number = 'T261127020' AND amount = 1600 AND payment = 1600 AND balance = 0;
  `, function (err, r) {
    if (err) return console.log('[DB] payables repair 2026-12-04:', err.message);
    const changed = (r || []).reduce(function (s, x) { return s + ((x && x.affectedRows) || 0); }, 0);
    if (changed) console.log('[DB] payables repair 2026-12-04: ' + changed + ' rows changed');
  });
  // Trip Creation Bus/Van toggle — bulkCreateTripsMdl writes vehicle_type/line_code
  // for every row plus hirer_name/booking_amount for Van rows; these were never
  // added to this auto-migration file when that feature landed.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_created' AND COLUMN_NAME = 'vehicle_type'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE trip_created
        ADD COLUMN vehicle_type VARCHAR(10) DEFAULT 'bus',
        ADD COLUMN line_code VARCHAR(50) DEFAULT NULL,
        ADD COLUMN hirer_name VARCHAR(255) DEFAULT NULL,
        ADD COLUMN booking_amount DECIMAL(12,2) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] trip_created.vehicle_type/line_code/hirer_name/booking_amount migration:', err.message);
        else console.log('[DB] trip_created.vehicle_type/line_code/hirer_name/booking_amount columns added');
      });
    }
  });
  // An opting driver on a van is somebody off the register, so the sheet takes
  // their name (opt_driver1_name) and mobile; the mobile needs a column.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_created' AND COLUMN_NAME = 'opt_driver1_mobile'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE trip_created ADD COLUMN opt_driver1_mobile VARCHAR(15) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] trip_created.opt_driver1_mobile migration:', err.message);
        else console.log('[DB] trip_created.opt_driver1_mobile column added');
      });
    }
  });
  // Opting driver/helper — a separate relief person (own ledger) assignable per
  // Driver1/Driver2/Helper slot on the Daily Trip Sheet, distinct from driverone's
  // route-level optDriver/optHelper *rate* columns. Selecting one is itself the
  // "opting" signal (replaces the old unwired optreg checkbox flag).
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_created' AND COLUMN_NAME = 'opt_driver1_id'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE trip_created
        ADD COLUMN opt_driver1_id INT DEFAULT NULL,
        ADD COLUMN opt_driver1_name VARCHAR(255) DEFAULT NULL,
        ADD COLUMN opt_driver2_id INT DEFAULT NULL,
        ADD COLUMN opt_driver2_name VARCHAR(255) DEFAULT NULL,
        ADD COLUMN opt_helper_id INT DEFAULT NULL,
        ADD COLUMN opt_helper_name VARCHAR(255) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] trip_created.opt_driver1_id/etc migration:', err.message);
        else console.log('[DB] trip_created.opt_driver1_id/etc columns added');
      });
    }
  });
  // Per-person "pay directly" flags ticked on the Trip Creation grid. They decide
  // which "Pay <name>" checkboxes come up already ticked in the Trip Expenses
  // modal — i.e. whose beta goes to their own ledger instead of falling through
  // to Paid To. Only the four roles that have a checkbox at creation time; the
  // opting people are never pre-ticked because that grid has no toggle for them.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_created' AND COLUMN_NAME = 'driver1_paid_direct'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      // trip_created sits exactly on MariaDB's 8126-byte inline row limit — not
      // even one TINYINT can be added until something moves off-page (verified:
      // a single probe column fails with "Row size too large"). optreg/optreg1/
      // optreg2 are the dead legacy per-role "opting" flags, superseded by the
      // opt_driverX_id columns and written as NULL by every current insert, so
      // widening those three to TEXT frees the room without touching a column
      // anything still reads. Runs first, and only inside this one-time guard.
      sqldb.query(`ALTER TABLE trip_created
        MODIFY COLUMN optreg TEXT DEFAULT NULL,
        MODIFY COLUMN optreg1 TEXT DEFAULT NULL,
        MODIFY COLUMN optreg2 TEXT DEFAULT NULL`, function (convErr) {
        if (convErr) console.log('[DB] trip_created.optreg TEXT conversion:', convErr.message);
        sqldb.query(`ALTER TABLE trip_created
          ADD COLUMN driver1_paid_direct TINYINT(1) DEFAULT 0,
          ADD COLUMN driver2_paid_direct TINYINT(1) DEFAULT 0,
          ADD COLUMN helper_paid_direct TINYINT(1) DEFAULT 0,
          ADD COLUMN conductor_paid_direct TINYINT(1) DEFAULT 0`, function (err) {
          if (err) console.log('[DB] trip_created.driverX_paid_direct migration:', err.message);
          else console.log('[DB] trip_created.driverX_paid_direct columns added');
        });
      });
    }
  });
  // Same opting-person columns on tripexpenses_data (denormalized copy carried
  // through at filing time), plus parking_amt — a snapshot of the service's
  // driverone.parkingAmount at the moment the expense was filed, so it survives
  // even if the service route's parking amount changes later.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tripexpenses_data' AND COLUMN_NAME = 'opt_driver1_id'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE tripexpenses_data
        ADD COLUMN opt_driver1_id INT DEFAULT NULL,
        ADD COLUMN opt_driver1_name VARCHAR(255) DEFAULT NULL,
        ADD COLUMN opt_driver2_id INT DEFAULT NULL,
        ADD COLUMN opt_driver2_name VARCHAR(255) DEFAULT NULL,
        ADD COLUMN opt_helper_id INT DEFAULT NULL,
        ADD COLUMN opt_helper_name VARCHAR(255) DEFAULT NULL,
        ADD COLUMN parking_amt DECIMAL(12,2) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] tripexpenses_data.opt_driver1_id/etc/parking_amt migration:', err.message);
        else console.log('[DB] tripexpenses_data.opt_driver1_id/etc/parking_amt columns added');
      });
    }
  });
  // "Bus Operating Driver" and "Salaried Driver" used to be seeded as separate
  // Payables containers. Every driver now files under the single "Drivers"
  // container regardless of how they are paid, so those two are retired here:
  // anything still parked under them is moved to Drivers first (never orphaned),
  // then the empty container is soft-deleted. Idempotent — once they are gone
  // the lookup finds nothing and this does nothing.
  ['Bus Operating Driver', 'Salaried Driver'].forEach(function (label) {
    sqldb.query(`SELECT id FROM mainmasterssubchild WHERE parent_subgroup_id = 5 AND temple_name = ? AND d_in = 0 LIMIT 1`, [label], function (err, rows) {
      if (err || !rows || rows.length === 0) return;
      var staleId = rows[0].id;
      sqldb.query(`SELECT id FROM mainmasterssubchild WHERE parent_subgroup_id = 5 AND temple_name = 'Drivers' AND d_in = 0 LIMIT 1`, function (err, driverRows) {
        if (err || !driverRows || driverRows.length === 0) return; // Drivers seeded below; retry next boot
        var driversId = driverRows[0].id;
        sqldb.query(`UPDATE mainmasterssubchildtwo SET subchildtwo = 'Drivers', subchildtwo_id = ?, parent_subchild_id = ? WHERE d_in = 0 AND (subchildtwo = ? OR subchildtwo_id = ?)`, [driversId, driversId, label, staleId], function (err, res) {
          if (err) return console.log('[DB] ' + label + ' ledger move:', err.message);
          if (res && res.affectedRows) console.log('[DB] moved ' + res.affectedRows + ' ledger(s) from ' + label + ' to Drivers');
          sqldb.query(`UPDATE mainmasterssubchild SET d_in = 1 WHERE id = ?`, [staleId], function (err) {
            if (err) console.log('[DB] ' + label + ' container retire:', err.message);
            else console.log('[DB] ' + label + ' ledger container retired');
          });
        });
      });
    });
  });
  sqldb.query(`SELECT id FROM mainmasterssubchild WHERE parent_subgroup_id = 3 AND temple_name = 'Hirers' AND d_in = 0 LIMIT 1`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`INSERT INTO mainmasterssubchild (parent_subgroup_id, district_id, staticentry, mandal_id, mandal_name, village_id, temple_name, child, level_depth, has_ledgers, can_add_subgroups, is_grp_ledger, d_in) VALUES (3, '1', 'ASSETS', '2', '2) CURRENT ASSETS', 3, 'Hirers', 'b) Receivables', 4, 0, 1, 0, 0)`, function (err) {
        if (err) console.log('[DB] Hirers container seed:', err.message);
        else console.log('[DB] Hirers ledger container seeded');
      });
    }
  });
  // Drivers / Staff / Helpers — the three containers every registered person
  // files under. They predate this app's migration system (they shipped as part
  // of the original seed data), so there was never a startup check ensuring they
  // exist. Confirmed missing on at least one live deployment (Helpers) even
  // though local dev had it, and "Drivers" had no guard at all — so guard all
  // three, and ensurePersonLedger("Drivers"/"Staff"/"Helpers", ...) can never
  // fail with "No container found under Payables" regardless of the DB's history.
  // Trip expense ledgers — the DEBIT side of a filed trip expense. These are the
  // ledgers the old Angular screen posted to (addAutoDebitSalaryAndBeta hardcodes
  // Salaries and Betas), but they live in that app's older database: the dump this
  // deployment was seeded from carries only Diesel and Mechanical Works & Spares
  // under EXPENSES, so the names resolve to nothing here and the Trip Expenses
  // modal reports "Ledger not found".
  //
  // Seeded under their original homes and with their original names — Salaries and
  // Betas under 3) Employee Benefit Expenses, Parking under 2) Operating And Direct
  // Expenses — at level 2, directly under the group, which is how this app stores a
  // ledger added straight to a level-2 node (see the PSRR capital ledger). Matched
  // on a normalised name so an existing "Beta's"/"Salary's" is reused rather than
  // duplicated, which also makes this a no-op on any database that already has them.
  // The full EXPENSES chart of accounts as it stands on the live database (39
  // ledgers). Only Diesel and Mechanical Works & Spares survived into the dump
  // this deployment was seeded from, so the rest are recreated here: without
  // them the Trip Expenses / voucher debit pickers offer a near-empty EXPENSES
  // group and there is nowhere to post a toll, a challan or a repair.
  //
  // `sub` names the level-3 container the ledger sits in (Fuels / Vehicles
  // Maintenance); those rows carry parent_subgroup_id + village_id pointing at
  // it and parent_grp_level 3. Everything else hangs straight off its group at
  // level 2, which is how this app stores a ledger added directly to a level-2
  // node. Matched on a normalised name so an existing "Beta's"/"Salary's" is
  // reused rather than duplicated — a no-op on any database that already has
  // them, including live.
  var EXPENSE_CHART = [
    // 1) Cost Of Materials Consumed
    { name: 'Diesel', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Fuels' },
    { name: 'Engine oil', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Fuels' },
    { name: 'Ad Blue', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Fuels' },
    { name: 'Mechanical Works & Spares', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Automotive Service Bills', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Electrical Works & Spares', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Accidental Repairs', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'AC Works & Spares', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Tyre Maintenance', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Police Challans', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'RTO Challans', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'RTO Check Reports', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Glass Maintenance', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    { name: 'Battery Maintenance', mandalId: 10, mandalName: '1) Cost Of Materials Consumed', sub: 'Vehicles Maintenance' },
    // 2) Operating And Direct Expenses
    { name: 'Parking', mandalId: 11, mandalName: '2) Operating And Direct Expenses', aliases: ['parking'] },
    { name: 'Wheel Alignment', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Laundry Expenses', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Water Cases', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'PC Expenses', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Toll Charges', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Transport & Courier Charges', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Other Expenses', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Room Fresheners', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Free Tickets', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Settlements', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Cleaning Water', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Tickets Shifting & Refund', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Pooja', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Grease', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Office Expenses', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Bike Maintenance', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Pollution Certificate', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Permit Expenses', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'Hire vehicle charges', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    { name: 'New Parking (Ameenpur) Expenses', mandalId: 11, mandalName: '2) Operating And Direct Expenses' },
    // 3) Employee Benefit Expenses
    { name: 'Salaries', mandalId: 12, mandalName: '3) Employee Benefit Expenses', aliases: ['salaries', 'salarys', 'salary'] },
    { name: 'Betas', mandalId: 12, mandalName: '3) Employee Benefit Expenses', aliases: ['betas', 'beta'] },
    { name: 'Conductors Beta', mandalId: 12, mandalName: '3) Employee Benefit Expenses' },
    // 4) Other Expenses
    { name: 'Bank Charges', mandalId: 13, mandalName: '4) Other Expenses' },
  ];
  var normLedgerSql = "REPLACE(REPLACE(REPLACE(LOWER(temple_name), '''', ''), ' ', ''), '-', '')";
  EXPENSE_CHART.forEach(function (led) {
    // Must normalise EXACTLY as normLedgerSql does below (lower-case, then
    // drop apostrophes, spaces and hyphens — nothing else), or a name carrying
    // any other punctuation never matches its existing row and is re-inserted
    // on every boot. 'New Parking (Ameenpur) Expenses' is the one that bites.
    var aliases = led.aliases || [String(led.name).toLowerCase().replace(/['\s-]/g, '')];
    sqldb.query(
      `SELECT id FROM mainmasterssubchildtwo WHERE district_id = '4' AND d_in = 0 AND ${normLedgerSql} IN (?) LIMIT 1`,
      [aliases],
      function (err, rows) {
        if (err || (rows && rows.length)) return;
        var ts = moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
        var insert = function (parentSubgroupId) {
          // A level-3 ledger whose container is missing would render nowhere, so
          // it is skipped rather than filed under the wrong node.
          if (led.sub && !parentSubgroupId) return;
          var lvl = led.sub ? 3 : 2;
          var child = led.sub || '';
          var subchildtwo = led.sub || led.mandalName;
          sqldb.query(`INSERT INTO mainmasterssubchildtwo
            (parent_subgroup_id, parent_subchild_id, ledger_type, created_at, updated_at, district_id, staticname,
             mandal_id, mandal_name, village_id, temple_name, entry_by, d_in, child, i_ts, subchildtwo,
             subchildtwo_id, parent_grp_level)
            VALUES (?, NULL, 'inherited', ?, ?, '4', 'EXPENSES', ?, ?, ?, ?, 'system', 0, ?, ?, ?, NULL, ?)`,
            [parentSubgroupId, ts, ts, String(led.mandalId), led.mandalName, parentSubgroupId,
             led.name, child, ts, subchildtwo, lvl],
            function (err) {
              if (err) console.log('[DB] expense ledger "' + led.name + '" seed:', err.message);
              else console.log('[DB] expense ledger seeded: ' + led.name);
            });
        };
        if (!led.sub) return insert(null);
        // Resolve the container by NAME, not id — subgroup ids differ per database.
        sqldb.query(
          `SELECT id FROM mainmasterssubgroup WHERE d_in = 0 AND district_id = 4 AND LOWER(village_name) = ? LIMIT 1`,
          [String(led.sub).toLowerCase()],
          function (err2, subRows) {
            if (err2) return console.log('[DB] expense ledger "' + led.name + '" container lookup:', err2.message);
            insert(subRows && subRows.length ? subRows[0].id : null);
          });
      });
  });
  // Opting ledgers: one per crew role, the payee for a trip seat covered by
  // someone who isn't on the driver / helper / staff register (Trip Creation's
  // "Opting Driver" / "Opting Helper" / "Opting Conductor" options). Such a
  // person has no ledger of their own, so Trip Expenses credits the one for
  // their role instead - split per role so driver and helper opting spend stay
  // separately visible. Each files under the container of the register its role
  // draws from - Opting Driver under Drivers, Opting Helper under Helpers, Opting
  // Conductor under Staff - not under a container of its own, so a Payables
  // report shows all driver spend together. Ensured right after the container,
  // in the same callback, so a fresh database gets both on the first boot
  // rather than the ledger only on the second.
  var OPTING_LEDGERS = { Drivers: 'Opting Driver', Helpers: 'Opting Helper', Staff: 'Opting Conductor' };
  var ensureOptingLedger = function (label) {
    var ledgerName = OPTING_LEDGERS[label];
    if (!ledgerName) return;
    sqldb.query(`SELECT id FROM mainmasterssubchildtwo WHERE LOWER(temple_name) = ? AND d_in = 0 LIMIT 1`,
      [ledgerName.toLowerCase()], function (err, ledRows) {
        if (err || (ledRows && ledRows.length)) return;
        module.exports.ensurePersonLedger(label, ledgerName, null, 'system', function (err) {
          if (err) console.log('[DB] ' + ledgerName + ' ledger seed:', err.message);
          else console.log('[DB] ' + ledgerName + ' payables ledger seeded under ' + label);
        });
      });
  };
  // 'Hire Vehicles' is the hire-bus group: the owners we hire vehicles from, and
  // therefore owe. It predates this app on the live database (it already holds
  // real owner ledgers), so it is guarded rather than assumed.
  ['Drivers', 'Staff', 'Helpers', 'Hire Vehicles'].forEach(function (label) {
    sqldb.query(`SELECT id FROM mainmasterssubchild WHERE parent_subgroup_id = 5 AND temple_name = ? AND d_in = 0 LIMIT 1`, [label], function (err, rows) {
      if (err) return;
      if (rows && rows.length) return ensureOptingLedger(label);
      sqldb.query(`INSERT INTO mainmasterssubchild (parent_subgroup_id, district_id, staticentry, mandal_id, mandal_name, village_id, temple_name, child, level_depth, has_ledgers, can_add_subgroups, is_grp_ledger, d_in) VALUES (5, '2', 'EQUITIES AND LIABILITIES', '5', '3) CURRENT LIABILITIES', 5, ?, 'Payables', 4, 0, 1, 0, 0)`, [label], function (err) {
        if (err) return console.log('[DB] ' + label + ' container seed:', err.message);
        console.log('[DB] ' + label + ' ledger container seeded');
        ensureOptingLedger(label);
      });
    });
  });
  // The Opting ledgers were first seeded under a Payables container of their
  // own, "Opting". They now file with the register their role draws from (see
  // OPTING_LEDGERS above), so anything still under that container is moved out -
  // the named ledgers to their role's container, then whatever is left (a bare
  // "Opting" ledger from before the per-role split) to Drivers, never orphaned -
  // and the empty container is retired. The ledgers keep their ids, so vouchers
  // already posted against them are untouched; only the group they file under
  // changes, and the group columns copied onto those voucher rows are brought in
  // line so group-wise reports agree with the ledger master. Steps run one after
  // another because the catch-all must see only what the named moves left
  // behind. Idempotent: once the container is gone the lookup finds nothing.
  sqldb.query(`SELECT id FROM mainmasterssubchild WHERE parent_subgroup_id = 5 AND temple_name = 'Opting' AND d_in = 0 LIMIT 1`, function (err, rows) {
    if (err || !rows || rows.length === 0) return;
    var optingId = rows[0].id;
    sqldb.query(`SELECT id, temple_name FROM mainmasterssubchild WHERE parent_subgroup_id = 5 AND temple_name IN ('Drivers', 'Helpers', 'Staff') AND d_in = 0`, function (err, targetRows) {
      if (err || !targetRows || targetRows.length < 3) return; // containers seeded above; retry next boot
      var targetId = {};
      targetRows.forEach(function (r) { targetId[r.temple_name] = r.id; });
      var steps = Object.keys(OPTING_LEDGERS).map(function (label) {
        return { label: label, extra: ' AND LOWER(temple_name) = ?', args: [OPTING_LEDGERS[label].toLowerCase()] };
      }).concat([{ label: 'Drivers', extra: '', args: [] }]);
      var moved = 0;
      var next = function (i) {
        if (i >= steps.length) {
          return sqldb.query(`UPDATE mainmasterssubchild SET d_in = 1 WHERE id = ?`, [optingId], function (err) {
            if (err) return console.log('[DB] Opting container retire:', err.message);
            console.log('[DB] Opting ledger container retired' + (moved ? ' after moving ' + moved + ' ledger(s)' : ''));
          });
        }
        var s = steps[i];
        var toId = targetId[s.label];
        sqldb.query('SELECT id FROM mainmasterssubchildtwo WHERE d_in = 0 AND (subchildtwo_id = ? OR parent_subchild_id = ?)' + s.extra,
          [optingId, optingId].concat(s.args), function (err, ledRows) {
            if (err) return console.log('[DB] Opting ledger lookup:', err.message);
            if (!ledRows || !ledRows.length) return next(i + 1);
            var ids = ledRows.map(function (r) { return r.id; });
            sqldb.query('UPDATE mainmasterssubchildtwo SET subchildtwo = ?, subchildtwo_id = ?, parent_subchild_id = ? WHERE id IN (?)',
              [s.label, toId, toId, ids], function (err, res) {
                if (err) return console.log('[DB] Opting ledger move to ' + s.label + ':', err.message);
                moved += (res && res.affectedRows) || 0;
                console.log('[DB] moved ' + ids.length + ' ledger(s) from Opting to ' + s.label);
                sqldb.query('UPDATE expensive_details SET subchildtwo = ?, subchildtwo_id = ?, parent_subchild_id = ? WHERE ledger_id IN (?)',
                  [s.label, toId, toId, ids], function (err) {
                    if (err) console.log('[DB] Opting voucher rows retag to ' + s.label + ':', err.message);
                    next(i + 1);
                  });
              });
          });
      };
      next(0);
    });
  });
  // Opting seats used to be stored as the bare name "Opting" on every role. Each
  // role now has its own name and its own ledger, and Trip Expenses resolves that
  // ledger from the stored name, so rename the old rows to their role's name.
  // Guarded on an empty person id: that is what makes a seat opting rather than a
  // real crew member who happens to be called Opting. Runs every boot but matches
  // nothing once done.
  [
    { tbl: 'trip_created', col: 'driver1_name', id: 'driver1_id', to: 'Opting Driver' },
    { tbl: 'trip_created', col: 'driver2_name', id: 'driver2_id', to: 'Opting Driver' },
    { tbl: 'trip_created', col: 'helper_name', id: 'helper_id', to: 'Opting Helper' },
    { tbl: 'trip_created', col: 'conductor_name', id: 'conductor_id', to: 'Opting Conductor' },
    { tbl: 'tripexpenses_data', col: 'driver1_name', id: 'driver1_id', to: 'Opting Driver' },
    { tbl: 'tripexpenses_data', col: 'driver2_name', id: 'driver2_id', to: 'Opting Driver' },
    { tbl: 'tripexpenses_data', col: 'helper_name', id: 'helper_id', to: 'Opting Helper' },
    { tbl: 'tripexpenses_data', col: 'conductor_name', id: 'conductor_id', to: 'Opting Conductor' },
  ].forEach(function (m) {
    sqldb.query(
      'UPDATE `' + m.tbl + '` SET `' + m.col + '` = ? WHERE TRIM(LOWER(`' + m.col + '`)) = \'opting\' ' +
      'AND (`' + m.id + '` IS NULL OR `' + m.id + '` = 0 OR `' + m.id + '` = \'\')',
      [m.to],
      function (err, res) {
        if (err) return console.log('[DB] ' + m.tbl + '.' + m.col + ' opting rename:', err.message);
        if (res && res.affectedRows) console.log('[DB] ' + m.tbl + '.' + m.col + ': renamed ' + res.affectedRows + ' row(s) to ' + m.to);
      });
  });
  // A vehicle registered twice - the hire form let a number be added again -
  // shows twice in every dropdown and list. Of the live rows sharing a number
  // the one to keep is the one with a vehicle type (the later, corrected
  // entry), else the newest; the rest are retired. Adding a number that is
  // already live is refused now, so this matches nothing once it has run.
  sqldb.query(`SELECT id, bus_no, vehicle_type FROM busses WHERE d_in = 0 AND bus_no IS NOT NULL AND bus_no <> '' ORDER BY id`, function (err, rows) {
    if (err || !rows) return;
    var groups = {};
    rows.forEach(function (r) {
      var key = String(r.bus_no).replace(/\s+/g, '').toUpperCase();
      (groups[key] = groups[key] || []).push(r);
    });
    var retire = [];
    Object.keys(groups).forEach(function (key) {
      var list = groups[key];
      if (list.length < 2) return;
      var typed = list.filter(function (r) { return String(r.vehicle_type || '').trim(); });
      var keep = (typed.length ? typed : list).reduce(function (a, b) { return b.id > a.id ? b : a; });
      list.forEach(function (r) { if (r.id !== keep.id) retire.push(r.id); });
    });
    if (!retire.length) return;
    sqldb.query(`UPDATE busses SET d_in = 1 WHERE id IN (?)`, [retire], function (err2, res) {
      if (err2) return console.log('[DB] duplicate vehicle retire:', err2.message);
      console.log('[DB] retired ' + ((res && res.affectedRows) || 0) + ' duplicate vehicle row(s): ids ' + retire.join(', '));
    });
  });
  // busses.vehicle_type is what separates a bus from a van everywhere in the app
  // (Trip Creation lists only vans on the Van tab, only buses on the Bus tab), and
  // the Bus Masters form picks that value out of the vehicle_types master. If that
  // master holds only body styles - Sleeper, Volvo, Mini Bus - there is no way to
  // register a van at all, so make sure both kinds are always offered.
  // Matched on the word, not the exact name: a master that already offers
  // "PICKUP VAN" has a van type, and adding a bare "VAN" beside it would only
  // give the form two ways of saying the same thing.
  ['BUS', 'VAN'].forEach(function (kind) {
    sqldb.query(`SELECT id FROM vehicle_types WHERE d_in = 0 AND UPPER(type_name) REGEXP ? LIMIT 1`, ['\\b' + kind + '\\b'], function (err, rows) {
      if (err || (rows && rows.length)) return;
      sqldb.query(`INSERT INTO vehicle_types (type_name, d_in, i_ts) VALUES (?, 0, NOW())`, [kind], function (err2) {
        if (err2) console.log('[DB] vehicle_types ' + kind + ' seed:', err2.message);
        else console.log('[DB] vehicle_types ' + kind + ' seeded');
      });
    });
  });
  // Trip reference on a voucher, so a trip-sourced voucher can show which trip
  // it came from the same way job_card_number/battery_code/tyre_code already do
  // for their modules — rather than being buried in the description text.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mainvoucher_t' AND COLUMN_NAME = 'trip_c_number'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE mainvoucher_t ADD COLUMN trip_c_number VARCHAR(50) DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] mainvoucher_t.trip_c_number migration:', err.message);
        else console.log('[DB] mainvoucher_t.trip_c_number column added');
      });
    }
  });
  // Backfill runs on every boot rather than only alongside the ALTER: it is
  // idempotent (only touches rows still NULL) and older trip vouchers arrive
  // by two different routes. Pass 1 uses trip_created's own voucher_number
  // link; pass 2 covers the vouchers that predate that link being written,
  // whose trip number survives only in the "[Trip: TRIPnnn]" description tag.
  sqldb.query(`UPDATE mainvoucher_t mv JOIN trip_created t ON t.voucher_number = mv.c_number AND t.d_in = 0
    SET mv.trip_c_number = t.c_number WHERE mv.trip_c_number IS NULL`, function (bfErr, res) {
    if (bfErr) return console.log('[DB] trip_c_number backfill (link):', bfErr.message);
    if (res && res.affectedRows) console.log('[DB] trip_c_number backfilled from link on ' + res.affectedRows + ' voucher(s)');
    sqldb.query(`UPDATE mainvoucher_t SET trip_c_number = TRIM(SUBSTRING_INDEX(SUBSTRING_INDEX(description, '[Trip: ', -1), ']', 1))
      WHERE trip_c_number IS NULL AND source_type = 'trip' AND description LIKE '%[Trip: %]%'`, function (dErr, dRes) {
      if (dErr) console.log('[DB] trip_c_number backfill (description):', dErr.message);
      else if (dRes && dRes.affectedRows) console.log('[DB] trip_c_number backfilled from description on ' + dRes.affectedRows + ' voucher(s)');
    });
  });
  // Seniority rank on the Designation master (staff_types) — lower number sorts
  // higher (1 = most senior). NULL for existing rows until someone sets it.
  sqldb.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staff_types' AND COLUMN_NAME = 'level'`, function (err, rows) {
    if (!err && rows && rows.length === 0) {
      sqldb.query(`ALTER TABLE staff_types ADD COLUMN level INT DEFAULT NULL`, function (err) {
        if (err) console.log('[DB] staff_types.level migration:', err.message);
        else console.log('[DB] staff_types.level column added');
      });
    }
  });

})();

// A number can be on several inactive users but only one active user, who comes first.
exports.check_user_mobilenoMdl = function (data, callback) {
  var cntxtDtls = "in check_user_mobilenoMdl";
  var m = [data.number];
  var QRY_TO_EXEC = `select * from users  where d_in = '0' and number =? order by is_active desc, id desc; `;
  //console.log()QRY_TO_EXEC, 10)
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.checkUserExistMdl = function (number, callback) {
  var cntxtDtls = "in checkUserExistMdl";
  var m = [number[0], number[1]];
  var QRY_TO_EXEC = ` SELECT u.id,u.name,u.role_type,u.department_id,u.department_name,u.is_active,ur.role_id,ar.name AS role_name from users u LEFT JOIN app_user_roles ur ON ur.user_id=u.id LEFT JOIN app_roles ar ON ar.id=ur.role_id where u.number =? and u.password = ? and u.d_in=0 order by u.is_active desc, u.id desc;`;

  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getUserDataMdl = function (user_id, callback) {
  var cntxtDtls = "in getUserDataMdl";
  var m = [user_id, user_id];
  var effective = `(SELECT p.user_id,p.module_id,p.sub_module_id,p.can_add,p.can_edit,p.can_delete,p.can_view,p.can_approve,p.can_authorize FROM permissions p WHERE p.d_in=0 AND NOT EXISTS (SELECT 1 FROM app_user_roles ur WHERE ur.user_id=p.user_id) AND NOT EXISTS (SELECT 1 FROM app_user_permission_overrides ov WHERE ov.user_id=p.user_id AND ov.sub_module_id=p.sub_module_id) UNION ALL SELECT ur.user_id,rp.module_id,rp.sub_module_id,rp.can_add,rp.can_edit,rp.can_delete,rp.can_view,rp.can_approve,CASE WHEN ur.role_id IN (1,2) THEN 0 ELSE rp.can_authorize END AS can_authorize FROM app_user_roles ur JOIN app_role_permissions rp ON rp.role_id=ur.role_id WHERE NOT EXISTS (SELECT 1 FROM app_user_permission_overrides ov WHERE ov.user_id=ur.user_id AND ov.sub_module_id=rp.sub_module_id) UNION ALL SELECT ov.user_id,ov.module_id,ov.sub_module_id,ov.can_add,ov.can_edit,ov.can_delete,ov.can_view,ov.can_approve,ov.can_authorize FROM app_user_permission_overrides ov)`;
  var QRY_TO_EXEC = `SELECT mm.* from main_modules as mm join ${effective} as ps on mm.id=ps.module_id where ps.user_id =? and ps.can_view=1 and mm.d_in=0 group by ps.module_id;
	SELECT sm.*, ps.can_view, ps.can_add, ps.can_edit, ps.can_delete, ${approveSel('ps')}, ${authorizeSel('ps')} from sub_modules as sm join ${effective} as ps on sm.id=ps.sub_module_id where ps.user_id =? and ps.can_view=1 and sm.d_in=0 order by module_order;
	`;

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.get_user_moduleslist = function (reqdata, callback) {
  var cntxtDtls = "in get_user_moduleslist";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var QRY_TO_EXEC = "";
  var m = [reqdata.user_id];
  if (reqdata.role_type == 0 || reqdata.role_type == 1) {
    QRY_TO_EXEC = `SELECT sm.id,sm.module_id,m.title as module_nm,sm.path,sm.icon,sm.title,sm.id,m.icon,sm.d_in,sm.module_order,"false" as check_sub_menu FROM main_modules as m JOIN sub_modules as sm ON sm.module_id=m.id WHERE sm.d_in=0 and m.d_in=0;`;
  } else {
    QRY_TO_EXEC = `SELECT p.user_id,sm.id,sm.module_id,m.title as module_nm,sm.path,sm.icon,sm.title,sm.id,m.icon,p.d_in,sm.module_order,"false" as check_sub_menu FROM permissions as p JOIN main_modules as m ON m.id=p.module_id JOIN sub_modules as sm ON sm.id=p.sub_module_id WHERE p.user_id=? and sm.d_in=0 and m.d_in=0;`;
  }

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.houseimageeditMdl = function (imageupload1, img_ind1, callback) {
  var cntxtDtls = "in houseimageeditMdl";
  var m = [imageupload1, img_ind1.imgid];
  var QRY_TO_EXEC = `UPDATE ${img_ind1.tablenm} SET ${img_ind1.column_name} = ? WHERE id=?`;

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getusermainmodulesMdl = function (reqdata, callback) {
  var cntxtDtls = "in getusermainmodulesMdl";
  var m = [reqdata.user_id];
  var QRY_TO_EXEC = `SELECT m.id as module_id,m.title as module_nm,m.icon as main_icon,sm.*,m.order_by,p.can_add,p.can_edit,p.can_delete,p.can_view,${approveSel('p')},${authorizeSel('p')} FROM permissions as p 
JOIN sub_modules as sm ON p.sub_module_id=sm.id
JOIN main_modules as m ON m.id=p.module_id
WHERE p.user_id=? AND p.d_in=0 AND sm.d_in=0 and m.d_in=0 order by m.order_by,sm.module_order asc;`;

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addUsers2Mdl = function (user, imageuploadlao, callback) {
  var cntxtDtls = "in addUsers2Mdl";
  var raw = {
    name: user.name,
    password: user.password,
    number: user.number,
    entry_by: user.entry_by,
    role_type: user.role_type,
    department_id: user.department_id,
    department_name: user.department_name,
    designation: user.designation_name,
    email: user.mail || user.email,
    section_title_id: user.section_id,
    section_title: user.section_name,
    d_in: user.d_in !== undefined ? user.d_in : 0,
  };
  // Strip undefined so column DEFAULT values apply instead of forcing NULL
  var dta = Object.fromEntries(Object.entries(raw).filter(([_, v]) => v !== undefined && v !== null || v === 0));
  var QRY_TO_EXEC = `insert into users set ?;`;
  //console.log()QRY_TO_EXEC);

  // execupdateQuery hands back the real error, needed to spot a duplicate number.
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      [dta],
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.postusermenulistMdl = async function (data, usr_id, callback) {
  try {
    var cntxtDtls = "in postusermenulistMdl";
    var m = [usr_id];
    var QRY_TO_EXEC2 = `DELETE FROM permissions WHERE user_id = ?;`;

    // Delete existing permissions first
    await new Promise((resolve, reject) => {
      dbutil.execupdateQuery(
        sqldb,
        QRY_TO_EXEC2,
        m,
        cntxtDtls,
        function (err, results1) {
          if (err) reject(err);
          else resolve(results1);
        }
      );
    });

    // Insert all rows in parallel using Promise.all
    var QRY_TO_EXEC = `
      INSERT INTO permissions 
      (user_id, module_id, sub_module_id, entry_by, can_add, can_edit, can_view, can_delete${approveCol.present ? ', can_approve' : ''}${authorizeCol.present ? ', can_authorize' : ''})
      VALUES (?)
    `;

    const insertPromises = data.map((item) => {
      return new Promise((resolve, reject) => {
        dbutil.sqlinjection(
          sqldb,
          QRY_TO_EXEC,
          item.slice(0, 8).concat(approveCol.present ? [item[8]] : [], authorizeCol.present ? [item[9] ? 1 : 0] : []),
          cntxtDtls,
          function (err, results) {
            if (err) reject(err);
            else resolve(results);
          }
        );
      });
    });

    // Wait for all inserts to complete
    const resultsArray = await Promise.all(insertPromises);

    // Call callback once with success (you can send resultsArray if needed)
    callback(null, resultsArray);
  } catch (error) {
    callback(error);
  }
};

exports.geteditusermoduleslistMdl = function (reqdata, callback) {
  console.log(reqdata, 164);

  var cntxtDtls = "in geteditusermoduleslistMdl";

  if (reqdata.role_type == 0 || reqdata.role_type == 1) {
    console.log("role 1 ");
    var QRY_TO_EXEC = `SELECT FALSE as check_sub_menu, sm.id,sm.module_id,m.title as module_nm,sm.path,sm.icon,sm.title,sm.id,m.icon,sm.d_in,
            module_order FROM main_modules as m 
            JOIN sub_modules as sm ON m.id=sm.module_id
            WHERE m.d_in=0 and sm.d_in=0 ORDER BY m.order_by,sm.module_order;SELECT * FROM permissions WHERE user_id=${Number(reqdata.user_id) || 0};`;
  } else {
    console.log("role2");
    var QRY_TO_EXEC = `SELECT FALSE as check_sub_menu, user_id,sm.id,sm.module_id,m.title as module_nm,sm.path,sm.icon,sm.title,sm.id,m.icon,p.d_in,
            module_order FROM permissions as p 
            JOIN main_modules as m ON m.id=p.module_id
            JOIN sub_modules as sm ON sm.id=p.sub_module_id
            WHERE p.user_id=${Number(reqdata.entry_by) || 0} and p.d_in=0 and m.d_in=0 and sm.d_in=0;SELECT * FROM permissions WHERE user_id=${Number(reqdata.user_id) || 0};`;
  }

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// orginal
exports.getusermoduleslistMdl = function (reqdata, callback) {
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var cntxtDtls = "in getusermoduleslistMdl";

  if (reqdata.role_type == 0 || reqdata.role_type == 1) {
    var QRY_TO_EXEC = `SELECT 
    p.user_id,
    p.entry_by,
    l.id,
    l.name,
    l.number,
    l.department_name,
    l.designation,
    l.section_title,
    l.section_title_id,
    l.department_id,
    l.profile_image,
    l.email,
    GROUP_CONCAT(DISTINCT m.title) AS module_nm,
    COUNT(DISTINCT m.title) as mcnt,
    GROUP_CONCAT(DISTINCT sm.title) AS sub_menu
FROM permissions as p 
JOIN sub_modules AS sm ON p.sub_module_id = sm.id 
JOIN main_modules AS m ON p.module_id = m.id 
JOIN users as l ON l.id = p.user_id 
WHERE p.d_in=0 AND l.d_in=0 AND m.d_in=0 AND sm.d_in=0 
GROUP BY 
    p.user_id,
    p.entry_by,
    l.id,
    l.name,
    l.number,
    l.department_name,
    l.designation,
    l.section_title,
    l.section_title_id,
    l.department_id,
    l.profile_image,
    l.email
ORDER BY mcnt, l.id;
`;
  } else {
    if (reqdata.role_type == 2) {
      var entry_by = ` AND p.entry_by=${reqdata.entry_by}`;
    } else {
      var entry_by = ``;
    }
    var QRY_TO_EXEC = `SELECT p.entry_by,l.id,name,l.number,l.department_name,l.designation,l.section_title,l.section_title_id,l.department_id,l.profile_image,l.email,GROUP_CONCAT(DISTINCT m.title) AS module_nm, COUNT(m.title) as mcnt, GROUP_CONCAT(sm.title) AS sub_menu 
    FROM permissions as p 
    JOIN sub_modules AS sm ON p.sub_module_id = sm.id 
    JOIN main_modules AS m ON p.module_id = m.id 
    JOIN users as l ON l.id = p.user_id 
    where p.d_in=0 and l.d_in=0 and m.d_in=0 and sm.d_in=0 AND l.role_type!=0 ${entry_by}
    GROUP BY p.user_id ORDER BY mcnt,l.id;`;
  }


  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};



exports.helpdeskcount = function (data, callback) {
  var cntxtDtls = "in helpdeskcount";
  var QRY_TO_EXEC = `SELECT  (select count(*) from help_desk where d_in='0') as total,
	(select count(*) from help_desk where status = '1'  and d_in='0') as pending,
	(select count(*) from help_desk where status = '2'  and d_in='0') as resolved;`;

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.problemdone = function (data, callback) {
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var cntxtDtls = "in problemdone";
  var id = parseInt(data.id) || 0;
  if (!id) { callback(new Error('A ticket id is required'), null); return; }
  // The Resolve form is called "Resolved By", and the two frontends disagree on
  // the key: the Angular app renames it to done_by before posting, the React app
  // sends solved_by straight through. Reading only done_by meant every React
  // resolution stored the literal string "undefined" as who resolved it. Accept
  // both. The columns are misspelled in the schema (resloved_*), so they can only
  // be reached under those exact names.
  var resolvedBy = data.done_by != null ? data.done_by : data.solved_by;
  var QRY_TO_EXEC = ` update help_desk set resloved_by = ?, status = ?, resloved_date = ?${helpDeskRemarks.present ? ', remarks = ?' : ''} where id = ? ; `;
  var m = [String(resolvedBy == null ? '' : resolvedBy), String(data.status || ''), date]
    .concat(helpDeskRemarks.present ? [String(data.remarks || '')] : [])
    .concat([id]);
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, results) {
      if (err) { callback(err, results); return; }
      if (results && results.affectedRows === 0) {
        callback(new Error('No help desk ticket with id ' + id), results);
        return;
      }
      callback(null, results);
    });
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submithelpdata = function (data, callback) {
  var cntxtDtls = "in submithelpdata";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    module_name: data.module,
    sub_module: data.submodule,
    priority: data.priority,
    issue_description: data.issue,
    status: "1",
    entry_by: data.entry_by,
    i_ts: date,
  };
  var QRY_TO_EXEC = `insert into help_desk SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getdata = function (data, callback) {
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var cntxtDtls = "in getdata";
  var QRY_TO_EXEC = `SELECT * , (select name from users where id='${data.entry_by}') as user_name from help_desk where d_in=0 `;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getAllUsersMdl = function (callback) {
  var cntxtDtls = "in getAllUsersMdl";
  var QRY_TO_EXEC = `SELECT u.id, u.name, u.number, u.email, u.role_type, u.department_id, u.department_name, u.designation, u.d_in, u.is_active, u.i_ts, ur.role_id, ar.name AS role_name FROM users u LEFT JOIN app_user_roles ur ON ur.user_id=u.id LEFT JOIN app_roles ar ON ar.id=ur.role_id WHERE u.d_in=0 ORDER BY u.id DESC;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getActiveUserMdl = function (id, callback) {
  var cntxtDtls = "in getActiveUserMdl";
  var QRY_TO_EXEC = `SELECT u.id, u.name, u.number, u.role_type, u.department_id, u.department_name, ur.role_id, ar.name AS role_name FROM users u LEFT JOIN app_user_roles ur ON ur.user_id=u.id LEFT JOIN app_roles ar ON ar.id=ur.role_id WHERE u.id = ? AND u.d_in = 0 AND u.is_active = 1;`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [id], cntxtDtls, function (err, results) {
    callback(err, results);
  });
};

exports.setUserActiveMdl = function (id, isActive, callback) {
  var cntxtDtls = "in setUserActiveMdl";
  var QRY_TO_EXEC = `update users set is_active = ? where id = ? and d_in = 0;`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [isActive, id], cntxtDtls, function (err, results) {
    callback(err, results);
  });
};

// Another active user holding this number. Only an active user claims a number,
// so nothing is returned when user `id` is inactive.
exports.checkUserMobileOtherMdl = function (number, id, callback) {
  var cntxtDtls = "in checkUserMobileOtherMdl";
  var QRY_TO_EXEC = `select o.id from users o join users me on me.id = ? and me.is_active = 1 where o.d_in = 0 and o.is_active = 1 and o.number = ? and o.id <> me.id;`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [id, number], cntxtDtls, function (err, results) {
    callback(err, results);
  });
};

// Another active user already holding the number of user `id` (checked before reactivating).
exports.checkUserCanActivateMdl = function (id, callback) {
  var cntxtDtls = "in checkUserCanActivateMdl";
  var QRY_TO_EXEC = `select o.id from users o join users me on me.id = ? and o.number = me.number where o.d_in = 0 and o.is_active = 1 and o.id <> me.id;`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [id], cntxtDtls, function (err, results) {
    callback(err, results);
  });
};

// Password is only touched when a new one was typed.
exports.updateUserMdl = function (u, callback) {
  var cntxtDtls = "in updateUserMdl";
  var dta = {
    name: u.name,
    number: u.number,
    email: u.email || "",
    role_type: u.role_type,
    department_id: u.department_id,
    department_name: u.department_name,
    designation: u.department_name,
  };
  var pwd = u.password == null ? "" : String(u.password);
  if (pwd.trim()) dta.password = pwd;
  var QRY_TO_EXEC = `update users set ? where id = ? and d_in = 0;`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [dta, u.id], cntxtDtls, function (err, results) {
    callback(err, results);
  });
};

exports.deleteUsersMdl = function (id, callback) {
  var cntxtDtls = "in deleteUsersMdl";
  var QRY_TO_EXEC = `update users set d_in = 1 where id = ?;`;

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      [id],
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

//analysis

exports.getdepartmentDataMdl = function (callback) {
  var cntxtDtls = "in getdepartmentDataMdl";
  var QRY_TO_EXEC = `SELECT * from usersdrodown where d_in=0  order by id desc`;
  //console.log()QRY_TO_EXEC, 304);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
// The live vehicle already registered under this number, if any. Compared
// with spaces removed and case ignored, so "TS 07 UH 5238" and "ts07uh5238"
// are the same vehicle.
exports.findLiveBusByNumberMdl = function (busno, callback, exceptId) {
  var key = String(busno || '').replace(/\s+/g, '').toUpperCase();
  if (!key) return callback(null, null);
  // `exceptId` is the row being edited - a vehicle keeping its own number is
  // not a duplicate of itself. Without it an Edit that saved the number
  // unchanged would be refused as already registered.
  var sql = `SELECT id, bus_no, bus_category, vehicle_type FROM busses WHERE d_in = 0 AND UPPER(REPLACE(bus_no, ' ', '')) = ?`;
  var params = [key];
  if (exceptId != null && exceptId !== '') { sql += ' AND id <> ?'; params.push(exceptId); }
  sqldb.query(sql + ' LIMIT 1', params, function (err, rows) {
    if (err) return callback(err, null);
    callback(null, rows && rows.length ? rows[0] : null);
  });
};

exports.addNewbusnumMdl = function (data, callback) {
  console.log(data, 316);
  var cntxtDtls = "in addNewbusnumMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    bus_no: data.busno,
    engine_no: data.engineno,
    chassis_no: data.chassisno,
    insurance_validity: data.insurancevalidity,
    pollution_validity: data.pollutionvalidity,
    base_point_validity: data.basepointvalidity,
    date_of_purchase: data.dateofpurchase,
    atp_validity: data.atpvalidity,
    atp_authentication_validity: data.atpauthenticationvalidity,
    fc_validity: data.fcvalidity,
    home_tax_validity: data.hometaxvalidity,
    service_out_date: data.serviceoutdate,
    remarks: data.remarks,
    user_id: data.userid,
    usr_nm: data.usrnm,
    i_ts: date,
    odometer: data.odometer,
    ownername: data.ownername,
    vehicle_type: data.vehicletype,
    company: data.company,
    issparetank: data.issparetank || 0,
    bus_category: data.buscategory || 'normal',
    luxury_type: data.luxurytype || null,
    seating_capacity: data.seatingcapacity || null,
    chassis_make: data.chassismake || null,
    body_made: data.bodymade || null,
    chassis_model: data.chassismodel || null,
    mfg_year: data.mfgyear || null,
    reg_date: data.regdate || null,
    owner_ledger_id: data.owner_ledger_id || null
  };
  //console.log()dta, 334);

  var QRY_TO_EXEC = `insert into busses set ?;`;

  //console.log()QRY_TO_EXEC, 336)
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getbussesdataMdl = function (callback) {
  var cntxtDtls = "in getbussesdataMdl";
  // reg_date is a native DATE column (every other validity/date field here is varchar);
  // re-select it as a plain 'YYYY-MM-DD' string so <input type="date"> can display it —
  // otherwise the driver hands back a Date object that JSON-serializes with a time part.
  var QRY_TO_EXEC = `select *, DATE_FORMAT(reg_date, '%Y-%m-%d') as reg_date from busses where  d_in='0'`;
  //console.log()QRY_TO_EXEC, 351);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getbussessparetankdataMdl = function (callback) {
  var cntxtDtls = "in getbussessparetankdataMdl";
  var QRY_TO_EXEC = `select * from busses where  d_in='0' and issparetank = 1 `;
  //console.log()QRY_TO_EXEC, 351);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addservicenumner = function (data, callback) {
  var cntxtDtls = "in addservicenumner";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  var dta = {
    name: data.serviceno,
    cts: date,
    user_id: data.userid,
    usr_nm: data.usrnm,
  };
  var QRY_TO_EXEC = `insert into service_number set ?;`;
  // var QRY_TO_EXEC = `insert into  service_number (name,cts) VALUES('${data.service_no}','${date}')  `;
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.driverone = function (data, callback) {
  console.log(data);

  var cntxtDtls = "in driverone";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    serviceFor: data.serviceFor,
    serviceNo: data.serviceNo,
    fromCity: data.fromCity,
    toCity: data.toCity,
    viaPlaces: data.viaPlaces,
    parkingAmount: data.parkingAmount,
    driverOneBeta: data.driverOneBeta,
    driverTwoBeta: data.driverTwoBeta,
    helperBeta: data.helperBeta,
    optDriver: data.optDriver,
    optHelper: data.optHelper,
    optDriverSalary: data.optDriverSalary,
    optHelperSalary: data.optHelperSalary,
    remarks: data.remarks,
    user_id: data.userid,
    conductorBeta: data.conductorBeta,
    distance: data.distance,
    usr_nm: data.usrnm,
    i_ts: date,
    service_for_id: data.service_for_id,
    line_code: data.line_code,
    route_id: data.route_id,
    start_boarding_point: data.start_boarding_point,
    start_boarding_time: data.start_boarding_time,
    end_boarding_point: data.end_boarding_point,
    end_boarding_time: data.end_boarding_time,
    vehicle_type: data.vehicle_type || "bus",
    bus_operator_id: data.bus_operator_id || null,
    bus_operator_name: data.bus_operator_name || null,
    trip_type: data.trip_type || null,
    up_down: data.up_down || null,
  };
  //console.log()dta, 400);
  // var QRY_TO_EXEC = `insert into  driverone (name,mobile_number,cts) VALUES('${data.drive_one}','${data.mobile_number}','${date}')  `;
  var QRY_TO_EXEC = `insert into driverone set ?;`;
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getdriveone = function (callback) {
  var cntxtDtls = "in getdriveone";
  var QRY_TO_EXEC = `select * from driverone where  d_in='0' `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.checknameMdl = function (data, callback) {
  var cntxtDtls = "in checknameMdl";
  // Bind the values instead of splicing them into the SQL. These are the names
  // and numbers a user just typed, and a name carrying an apostrophe - O'Brien -
  // used to close the quote and turn the whole duplicate check into a syntax
  // error, which reached the UI as an unexplained "Server error" on submit.
  var columns = [
    "driver_name",
    "nickname",
    "mobile_number",
    "alternate_number",
    "aadhar_number",
    "dl_number",
  ];
  var values = [];
  var conditions = [];
  columns.forEach(function (col) {
    if (data[col] === undefined || data[col] === null || data[col] === "") return;
    conditions.push(`${col} = ?`);
    values.push(data[col]);
  });
  if (!conditions.length) return callback(null, []);

  var QRY_TO_EXEC = `select * from  driver_register where d_in=0 and (${conditions.join(" or ")})`;
  if (callback && typeof callback == "function") {
    sqldb.query(QRY_TO_EXEC, values, function (err, results) {
      callback(err, err ? null : results);
      return;
    });
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.checkhelpername = function (data, callback) {
  var cntxtDtls = "in checknameMdl";
  var conditions = [`helper_name='${data.helper_name}'`];
  if (data.mobile_number) conditions.push(`mobile_number='${data.mobile_number}'`);
  if (data.alternate_number) conditions.push(`alternate_number='${data.alternate_number}'`);
  if (data.adhar_number) conditions.push(`adhar_number='${data.adhar_number}'`);
  const QRY_TO_EXEC = `
    select * from   helper_register where d_in=0 and  (${conditions.join(" or ")})`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.checksaffnameMdl = function (data, callback) {
  var cntxtDtls = "in checknameMdl";
  var conditions = [`fullName='${data.fullName}'`];
  if (data.mobile) conditions.push(`mobile='${data.mobile}'`);
  if (data.alternativemobilenumber) conditions.push(`alternativemobilenumber='${data.alternativemobilenumber}'`);
  if (data.aadhaar) conditions.push(`aadhaar='${data.aadhaar}'`);
  const QRY_TO_EXEC = `
    select * from   staff_register where d_in=0 and  (${conditions.join(" or ")})`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.addstaffregisterMdl = function (
  data,
  imageuploadlao,
  imageuploadlaotwo,
  imageuploadlaothree,
  callback
) {
  var cntxtDtls = "in addstaffregisterMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");

  // Staff IDs follow the same stable serial pattern as drivers/helpers. The
  // React form does not contain an editable ID field, so generating it here is
  // the source of truth (and also keeps API/bulk imports consistent).
  var genIdQry = `SELECT COALESCE(MAX(CAST(SUBSTRING(idNumber, 2) AS UNSIGNED)), 0) + 1 AS nextid FROM staff_register WHERE idNumber REGEXP '^S[0-9]+$'`;
  dbutil.execQuery(sqldb, genIdQry, cntxtDtls, function (idErr, idRows) {
    if (idErr) {
      if (callback && typeof callback === "function") callback(idErr, null);
      return;
    }
    var nextId = idRows && idRows[0] ? idRows[0].nextid : 1;
    var staffIdNumber = "S" + String(nextId).padStart(4, "0");

    var dta = {
      designation: data.designation,
      idNumber: staffIdNumber,
      fullName: data.fullName,
      mobile: data.mobile,
      emergencyContact: data.emergencyContact,
      aadhaar: data.aadhaar,
      accountHolderName: data.accountHolderName,
      accountNumber: data.accountNumber,
      bankName: data.bankName,
      ifscCode: data.ifscCode,
      upiId: data.upiId,
      aadhaarCardFront: imageuploadlao,
      aadhaarCardBack: imageuploadlaotwo,
      upiScanner: imageuploadlaothree,
      dateOfJoining: data.dateOfJoining,
      dateOfLeaving: data.dateOfLeaving || null,
      remarks: data.remarks || "",
      alternativemobilenumber: data.alternativemobilenumber || "",
      referencename: data.referencename || "",
      branchname: data.branchname || "",
      dob: data.dob || null,
      address: data.address || "",
      i_ts: date,
      user_id: data.entryby,
      usr_nm: data.usrnm,
    };
    var QRY_TO_EXEC = `INSERT INTO staff_register SET ?;`;
    if (callback && typeof callback === "function") {
      dbutil.execupdateQuery(
        sqldb,
        QRY_TO_EXEC,
        dta,
        cntxtDtls,
        function (err, results) {
          if (err) { callback(err, results); return; }
          module.exports.ensurePersonLedger("Staff", data.fullName, staffIdNumber, data.entryby, function (ledgerErr, ledgerId) {
            if (ledgerErr) {
              console.error("[ensurePersonLedger] failed for staff " + staffIdNumber + ":", ledgerErr.message);
              callback(err, results);
              return;
            }
            dbutil.execupdateQuery(sqldb, `UPDATE staff_register SET ledger_id = ? WHERE id = ?`, [ledgerId, results.insertId], cntxtDtls, function () {
              callback(err, results);
            });
          });
        }
      );
    } else {
      return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
    }
  });
};

exports.addhelperregisterMdl = function (
  data,
  adharFront,
  adharBack,
  upiScanner,
  callback
) {
  const cntxtDtls = "in addhelperregisterMdl";
  const date = moment().utcOffset("+05:30").format("YYYY-MM-DD");

  // helper_id_number is NOT NULL with no default and nothing else in this
  // codebase generates it — auto-assign the next sequential H#### id
  // (matching the existing historical "H0053"-style values).
  const genIdQry = `SELECT COALESCE(MAX(CAST(SUBSTRING(helper_id_number, 2) AS UNSIGNED)), 0) + 1 AS nextid FROM helper_register WHERE helper_id_number REGEXP '^H[0-9]+$'`;
  dbutil.execQuery(sqldb, genIdQry, cntxtDtls, function (idErr, idRows) {
    if (idErr) {
      if (callback && typeof callback === "function") { callback(idErr, null); }
      return;
    }
    const nextId = idRows && idRows[0] ? idRows[0].nextid : 1;
    const helperIdNumber = "H" + String(nextId).padStart(4, "0");

    const dta = {
      helper_id_number: helperIdNumber,
      helper_name: data.helper_name,
      mobile_number: data.mobile_number,
      alternate_number: data.alternate_number || "",
      adhar_number: data.adhar_number,
      reference: data.reference || "",
      account_holder_name: data.account_holder_name,
      account_number: data.account_number,
      bank_name: data.bank_name,
      branch_name: data.branch_name || "",
      ifsc_code: data.ifsc_code,
      upi_id: data.upi_id || "",
      date_of_joining: data.date_of_joining,
      date_of_leaving: data.date_of_leaving || null,
      remarks: data.remarks || "",
      adhar_card_front: adharFront,
      adhar_card_back: adharBack,
      upi_scanner: upiScanner,
      nickname: data.nickname || "",
      emergencymobilenumber: data.emergency_mobile_number || "",
      dob: data.dob || null,
      address: data.address || "",
      i_ts: date,
      user_id: data.entryby,
      usr_nm: data.usrnm,
    };

    const QRY_TO_EXEC = `INSERT INTO helper_register SET ?;`;
    if (callback && typeof callback === "function") {
      dbutil.execupdateQuery(
        sqldb,
        QRY_TO_EXEC,
        dta,
        cntxtDtls,
        function (err, results) {
          if (err) { callback(err, results); return; }
          module.exports.ensurePersonLedger("Helpers", data.helper_name, helperIdNumber, data.entryby, function (ledgerErr, ledgerId) {
            if (ledgerErr) {
              console.error("[ensurePersonLedger] failed for helper " + helperIdNumber + ":", ledgerErr.message);
              callback(err, results);
              return;
            }
            dbutil.execupdateQuery(sqldb, `UPDATE helper_register SET ledger_id = ? WHERE id = ?`, [ledgerId, results.insertId], cntxtDtls, function () {
              callback(err, results);
            });
          });
        }
      );
    } else {
      return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
    }
  });
};

// Van trips a day for a full day's pay: a whole number 1-20, or null (use the
// Duty Rates default).
function tripsPerDay(v) {
  var n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 1 && n <= 20 ? n : null;
}
// Van trips a month for the full monthly salary: 1-999, or null (pay by the day).
function monthlyTargetTrips(v) {
  var n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 1 && n <= 999 ? n : null;
}

exports.adddriverregisterMdl = function (
  data,
  adharFront,
  adharBack,
  dlFront,
  dlBack,
  upiimage,
  callback
) {
  const cntxtDtls = "in adddriverregisterMdl";
  const date = moment().utcOffset("+05:30").format("YYYY-MM-DD");

  // driver_id_number: auto-assign the next sequential D#### id (mirrors
  // helper_id_number's H#### pattern).
  const genIdQry = `SELECT COALESCE(MAX(CAST(SUBSTRING(driver_id_number, 2) AS UNSIGNED)), 0) + 1 AS nextid FROM driver_register WHERE driver_id_number REGEXP '^D[0-9]+$'`;
  dbutil.execQuery(sqldb, genIdQry, cntxtDtls, function (idErr, idRows) {
    if (idErr) {
      if (callback && typeof callback === "function") { callback(idErr, null); }
      return;
    }
    const nextId = idRows && idRows[0] ? idRows[0].nextid : 1;
    const driverIdNumber = "D" + String(nextId).padStart(4, "0");

    const dta = {
      driver_id_number: driverIdNumber,
      driver_name: data.driver_name,
      mobile_number: data.mobile_number,
      alternate_number: data.alternate_number || "",
      aadhar_number: data.aadhar_number,
      reference: data.reference || "",
      account_holder_name: data.account_holder_name,
      account_number: data.account_number,
      bank_name: data.bank_name,
      branch_name: data.branch_name || "",
      ifsc_code: data.ifsc_code,
      upi_id: data.upi_id || "",
      date_of_joining: data.date_of_joining,
      date_of_leaving: data.date_of_leaving || null,
      remarks: data.remarks || "",
      aadhar_card_front: adharFront,
      aadhar_card_back: adharBack,
      dl_front: dlFront,
      dl_back: dlBack,
      upi_scanner: upiimage,
      nickname: data.nickname || "",
      emergency_mobile_number: data.emergency_mobile_number || "",
      dl_number: data.dl_number,
      dl_expiry_date: data.dl_expiry_date,
      address: data.address || "",
      i_ts: date,
      user_id: data.entryby,
      usr_nm: data.usrnm,
      dldateofbirth: data.dldateofbirth || "",
      drivinglicense_joining_date: data.drivinglicense_joining_date || "",
      transportoneissuedate: data.transportoneissuedate || "",
      transportvalidityfrom: data.transportvalidityfrom || "",
      transportvalidityto: data.transportvalidityto || "",
      dl_issued_by: data.dl_issued_by || "",
      // dl_dob is a native DATE column (app.js adds it), unlike dldateofbirth and the
      // transport dates around it, which are all varchar. An empty string is not a
      // valid DATE, so a driver saved without a DL Date of Birth - a field the form
      // does not mark required - failed the INSERT and the controller answered a
      // bare 500. NULL is what "not filled in" has to be here.
      dl_dob: data.dl_dob || null,
      dl_linked_mobile: data.dl_linked_mobile || "",
      trips_per_day: tripsPerDay(data.trips_per_day),
      monthly_target_trips: monthlyTargetTrips(data.monthly_target_trips),
    };
    const QRY_TO_EXEC = `INSERT INTO driver_register SET ?;`;
    if (callback && typeof callback === "function") {
      dbutil.execupdateQuery(
        sqldb,
        QRY_TO_EXEC,
        dta,
        cntxtDtls,
        function (err, results) {
          if (err) { callback(err, results); return; }
          // Best-effort: the driver record is already saved regardless of whether
          // the ledger auto-creation below succeeds. Every driver lands under the
          // single shared "Drivers" container — no more split by driver type.
          // Named after the Aadhar name (nickname), not the DL name.
          module.exports.ensurePersonLedger("Drivers", data.nickname || data.driver_name, driverIdNumber, data.entryby, function (ledgerErr, ledgerId) {
            if (ledgerErr) {
              console.error("[ensurePersonLedger] failed for driver " + driverIdNumber + ":", ledgerErr.message);
              callback(err, results);
              return;
            }
            dbutil.execupdateQuery(sqldb, `UPDATE driver_register SET ledger_id = ? WHERE id = ?`, [ledgerId, results.insertId], cntxtDtls, function () {
              callback(err, results);
            });
          });
        }
      );
    } else {
      return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
    }
  });
};
exports.getservicenumberdata = function (callback) {
  var cntxtDtls = "in getservicenumberdata";
  var QRY_TO_EXEC = `select * from service_number where  d_in='0' order by id desc`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getserviceforreportdropdownMdl = function (callback) {
  var cntxtDtls = "in getserviceforreportdropdownMdl";
  var QRY_TO_EXEC = `select * from service_number where  d_in='0' order by id desc `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.gethelperMdl = function (data, callback) {
  var cntxtDtls = "in gethelperMdl";
  //console.log()data.staffreports, 581);
  if (data.staffreports == "Staff") {
    var QRY_TO_EXEC = `select * from  staff_register where  d_in='0' order by id desc`;
  } else if (data.staffreports == "Helper") {
    var QRY_TO_EXEC = `select * from  helper_register where  d_in='0' order by id desc`;
  } else if (data.staffreports == "Driver") {
    var QRY_TO_EXEC = `select * from  driver_register where  d_in='0' order by id desc`;
  }
  //console.log()QRY_TO_EXEC, 589);
  // var QRY_TO_EXEC = `select * from  staff_register where  d_in='0' order by id desc`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// ── Sold Out / Service Out ──────────────────────────────────────────────────
// Replaces the old "Delete Bus" action: instead of silently soft-hiding a bus
// with no record of why, this captures a date + description and moves it to
// a dedicated list (mirrors the Staff Register terminate/rejoin flow above).
exports.markBusServiceOutMdl = function (data, callback) {
  var cntxtDtls = "in markBusServiceOutMdl";
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };
  var QRY_TO_EXEC = `UPDATE busses SET d_in=1, service_out_date='${esc(data.service_out_date)}', service_out_reason='${esc(data.service_out_reason)}' WHERE id='${data.id}'`;
  dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
    if (err) { callback(err, results); return; }
    var note = `Marked Sold/Out of Service: ${esc(data.service_out_reason)} (effective ${esc(data.service_out_date)})`;
    var histQ = `INSERT INTO bus_edit_history (bus_id, bus_no, changes_note, changed_by_id, changed_by_name) VALUES ('${data.id}', (SELECT bus_no FROM busses WHERE id='${data.id}'), '${note}', '${esc(data.userid)}', '${esc(data.usrnm)}')`;
    sqldb.query(histQ, function (histErr) {
      if (histErr) console.log('[markBusServiceOutMdl] history log error:', histErr.message);
      callback(null, results);
    });
  });
};

exports.reactivateBusMdl = function (data, callback) {
  var cntxtDtls = "in reactivateBusMdl";
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };
  var QRY_TO_EXEC = `UPDATE busses SET d_in=0, service_out_date=NULL, service_out_reason=NULL WHERE id='${data.id}'`;
  dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
    if (err) { callback(err, results); return; }
    var histQ = `INSERT INTO bus_edit_history (bus_id, bus_no, changes_note, changed_by_id, changed_by_name) VALUES ('${data.id}', (SELECT bus_no FROM busses WHERE id='${data.id}'), 'Reactivated — moved back to active fleet', '${esc(data.userid)}', '${esc(data.usrnm)}')`;
    sqldb.query(histQ, function (histErr) {
      if (histErr) console.log('[reactivateBusMdl] history log error:', histErr.message);
      callback(null, results);
    });
  });
};

exports.getServiceOutBusesMdl = function (callback) {
  var cntxtDtls = "in getServiceOutBusesMdl";
  var QRY_TO_EXEC = `SELECT * FROM busses WHERE d_in=1 AND service_out_date IS NOT NULL AND service_out_date <> '' ORDER BY service_out_date DESC`;
  dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, callback);
};
// Active / Inactive toggle on a service number (Masters > Service Numbers).
exports.setServiceNoActiveMdl = function (data, callback) {
  var cntxtDtls = "in setServiceNoActiveMdl";
  var active = String(data.is_active) === '0' || data.is_active === false ? 0 : 1;
  // Switched off from today (IST): trips on earlier dates can still be made on
  // it. Switching it back on clears the date.
  var inactiveFrom = active ? null : moment().utcOffset("+05:30").format("YYYY-MM-DD");
  dbutil.execupdateQuery(sqldb,
    'UPDATE driverone SET is_active = ?, inactive_from = ?, updated_by = ?, updated_userid = ? WHERE id = ?',
    [active, inactiveFrom, data.usrnm || null, data.userid || null, data.id], cntxtDtls, callback);
};

exports.deletedriveoneMdl = function (data, callback) {
  var cntxtDtls = "in deletedriveoneMdl";
  var QRY_TO_EXEC = `UPDATE driverone SET d_in = 1 WHERE id = '${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results); return;
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deleteservicenumber = function (data, callback) {
  var cntxtDtls = "in deleteservicenumber";
  var QRY_TO_EXEC = ` update service_number set d_in = '1'  WHERE  id = '${data.index}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deletedriverdata = function (data, callback) {
  var cntxtDtls = "in deletedriverdata";
  var QRY_TO_EXEC = ` update driver_register set d_in = '1'  WHERE  id = '${data.index}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletehelperdata = function (data, callback) {
  var cntxtDtls = "in deletehelperdata";
  var QRY_TO_EXEC = ` update helper_register set d_in = '1'  WHERE  id = '${data.index}'`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// ── Staff Types ──────────────────────────────────────────────────────────────
// `level` is a seniority rank (1 = most senior) — rows without one sort last.
exports.getStaffTypesMdl = function (callback) {
  var cntxtDtls = "in getStaffTypesMdl";
  var QRY_TO_EXEC = `SELECT * FROM staff_types WHERE d_in=0 ORDER BY level IS NULL, level, type_name`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.addStaffTypeMdl = function (data, callback) {
  var cntxtDtls = "in addStaffTypeMdl";
  var level = (data.level !== undefined && data.level !== null && data.level !== '') ? Number(data.level) : 'NULL';
  var QRY_TO_EXEC = `INSERT INTO staff_types (type_name, level) VALUES ('${data.type_name}', ${level})`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deleteStaffTypeMdl = function (data, callback) {
  var cntxtDtls = "in deleteStaffTypeMdl";
  var QRY_TO_EXEC = `UPDATE staff_types SET d_in=1 WHERE id='${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.updateStaffTypeMdl = function (data, callback) {
  var cntxtDtls = "in updateStaffTypeMdl";
  var level = (data.level !== undefined && data.level !== null && data.level !== '') ? Number(data.level) : 'NULL';
  var QRY_TO_EXEC = `UPDATE staff_types SET type_name='${data.type_name}', level=${level} WHERE id='${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// ── Vehicle Types ────────────────────────────────────────────────────────────
exports.getVehicleTypesMdl = function (callback) {
  var cntxtDtls = "in getVehicleTypesMdl";
  var QRY_TO_EXEC = `SELECT * FROM vehicle_types WHERE d_in=0 ORDER BY type_name`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.addVehicleTypeMdl = function (data, callback) {
  var cntxtDtls = "in addVehicleTypeMdl";
  var QRY_TO_EXEC = `INSERT INTO vehicle_types (type_name) VALUES ('${data.type_name}')`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deleteVehicleTypeMdl = function (data, callback) {
  var cntxtDtls = "in deleteVehicleTypeMdl";
  var QRY_TO_EXEC = `UPDATE vehicle_types SET d_in=1 WHERE id='${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// ── Vehicle Companies ────────────────────────────────────────────────────────
exports.getVehicleCompaniesMdl = function (callback) {
  var cntxtDtls = "in getVehicleCompaniesMdl";
  var QRY_TO_EXEC = `SELECT * FROM vehicle_companies WHERE d_in=0 ORDER BY company_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addVehicleCompanyMdl = function (data, callback) {
  var cntxtDtls = "in addVehicleCompanyMdl";
  var QRY_TO_EXEC = `INSERT INTO vehicle_companies (company_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.company_name], cntxtDtls, callback);
};
exports.deleteVehicleCompanyMdl = function (data, callback) {
  var cntxtDtls = "in deleteVehicleCompanyMdl";
  var QRY_TO_EXEC = `UPDATE vehicle_companies SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Seating Capacities ───────────────────────────────────────────────────────
exports.getSeatingCapacitiesMdl = function (callback) {
  var cntxtDtls = "in getSeatingCapacitiesMdl";
  var QRY_TO_EXEC = `SELECT * FROM seating_capacities WHERE d_in=0 ORDER BY capacity`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addSeatingCapacityMdl = function (data, callback) {
  var cntxtDtls = "in addSeatingCapacityMdl";
  var QRY_TO_EXEC = `INSERT INTO seating_capacities (capacity) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.capacity], cntxtDtls, callback);
};
exports.deleteSeatingCapacityMdl = function (data, callback) {
  var cntxtDtls = "in deleteSeatingCapacityMdl";
  var QRY_TO_EXEC = `UPDATE seating_capacities SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Chassis Models ───────────────────────────────────────────────────────────
exports.getChassisModelsMdl = function (callback) {
  var cntxtDtls = "in getChassisModelsMdl";
  var QRY_TO_EXEC = `SELECT * FROM chassis_models WHERE d_in=0 ORDER BY model_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addChassisModelMdl = function (data, callback) {
  var cntxtDtls = "in addChassisModelMdl";
  var QRY_TO_EXEC = `INSERT INTO chassis_models (model_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.model_name], cntxtDtls, callback);
};
exports.deleteChassisModelMdl = function (data, callback) {
  var cntxtDtls = "in deleteChassisModelMdl";
  var QRY_TO_EXEC = `UPDATE chassis_models SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Body Builders ────────────────────────────────────────────────────────────
exports.getBodyBuildersMdl = function (callback) {
  var cntxtDtls = "in getBodyBuildersMdl";
  var QRY_TO_EXEC = `SELECT * FROM body_builders WHERE d_in=0 ORDER BY builder_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addBodyBuilderMdl = function (data, callback) {
  var cntxtDtls = "in addBodyBuilderMdl";
  var QRY_TO_EXEC = `INSERT INTO body_builders (builder_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.builder_name], cntxtDtls, callback);
};
exports.deleteBodyBuilderMdl = function (data, callback) {
  var cntxtDtls = "in deleteBodyBuilderMdl";
  var QRY_TO_EXEC = `UPDATE body_builders SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Luxury Types ─────────────────────────────────────────────────────────────
exports.getLuxuryTypesMdl = function (callback) {
  var cntxtDtls = "in getLuxuryTypesMdl";
  var QRY_TO_EXEC = `SELECT * FROM luxury_types WHERE d_in=0 ORDER BY type_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addLuxuryTypeMdl = function (data, callback) {
  var cntxtDtls = "in addLuxuryTypeMdl";
  var QRY_TO_EXEC = `INSERT INTO luxury_types (type_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.type_name], cntxtDtls, callback);
};
exports.deleteLuxuryTypeMdl = function (data, callback) {
  var cntxtDtls = "in deleteLuxuryTypeMdl";
  var QRY_TO_EXEC = `UPDATE luxury_types SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Mfg Years ────────────────────────────────────────────────────────────────
exports.getMfgYearsMdl = function (callback) {
  var cntxtDtls = "in getMfgYearsMdl";
  var QRY_TO_EXEC = `SELECT * FROM mfg_years WHERE d_in=0 ORDER BY year_value DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addMfgYearMdl = function (data, callback) {
  var cntxtDtls = "in addMfgYearMdl";
  var QRY_TO_EXEC = `INSERT INTO mfg_years (year_value) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.year_value], cntxtDtls, callback);
};
exports.deleteMfgYearMdl = function (data, callback) {
  var cntxtDtls = "in deleteMfgYearMdl";
  var QRY_TO_EXEC = `UPDATE mfg_years SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── City List ────────────────────────────────────────────────────────────────
exports.getCityListMdl = function (callback) {
  var cntxtDtls = "in getCityListMdl";
  var QRY_TO_EXEC = `SELECT * FROM city_list WHERE d_in=0 ORDER BY city_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addCityListMdl = function (data, callback) {
  var cntxtDtls = "in addCityListMdl";
  var QRY_TO_EXEC = `INSERT INTO city_list (city_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.city_name], cntxtDtls, callback);
};
exports.deleteCityListMdl = function (data, callback) {
  var cntxtDtls = "in deleteCityListMdl";
  var QRY_TO_EXEC = `UPDATE city_list SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Boarding Points ──────────────────────────────────────────────────────────
exports.getBoardingPointsMdl = function (callback) {
  var cntxtDtls = "in getBoardingPointsMdl";
  var QRY_TO_EXEC = `SELECT * FROM boarding_points WHERE d_in=0 ORDER BY point_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addBoardingPointMdl = function (data, callback) {
  var cntxtDtls = "in addBoardingPointMdl";
  var QRY_TO_EXEC = `INSERT INTO boarding_points (point_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.point_name], cntxtDtls, callback);
};
exports.deleteBoardingPointMdl = function (data, callback) {
  var cntxtDtls = "in deleteBoardingPointMdl";
  var QRY_TO_EXEC = `UPDATE boarding_points SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Bus Operators ────────────────────────────────────────────────────────────
exports.getBusOperatorsMdl = function (callback) {
  var cntxtDtls = "in getBusOperatorsMdl";
  var QRY_TO_EXEC = `SELECT * FROM bus_operators WHERE d_in=0 ORDER BY operator_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addBusOperatorMdl = function (data, callback) {
  var cntxtDtls = "in addBusOperatorMdl";
  var QRY_TO_EXEC = `INSERT INTO bus_operators (operator_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.operator_name], cntxtDtls, callback);
};
exports.deleteBusOperatorMdl = function (data, callback) {
  var cntxtDtls = "in deleteBusOperatorMdl";
  var QRY_TO_EXEC = `UPDATE bus_operators SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Line Codes ───────────────────────────────────────────────────────────────
exports.getLineCodesMdl = function (callback) {
  var cntxtDtls = "in getLineCodesMdl";
  var QRY_TO_EXEC = `SELECT * FROM line_codes WHERE d_in=0 ORDER BY line_code`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addLineCodeMdl = function (data, callback) {
  var cntxtDtls = "in addLineCodeMdl";
  var QRY_TO_EXEC = `INSERT INTO line_codes (line_code) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.line_code], cntxtDtls, callback);
};
exports.deleteLineCodeMdl = function (data, callback) {
  var cntxtDtls = "in deleteLineCodeMdl";
  var QRY_TO_EXEC = `UPDATE line_codes SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Route IDs ────────────────────────────────────────────────────────────────
exports.getRouteIdsMdl = function (callback) {
  var cntxtDtls = "in getRouteIdsMdl";
  var QRY_TO_EXEC = `SELECT * FROM route_ids WHERE d_in=0 ORDER BY route_id_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addRouteIdMdl = function (data, callback) {
  var cntxtDtls = "in addRouteIdMdl";
  var QRY_TO_EXEC = `INSERT INTO route_ids (route_id_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.route_id_name], cntxtDtls, callback);
};
exports.deleteRouteIdMdl = function (data, callback) {
  var cntxtDtls = "in deleteRouteIdMdl";
  var QRY_TO_EXEC = `UPDATE route_ids SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Terminate / Rejoin ───────────────────────────────────────────────────────
exports.terminateStaffMdl = function (data, callback) {
  var cntxtDtls = "in terminateStaffMdl";
  var tableMap = { staff: 'staff_register', driver: 'driver_register', helper: 'helper_register' };
  var dateCol  = data.staff_type === 'staff' ? 'dateOfLeaving' : 'date_of_leaving';
  var table    = tableMap[data.staff_type] || 'staff_register';
  var QRY_TO_EXEC = `UPDATE ${table} SET d_in=1, ${dateCol}='${data.termination_date}', termination_reason='${data.termination_reason}' WHERE id='${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.rejoinStaffMdl = function (data, callback) {
  var cntxtDtls = "in rejoinStaffMdl";
  var tableMap = { staff: 'staff_register', driver: 'driver_register', helper: 'helper_register' };
  var dateCol  = data.staff_type === 'staff' ? 'dateOfLeaving' : 'date_of_leaving';
  var table    = tableMap[data.staff_type] || 'staff_register';
  var QRY_TO_EXEC = `UPDATE ${table} SET d_in=0, ${dateCol}=NULL, termination_reason=NULL WHERE id='${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getTerminatedStaffMdl = function (callback) {
  var cntxtDtls = "in getTerminatedStaffMdl";
  var QRY_TO_EXEC = `
    SELECT id, fullName AS name, designation AS role, mobile, dateOfLeaving AS leaving_date, termination_reason, 'staff' AS staff_type FROM staff_register WHERE d_in=1
    UNION ALL
    SELECT id, driver_name AS name, 'Driver' AS role, mobile_number AS mobile, date_of_leaving AS leaving_date, termination_reason, 'driver' AS staff_type FROM driver_register WHERE d_in=1
    UNION ALL
    SELECT id, helper_name AS name, 'Helper' AS role, mobile_number AS mobile, date_of_leaving AS leaving_date, termination_reason, 'helper' AS staff_type FROM helper_register WHERE d_in=1
    ORDER BY leaving_date DESC;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletestaffdataMdl = function (data, callback) {
  var cntxtDtls = "in deletehelperdata";
  var QRY_TO_EXEC = ` update staff_register set d_in = '1'  WHERE  id = '${data.index}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

////booking module starts
exports.getaccountantsdataMdl = function (data, callback) {
  var cntxtDtls = "in getaccountantsdataMdl";
  var QRY_TO_EXEC = `SELECT ad.*, u.name, SUM(ad.amount) AS f_amount FROM accountant_data ad JOIN users u ON u.id = ad.colagent_id WHERE ad.d_in = '0' AND ad.accontant_id = '${data.user_id}' AND ad.status = '0' GROUP BY ad.colagent_id, u.id`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.accounttantscleardataMdl = function (data, callback) {
  var cntxtDtls = "in accounttantscleardataMdl";
  var statusvalue = data.data.statusType == 2 ? 1 : 2;
  var agentsubmitAcntValue = data.data.statusType == 2 ? 3 : 2;
  // First, get the affected rows
  var QRY_SELECT = `SELECT * FROM accountant_data WHERE colagent_id = '${data.data.colagent_id}' and status='0'`;
  dbutil.execQuery(
    sqldb,
    QRY_SELECT,
    cntxtDtls,
    function (err, results) {
      if (err) {
        if (callback && typeof callback == "function") {
          callback(err, null);
        }
        return;
      }
      // Now update the status field in the accountant_data table
      var QRY_UPDATE = `UPDATE accountant_data SET status = '${statusvalue}' WHERE colagent_id = '${data.data.colagent_id}' and status='0' `;
      dbutil.execQuery(
        sqldb,
        QRY_UPDATE,
        cntxtDtls,
        function (updateErr, updateResults) {
          if (updateErr) {
            if (callback && typeof callback == "function") {
              callback(updateErr, null);
            }
            return;
          }
          // Use the data from the SELECT query to update another table
          var affectedRows = results;
          var insertQueries = affectedRows
            .map((row) => {
              return `UPDATE samanvidata SET agentsubmit_acnt = '${agentsubmitAcntValue}' WHERE assigned_id = '${row.colagent_id}' and 
				assigneddate='${row.dates}' AND d_in = '0' and id='${row.service_id}' and agentsubmit_acnt='1'`;
            })
            .join("; ");

          dbutil.execQuery(
            sqldb,
            insertQueries,
            cntxtDtls,
            function (insertErr, insertResults) {
              if (callback && typeof callback == "function") {
                callback(insertErr, insertResults);
              }
            }
          );
        }
      );
    }
  );
};
exports.expensessubmitMdl = function (data, callback) {
  var cntxtDtls = "in expensessubmitMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `insert into expenses_data(bus_number, description, amount,user_id,date,status,insert_date) VALUES ('${data.bus_number}','${data.description}','${data.amount}','${data.user_id}','${date}','1','${data.date}') `;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.cashreceiptsubmit = function (data, callback) {
  var cntxtDtls = "in cashreceiptsubmit";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `insert into cashreceipts(date, description, amount,user_id,created_date) VALUES ('${data.date}','${data.description}','${data.amount}','${data.user_id}','${date}') `;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addtoaccountentagentMdlInsert = function (data, callback) {
  var cntxtDtls = "in addtoaccountentagentMdlInsert";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");
  var QRY_TO_EXEC = "";
  data.selectedRows.forEach((row) => {
    QRY_TO_EXEC += `INSERT INTO accountant_data (accontant_id, colagent_id, service_id, amount, dates,ramrks) VALUES ('${data.selectedAccountant.id}', '${data.user_id}', '${row.id}', '${row.amount}', '${date}','${data.notss}'); `;
  });
  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};
exports.addtoaccountentagentMdlUpdate = function (data, callback) {
  var cntxtDtls = "in addtoaccountentagentMdlUpdate";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  var updateQueries = data.selectedRows
    .map((row) => {
      return `UPDATE samanvidata SET agentsubmit_acnt = '1',assigneddate='${date}' WHERE id = '${row.id}';`;
    })
    .join(" ");
  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      updateQueries,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, updateQueries, cntxtDtls);
  }
};

exports.getaccountantanalysisdataMdl = function (data, callback) {
  var cntxtDtls = "in getaccountantanalysisdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT 
    -- Current balance: total income - total expenses
    ((SELECT COALESCE(SUM(amount), 0) FROM accountant_data 
      WHERE d_in = '0' AND status = '2' AND accontant_id = '${data.user_id}') 
     + 
     (SELECT COALESCE(SUM(amount), 0) FROM additionalincome 
      WHERE user_id = '${data.user_id}' AND status = '2') 
     - 
     (SELECT COALESCE(SUM(amount), 0) FROM expenses_data 
      WHERE user_id = '${data.user_id}' AND status = '2')) AS current_balance,

    -- Additional income
    (SELECT COALESCE(SUM(amount), 0) FROM additionalincome 
     WHERE user_id = '${data.user_id}' AND status = '1') AS additional_income,

    -- Expenses amount
    (SELECT COALESCE(SUM(amount), 0) FROM expenses_data 
     WHERE user_id = '${data.user_id}' AND status = '1') AS expenses_amount,

    -- Balance amount: sum of accountant data and additional income minus expenses
    ((SELECT COALESCE(SUM(amount), 0) FROM accountant_data 
      WHERE d_in = '0' AND status = '2' AND accontant_id = '${data.user_id}') 
     + 
     (SELECT COALESCE(SUM(amount), 0) FROM additionalincome 
      WHERE user_id = '${data.user_id}' AND status = '1') 
     - 
     (SELECT COALESCE(SUM(amount), 0) FROM expenses_data 
      WHERE user_id = '${data.user_id}' AND status = '1')) AS balance_amount;`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getcollectionagentMdl = function (data, callback) {
  var cntxtDtls = "in getcollectionagentMdl";
  var QRY_TO_EXEC = `SELECT * from users where d_in=0 and usertype='2' order by id desc`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.accountanthistdataMdl = function (data, callback) {
  var cntxtDtls = "in accountanthistdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT ad.*, u.name, SUM(ad.amount) AS f_amount FROM accountant_data ad JOIN users u ON u.id = ad.colagent_id WHERE ad.d_in = '0' AND ad.accontant_id = '${data.user_id}'and ad.dates = '${date}' GROUP BY ad.colagent_id, u.id`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getvendordataMdl = function (data, callback) {
  var cntxtDtls = "in getvendordataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `
            SELECT
        p.id as mainparent_id,
        p.name AS mainparent_vendor_name,
        p.c_number AS mainparent_c_number,
        p.voucherdate as mainparent_voucherdate,
        p.fromdate as mainparent_fromdate,
        p.todate as mainparent_todate,
        p.creditanddebitamount as parent_creditanddebitamount,
        c.*,   -- all child columns
        c.id as child_id
        FROM mainlaundry_t p
        JOIN laundry_subt c ON p.c_number = c.c_number
        WHERE p.c_number = '${data.c_number}' and p.d_in=0 and c.d_in=0;`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.accountanthistcheckdataMdl = function (data, callback) {
  var cntxtDtls = "in accountanthistcheckdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT ad.*, u.name, SUM(ad.amount) AS f_amount FROM accountant_data ad JOIN users u ON u.id = ad.colagent_id WHERE ad.d_in = '0' AND ad.accontant_id = '${data.user_id}' AND ad.dates BETWEEN '${data.fromdate}' AND '${data.todate}'
GROUP BY ad.colagent_id, u.id;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.totalincomesourcedataMdl = function (data, callback) {
  var cntxtDtls = "in totalincomesourcedataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `select * from additionalincome where user_id='${data.user_id}' and date='${date}'`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.chechwithadditioncountsMdl = function (data, callback) {
  const cntxtDtls = "in chechwithadditioncountsMdl";
  const QRY_TO_EXEC = ` SELECT *  FROM additionalincome   WHERE user_id = '${data.user_id}'   AND date BETWEEN '${data.fromdate}' AND '${data.todate}' `;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};
exports.totalexpensesdataMdl = function (data, callback) {
  var cntxtDtls = "in totalexpensesdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `select * from expenses_data where user_id='${data.user_id}' and date='${date}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.chechwithexpenescountsMdl = function (data, callback) {
  var cntxtDtls = "in chechwithexpenescountsMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `select * from expenses_data where  user_id = '${data.user_id}'   AND date BETWEEN '${data.fromdate}' AND '${data.todate}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getexpensestochairmanshistoryMdl = function (callback) {
  var cntxtDtls = "in getexpensestochairmanshistoryMdl";
  var QRY_TO_EXEC = `select (SELECT COALESCE(SUM(amount), 0) FROM expenses_data WHERE d_in = '0' AND status = '2') AS expenses`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deleteincomsorcedataMdl = function (data, callback) {
  var cntxtDtls = "in deleteincomsorcedataMdl";
  var QRY_TO_EXEC = ` update additionalincome set d_in = '1'  WHERE  id = '${data.index}'`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.aditionalincomesourceMdl = function (data, callback) {
  var cntxtDtls = "in aditionalincomesourceMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `insert into additionalincome(additionalsource, amount, date,user_id,status,insert_date) VALUES ('${data.incomesource}','${data.amount}','${date}','${data.user_id}','1','${data.insert_date}') `;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getincomesourceMdl = function (data, callback) {
  var cntxtDtls = "in getincomesourceMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `select * from additionalincome where user_id='${data.user_id}' and d_in='0'`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.submiteditincomesrcMdl = function (data, callback) {
  var cntxtDtls = "in submiteditincomesrcMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `update additionalincome set additionalsource='${data.incomesource}', amount='${data.amount}',user_id='${data.user_id}',status='1' where id= '${data.id}' and d_in='0'   `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getexpenseslist = function (callback) {
  var cntxtDtls = "in getexpenseslist";
  var QRY_TO_EXEC = `select * from tripexpenses_data  where  d_in='0'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getbookingsdataMdl = function (callback) {
  var cntxtDtls = "in getbookingsdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * from samanvidata where d_in=0   order by id desc `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.assigntoagentMdl = function (data, callback) {
  var cntxtDtls = "in assigntoagentMdl";
  var QRY_TO_EXEC = ` update samanvidata set assigned_id = '${data.user_id}',assigned_name='${data.named}',finalamount = '${data.amounts}'  WHERE  id = '${data.id}'`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.assigntoamountsMdl = function (data, callback) {
  var cntxtDtls = "in assigntoamountsMdl";
  var QRY_TO_EXEC = ` update samanvidata set finalamount = '${data.amounts}'  WHERE  id = '${data.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deletedataMdl = function (data, callback) {
  var cntxtDtls = "in deletedataMdl";
  var QRY_TO_EXEC = ` update samanvidata set d_in = '1'  WHERE  id = '${data.index}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.uploadexceldataMdl = function (data, callback) {
  var cntxtDtls = "in uploadexceldataMdl";
  function sanitize(value) {
    return value === undefined ? "" : value;
  }
  var QRY_TO_EXEC = `insert into samanvidata(servicenumber,seatnumber,name,fare,gst,discount,agentcommission,amount,bookedby,remarks,date) values 
    ('${sanitize(data.servicenumber)}','${sanitize(
    data.seatnumber
  )}','${sanitize(data.name)}','${sanitize(data.fare)}','${sanitize(
    data.gst
  )}','${sanitize(data.discount)}','${sanitize(
    data.agentcommission
  )}','${sanitize(data.amount)}','${sanitize(data.bookedby)}','${sanitize(
    data.remarks
  )}','${sanitize(data.date)}');`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.editthedataofadminMdl = function (data, callback) {
  var cntxtDtls = "in editthedataofadminMdl";
  var QRY_TO_EXEC = `update samanvidata set assigned_name='${data.assigned_id}',finalamount='${data.finalamount}'  WHERE  id = '${data.id}' `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.checkAlreadyDatedatexts = function (data, callback) {
  var cntxtDtls = "in checkAlreadyDatedatexts";
  var daterslt = data.rqrd_date;
  var QRY_TO_EXEC = `SELECT * FROM samanvidata WHERE d_in='0' AND date='${daterslt}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        if (err) {
          console.error("Database Query Error:", err);
          return callback(err, []);
        }
        return callback(null, results || []);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};
exports.addSamanvidataMdl = function (data, callback) {
  const cntxtDtls = "in addSamanvidataMdl";
  var QRY_TO_EXEC = "";
  var MUL_QRY_TO_EXEC = "";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  // Check if 'data.collections' exists and has items
  if (!data.collections || data.collections.length === 0) {
    return callback(new Error("No collections found"), null); // Handle the case where no collections are provided
  }

  for (let i = 0; i < data.collections.length; i++) {
    QRY_TO_EXEC = `INSERT INTO samanvidata (pnr_no , service_name, 
        servicenumber, seatnumber, name, fare, gst, discount,
         agentcommission, amount, bookedby, remarks, date , booking_source , i_ts  )
        VALUES('${data.collections[i].pnr_number}' ,
        '${data.collections[i].service_name}' ,
         '${data.collections[i].service_number}' , 
         '${data.collections[i].seat_no}' ,
          '${data.collections[i].passenger_name}',
          '${data.collections[i].base_fare}',
          '${data.collections[i].gst}', 
          '${data.collections[i].discount}' ,
           '${data.collections[i].branch_agent_commission}' ,
          '${data.collections[i].net_ticket_amount}'  ,
       '${data.collections[i].booked_by}'  ,
       '${data.collections[i].remarks}'  ,  
       '${data.collections[i].travel_date}'   , 
       '${data.collections[i].booking_source}' , 
       '${date}');`;

    MUL_QRY_TO_EXEC = MUL_QRY_TO_EXEC + QRY_TO_EXEC;
  }

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      MUL_QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, MUL_QRY_TO_EXEC, cntxtDtls);
  }
};
exports.getbookingsdatahisdatewiseMdl = function (callback) {
  var cntxtDtls = "in getbookingsdatahisdatewiseMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * from samanvidata where d_in=0  and date='${date}' order by id desc`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getbookingselecteddateswiseMdl = function (data, callback) {
  var cntxtDtls = "in getbookingselecteddateswiseMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * 
FROM samanvidata 
WHERE d_in = 0 
  AND date BETWEEN '${data.fromdate}' AND '${data.todate}' 
ORDER BY id DESC `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getcollectionagentdataMdl = function (data, callback) {
  var cntxtDtls = "in getcollectionagentdataMdl";
  var QRY_TO_EXEC = ` SELECT * from samanvidata where d_in=0 And assigned_id='${data.user_id}' And (agentsubmit_acnt = 0 OR agentsubmit_acnt = 3)  order by id desc ; `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getaccountantsnamesMdl = function (callback) {
  var cntxtDtls = "in getaccountantsnamesMdl";
  var QRY_TO_EXEC = `SELECT * from users where d_in=0 and usertype='3'  order by id desc`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getcollectionagenanalysisdataMdl = function (data, callback) {
  var cntxtDtls = "in getcollectionagenanalysisdataMdl";
  var QRY_TO_EXEC = ` SELECT(select count(*) from samanvidata where d_in='0' and assigned_id='${data.user_id}'and agentsubmit_acnt='0' ) as totalcount, (select sum(finalamount) from samanvidata where d_in='0'and assigned_id='${data.user_id}'and agentsubmit_acnt='0') as assignedamount, (SELECT sum(finalamount) FROM samanvidata WHERE d_in=0 AND assigned_id='${data.user_id}' and agentsubmit_acnt='1') as assignedtoaccnt, ((SELECT sum(finalamount) FROM samanvidata WHERE d_in=0 AND  assigned_id='${data.user_id}')-(SELECT sum(finalamount) FROM samanvidata WHERE d_in=0 AND assigned_id='${data.user_id}' and agentsubmit_acnt='1') )as blncamount`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getcollectiondatadatewiseMdl = function (data, callback) {
  var cntxtDtls = "in getcollectiondatadatewiseMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * FROM samanvidata  WHERE d_in = 0 and assigned_id='${data.user_id}' and date ='${date}'ORDER BY id DESC `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getcollectiondataondatesMdl = function (data, callback) {
  var cntxtDtls = "in getcollectiondataondatesMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * FROM samanvidata WHERE d_in = 0  AND date BETWEEN '${data.fromdate}' AND '${data.todate}' And   assigned_id='${data.user_id}' ORDER BY id DESC `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// The payments that settled a trip's dues. Shared by the trip lists.
var TRIP_PAID_REFS_SQL = `-- Which payment settled the trip's dues: "V261212051:1450:2026-12-12:Name|AP00003:500:2026-12-13:Name", one
  -- entry per paid line - the Payables voucher, or the Already Paid mark - with
  -- what was paid of it. Off the filed expense rows and the trip's own voucher.
  NULLIF(CONCAT_WS('|',
    (SELECT GROUP_CONCAT(CONCAT(COALESCE(l.c_number, (SELECT CONCAT('AP', LPAD(ap.id, 5, '0')) FROM payables_already_paid ap WHERE ap.source_table = 'expensive_details' AND ap.source_id = e.id AND ap.undone_at IS NULL ORDER BY ap.id DESC LIMIT 1), 'Paid'), ':', e.payment, ':', COALESCE((SELECT LEFT(pv.voucherdate, 10) FROM mainvoucher_t pv WHERE pv.c_number = l.c_number AND pv.d_in = 0 ORDER BY pv.id DESC LIMIT 1), (SELECT DATE_FORMAT(ap.marked_at, '%Y-%m-%d') FROM payables_already_paid ap WHERE ap.source_table = 'expensive_details' AND ap.source_id = e.id AND ap.undone_at IS NULL ORDER BY ap.id DESC LIMIT 1), ''), ':', e.expensives) ORDER BY e.id SEPARATOR '|')
       FROM expensive_details e LEFT JOIN payables_settled_links l ON l.source_table = 'expensive_details' AND l.source_id = e.id
      WHERE e.c_number = t.c_number AND e.d_in = 0 AND e.isedited > 0 AND e.payment > 0),
    (SELECT GROUP_CONCAT(CONCAT(COALESCE(l.c_number, NULLIF(x.payables_settled_by, ''), (SELECT CONCAT('AP', LPAD(ap.id, 5, '0')) FROM payables_already_paid ap WHERE ap.source_table = 'mainvoucher_subt' AND ap.source_id = x.id AND ap.undone_at IS NULL ORDER BY ap.id DESC LIMIT 1), 'Paid'), ':', x.payment, ':', COALESCE((SELECT LEFT(pv.voucherdate, 10) FROM mainvoucher_t pv WHERE pv.c_number = COALESCE(l.c_number, NULLIF(x.payables_settled_by, '')) AND pv.d_in = 0 ORDER BY pv.id DESC LIMIT 1), (SELECT DATE_FORMAT(ap.marked_at, '%Y-%m-%d') FROM payables_already_paid ap WHERE ap.source_table = 'mainvoucher_subt' AND ap.source_id = x.id AND ap.undone_at IS NULL ORDER BY ap.id DESC LIMIT 1), ''), ':', x.expensives) ORDER BY x.id SEPARATOR '|')
       FROM mainvoucher_subt x LEFT JOIN payables_settled_links l ON l.source_table = 'mainvoucher_subt' AND l.source_id = x.id
      WHERE x.c_number = t.voucher_number AND t.voucher_number <> '' AND x.d_in = 0 AND x.isedited > 0 AND x.payment > 0)
  ), '') AS paid_refs,`;

// Every Debit / Credit ledger line of a trip with its amount, '|' separated in
// the same order: the trip's voucher lines when it has one, otherwise the rows
// its expense filed in expensive_details. Shared by the trip lists.
var TRIP_LEDGER_LINES_SQL = `COALESCE(
    (SELECT GROUP_CONCAT(x.expensives ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Debit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(e.expensives ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Debit%' AND e.d_in = 0)
  ) AS debit_lines_names,
  COALESCE(
    (SELECT GROUP_CONCAT(x.amount ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Debit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(e.amount ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Debit%' AND e.d_in = 0)
  ) AS debit_lines_amounts,
  COALESCE(
    (SELECT GROUP_CONCAT(x.expensives ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Credit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(e.expensives ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Credit%' AND e.d_in = 0)
  ) AS credit_lines_names,
  COALESCE(
    (SELECT GROUP_CONCAT(x.amount ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Credit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(COALESCE(e.credit_amount, e.amount) ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Credit%' AND e.d_in = 0)
  ) AS credit_lines_amounts,
${TRIP_PAID_REFS_SQL}`;

exports.getexpensesMdl = function (data, callback) {
  var cntxtDtls = "in getexpensesMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `
  SELECT
  t.*,
  t.id AS trip_creation_id,
  COALESCE(NULLIF(d1.nickname, ''), d1.driver_name, t.driver1_name) AS driver1_name,
  COALESCE(NULLIF(d2.nickname, ''), d2.driver_name, t.driver2_name) AS driver2_name,
  COALESCE(h.helper_name, t.helper_name) AS helper_name,
  COALESCE(s.fullName, t.conductor_name) AS conductor_name,
  CASE
    WHEN t.paid_to_type = 'driver' THEN COALESCE(NULLIF(d3.nickname, ''), d3.driver_name, t.paid_to_name)
    WHEN t.paid_to_type = 'helper' THEN COALESCE(h2.helper_name, t.paid_to_name)
    WHEN t.paid_to_type = 'staff' THEN COALESCE(s2.fullName, t.paid_to_name)
    ELSE t.paid_to_name
  END AS paid_to_name,
  te.driver1Beta AS exp_driver1_beta, te.driveronesalary AS exp_driver1_opt,
  te.driver2Beta AS exp_driver2_beta, te.drivertwosalary AS exp_driver2_opt,
  te.helpersudBeta AS exp_helper_beta, te.helpersalary AS exp_helper_opt,
  te.ConductorsudBeta AS exp_conductor_beta,
  -- parking_amt is a snapshot column added after initial launch; older filed
  -- expenses have NULL there even though the Parking debit row is correctly
  -- stored in expensive_details.  Fall back to that row's amount so the
  -- Others column and Paid To share on the list never drop parking.
  COALESCE(
    te.parking_amt,
    (SELECT SUM(ed_p.amount) FROM expensive_details ed_p
     WHERE ed_p.c_number = t.c_number AND ed_p.d_in = 0
       AND ed_p.amount_type = 'Debit Account'
       AND LOWER(REPLACE(ed_p.expensives, ' ', '')) REGEXP '^parking')
  ) AS exp_parking,
  te.id AS exp_row_id,
  ${TRIP_LEDGER_LINES_SQL}
  -- Extra debit line items (e.g. Wheel Alignment) — everything except the
  -- standard Betas, Salaries and Parking rows, returned as "Name:amount|..." so
  -- the frontend can split and display each one by name.
  (SELECT GROUP_CONCAT(CONCAT(ed.expensives, ':', ed.amount) ORDER BY ed.id SEPARATOR '|')
   FROM expensive_details ed
   WHERE ed.c_number = t.c_number AND ed.d_in = 0
     AND ed.amount_type = 'Debit Account'
     AND LOWER(REPLACE(ed.expensives, ' ', '')) NOT REGEXP '^(betas?|salari|parking)'
  ) AS exp_other_items,
  -- The hire Journal a hired-van trip posts at creation, so the expense screen
  -- can say the charge is already on the books instead of looking empty.
  vd.ledger_id AS hire_debit_ledger_id, vd.expensives AS hire_debit_ledger_name,
  vc.ledger_id AS hire_credit_ledger_id, vc.expensives AS hire_credit_ledger_name,
  -- Off the service route the trip ran: Up/Down for a bus, Pick/Drop for a van.
  COALESCE(NULLIF(t.up_down, ''), dn.up_down) AS up_down, dn.trip_type AS pick_drop,
  ${VAN_STOPS_SQL}
  -- The other services merged into this van trip: No. of Trips counts them.
  (SELECT GROUP_CONCAT(ms.service_no_id ORDER BY ms.id) FROM trip_merged_services ms WHERE ms.trip_id = t.id) AS merged_service_ids,
  (SELECT GROUP_CONCAT(CONCAT(sa.service_no_id, ':', COALESCE(sa.amount, '')) SEPARATOR '|') FROM trip_service_amounts sa WHERE sa.trip_id = t.id) AS service_amounts,
  (SELECT te_r.remarks FROM tripexpenses_data te_r WHERE te_r.c_number = t.c_number AND te_r.d_in = 0 ORDER BY te_r.id DESC LIMIT 1) AS expense_remarks,
  -- The route's rates, so an unfiled trip can show what it is expected to pay.
  dn.driverOneBeta AS rt_driver1_beta, dn.driverTwoBeta AS rt_driver2_beta, dn.helperBeta AS rt_helper_beta, dn.conductorBeta AS rt_conductor_beta, dn.parkingAmount AS rt_parking,
  -- Approval of the trip's voucher (Voucher Approvals), which locks the expense
  -- the same way the trip's own approval does.
  (SELECT mv.status FROM mainvoucher_t mv WHERE mv.c_number = t.voucher_number AND mv.d_in = 0 ORDER BY mv.id DESC LIMIT 1) AS voucher_status${tripAuthSelect()}
FROM
  trip_created t
${tripAuthJoin()}
LEFT JOIN driver_register d1 ON t.driver1_id = d1.id
LEFT JOIN driver_register d2 ON t.driver2_id = d2.id
LEFT JOIN helper_register h ON t.helper_id = h.id
LEFT JOIN staff_register s ON t.conductor_id = s.id
LEFT JOIN driver_register d3 ON t.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON t.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON t.paid_to_id = s2.id
LEFT JOIN tripexpenses_data te ON te.id = (SELECT MAX(te2.id) FROM tripexpenses_data te2 WHERE te2.c_number = t.c_number AND te2.d_in = 0)
LEFT JOIN mainvoucher_subt vd ON vd.c_number = t.voucher_number AND vd.account_type = 'Debit Account' AND vd.d_in = 0
  AND vd.id = (SELECT MIN(x.id) FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type = 'Debit Account' AND x.d_in = 0)
LEFT JOIN mainvoucher_subt vc ON vc.c_number = t.voucher_number AND vc.account_type = 'Credit Account' AND vc.d_in = 0
  AND vc.id = (SELECT MIN(x.id) FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type = 'Credit Account' AND x.d_in = 0)
LEFT JOIN driverone dn ON dn.id = t.service_no_id
WHERE
  t.d_in = '0' AND t.admin_status != '1'
  order by trip_date DESC;
`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getexpensesreportMdl = function (data, callback) {
  var cntxtDtls = "in getexpensesreportMdl";

  console.log(data);
  let check = "";
  if (data.type == "approved") {
    check = ' and admin_status="1"';
  } else {
    check = ' and admin_status= "2"';
  }
  const authorizationGate = tripAuthTable.present && authorizeCol.present
    ? ` AND ((${tripAuthorizersSql}) = 0 OR EXISTS (SELECT 1 FROM trip_authorizations ta WHERE ta.c_number=te.c_number))`
    : '';

  var QRY_TO_EXEC = `SELECT 
    te.*, 
    d1.nickname AS driver1_name,
    d2.nickname AS driver2_name,
    h.helper_name AS helper_name,
    s.fullName AS conductor_name,
    CASE 
    WHEN te.paid_to_type = 'driver' THEN d3.nickname
    WHEN te.paid_to_type = 'helper' THEN h2.helper_name
    WHEN te.paid_to_type = 'staff' THEN s2.fullName
    ELSE NULL
  END AS paid_to_name
  FROM 
    tripexpenses_data te
  LEFT JOIN driver_register d1 ON te.driver1_id = d1.id
  LEFT JOIN driver_register d2 ON te.driver2_id = d2.id
  LEFT JOIN helper_register h ON te.helper_id = h.id
  LEFT JOIN staff_register s ON te.conductor_id = s.id
  LEFT JOIN driver_register d3 ON te.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON te.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON te.paid_to_id = s2.id
  WHERE 
    te.d_in = '0' ${check} ${authorizationGate}`;

  console.log(QRY_TO_EXEC);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deleteexpensesdataMdl = function (data, callback) {
  var cntxtDtls = "in deleteexpensesdataMdl";
  var QRY_TO_EXEC = ` update expenses_data set d_in = '1'  WHERE  id = '${data.index}'`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.maintripexpenseuniquenoMdl = function (callback) {
  var cntxtDtls = "in maintripexpenseuniquenoMdl";
  var QRY_TO_EXEC = `SELECT c_id FROM trip_created  WHERE d_in='0' order by c_id desc limit 1 ;`;
  //console.log()QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletetripexpensesMdl = function (data, callback) {
  var cntxtDtls = "in deletetripexpensesMdl";
  var QRY_TO_EXEC = `
  update tripexpenses_data set d_in = '2'  WHERE  c_number = '${data.c_number}';
  update expensive_details set d_in='2' WHERE c_number = '${data.c_number}';
  `;
  //console.log()QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.adddiagnoptntTstdtsmmdl = function (
  c_id,
  c_number,
  lastid,
  data,
  callback
) {
  var cntxtDtls = "in adddiagnoptntTstdtsmmdl";
  //console.log()data, 1225);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = "";

  var bus_no = data.expensedetails.bus_no;

  var service_no = data.expensedetails.service_no;

  QRY_TO_EXEC = `INSERT INTO expensive_details(serial_no,expensives,amount,bus_no,service_no,child,district_id,mandal_id,subchildtwo,temple_name,village_id,i_ts,staticname,mandal_name,subchildtwo_id,amount_type,c_id,c_number,trip_date,parent_subgroup_id,parent_subchild_id,parent_grp_level,ledger_id,account_type,paid_to_id,paid_to_name,paid_to_type,trip_creation_id) VALUES ?`;
  const values = data.patientsTstdts.map((obj) => [
    lastid,
    obj.d_test_name.temple_name,
    obj.d_test_amount || data.credit.credit_amount,
    bus_no,
    service_no,
    obj.d_test_name.child,
    obj.d_test_name.district_id,
    obj.d_test_name.mandal_id,
    obj.d_test_name.subchildtwo,
    obj.d_test_name.temple_name,
    obj.d_test_name.village_id,
    date,
    obj.d_test_name.staticname,
    obj.d_test_name.mandal_name,
    obj.d_test_name.subchildtwo_id,
    obj.account_name,
    c_id,
    c_number,
    data.expensedetails.trip_date,
    obj.d_test_name.parent_subgroup_id,
    obj.d_test_name.parent_subchild_id,
    obj.d_test_name.parent_grp_level,
    obj.d_test_name.ledger_id,
    obj.account_name,
    data.expensedetails.paid_to_id,
    data.expensedetails.paid_to_name,
    data.expensedetails.paid_to_type,
    data.expensedetails.trip_creation_id,
  ]);
  // Nothing to file: an expense saved without a voucher (nobody paid through
  // the books) carries no ledger rows, and `VALUES ?` with an empty list is a
  // syntax error rather than a no-op.
  if (!values.length) {
    if (callback && typeof callback == "function") return callback(null, { affectedRows: 0 });
    return;
  }
  if (callback && typeof callback == "function")
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      values,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updateadddiagnoptntTstdtsmmdl = function (
  c_id,
  c_number,
  lastid,
  data,
  callback
) {
  var cntxtDtls = "in adddiagnoptntTstdtsmmdl";
  //console.log()data, 1225);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = "";

  var bus_no = data.expensedetails.bus_no;

  var service_no = data.expensedetails.service_no;

  QRY_TO_EXEC = `INSERT INTO expensive_details(serial_no,expensives,amount,bus_no,service_no,child,district_id,mandal_id,subchildtwo,temple_name,village_id,i_ts,staticname,mandal_name,subchildtwo_id,amount_type,c_id,c_number,trip_date,parent_subgroup_id,parent_subchild_id,parent_grp_level,ledger_id,account_type,paid_to_id,paid_to_name,paid_to_type,trip_creation_id) VALUES ?`;
  const values = data.patientsTstdts.map((obj) => [
    lastid,
    obj.d_test_name.temple_name,
    obj.d_test_amount || data.credit.credit_amount,
    bus_no,
    service_no,
    obj.d_test_name.child,
    obj.d_test_name.district_id,
    obj.d_test_name.mandal_id,
    obj.d_test_name.subchildtwo,
    obj.d_test_name.temple_name,
    obj.d_test_name.village_id,
    data.date,
    obj.d_test_name.staticname,
    obj.d_test_name.mandal_name,
    obj.d_test_name.subchildtwo_id,
    obj.account_name,
    data.c_id,
    data.c_number,
    data.expensedetails.trip_date,
    obj.d_test_name.parent_subgroup_id,
    obj.d_test_name.parent_subchild_id,
    obj.d_test_name.parent_grp_level,
    obj.d_test_name.ledger_id,
    obj.account_name,
    data.paid_to_id,
    data.paid_to_name,
    data.paid_to_type,
    data.trip_creation_id,
  ]);
  // Nothing to file: an expense saved without a voucher (nobody paid through
  // the books) carries no ledger rows, and `VALUES ?` with an empty list is a
  // syntax error rather than a no-op.
  if (!values.length) {
    if (callback && typeof callback == "function") return callback(null, { affectedRows: 0 });
    return;
  }
  if (callback && typeof callback == "function")
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      values,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.adddingcreditmmdl = function (c_id, c_number, lastid, data, callback) {
  var cntxtDtls = "in adddingcreditmmdl";
  //console.log()data.credit.credit_name, 1592);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = "";
  var bus_no = data.expensedetails.bus_no;
  var service_no = data.expensedetails.service_no;

  QRY_TO_EXEC = `INSERT INTO expensive_details(serial_no,expensives,amount,amount_type,credit_amount,bus_no,service_no,child,district_id,mandal_id,subchildtwo,temple_name,village_id,i_ts,staticname,mandal_name,subchildtwo_id,c_id,c_number,trip_date,parent_subgroup_id,parent_subchild_id,parent_grp_level,ledger_id,account_type,paid_to_id,paid_to_name,paid_to_type,trip_creation_id) VALUES ?`;
  const values = data.credit.map((obj) => [
    lastid,
    obj.credit_name.temple_name,
    data.patientsTstdts.d_test_amount || obj.credit_amount,
    obj.account_name,
    obj.credit_amount,
    bus_no,
    service_no,
    obj.credit_name.child,
    obj.credit_name.district_id,
    obj.credit_name.mandal_id,
    obj.credit_name.subchildtwo,
    obj.credit_name.temple_name,
    obj.credit_name.village_id,
    date,
    obj.credit_name.staticname,
    obj.credit_name.mandal_name,
    obj.credit_name.subchildtwo_id,
    c_id,
    c_number,
    data.expensedetails.trip_date,
    obj.credit_name.parent_subgroup_id,
    obj.credit_name.parent_subchild_id,
    obj.credit_name.parent_grp_level,
    obj.credit_name.ledger_id,
    obj.account_name,
    data.expensedetails.paid_to_id,
    data.expensedetails.paid_to_name,
    data.expensedetails.paid_to_type,
    data.expensedetails.trip_creation_id,
  ]);
  //console.log()QRY_TO_EXEC, 1619);

  // Nothing to file: an expense saved without a voucher (nobody paid through
  // the books) carries no ledger rows, and `VALUES ?` with an empty list is a
  // syntax error rather than a no-op.
  if (!values.length) {
    if (callback && typeof callback == "function") return callback(null, { affectedRows: 0 });
    return;
  }
  if (callback && typeof callback == "function")
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      values,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updateadddingcreditmmdl = function (
  c_id,
  c_number,
  lastid,
  data,
  callback
) {
  var cntxtDtls = "in adddingcreditmmdl";
  //console.log()data.credit.credit_name, 1592);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = "";
  var bus_no = data.expensedetails.bus_no;
  var service_no = data.expensedetails.service_no;

  QRY_TO_EXEC = `INSERT INTO expensive_details(serial_no,expensives,amount,amount_type,credit_amount,bus_no,service_no,child,district_id,mandal_id,subchildtwo,temple_name,village_id,i_ts,staticname,mandal_name,subchildtwo_id,c_id,c_number,trip_date,parent_subgroup_id,parent_subchild_id,parent_grp_level,ledger_id,account_type,paid_to_id,paid_to_name,paid_to_type,trip_creation_id) VALUES ?`;
  const values = data.credit.map((obj) => [
    lastid,
    obj.credit_name.temple_name,
    data.patientsTstdts.d_test_amount || obj.credit_amount,
    obj.account_name,
    obj.credit_amount,
    bus_no,
    service_no,
    obj.credit_name.child,
    obj.credit_name.district_id,
    obj.credit_name.mandal_id,
    obj.credit_name.subchildtwo,
    obj.credit_name.temple_name,
    obj.credit_name.village_id,
    data.date,
    obj.credit_name.staticname,
    obj.credit_name.mandal_name,
    obj.credit_name.subchildtwo_id,
    data.c_id,
    data.c_number,
    data.expensedetails.trip_date,
    obj.credit_name.parent_subgroup_id,
    obj.credit_name.parent_subchild_id,
    obj.credit_name.parent_grp_level,
    obj.credit_name.ledger_id,
    obj.account_name,
    data.paid_to_id,
    data.paid_to_name,
    data.paid_to_type,
    data.trip_creation_id,
  ]);
  //console.log()QRY_TO_EXEC, 1619);

  // Nothing to file: an expense saved without a voucher (nobody paid through
  // the books) carries no ledger rows, and `VALUES ?` with an empty list is a
  // syntax error rather than a no-op.
  if (!values.length) {
    if (callback && typeof callback == "function") return callback(null, { affectedRows: 0 });
    return;
  }
  if (callback && typeof callback == "function")
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      values,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updatefunction = function (c_id, c_number, data, callback) {
  //console.log()data, 15589);

  var cntxtDtls = "in updatefunction";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `update trip_created set status = '1',grantotal='${data.expensedetails.grandtotal}',salary_beta_tot_amount='${data.total_salary_beta}',total_amount='${data.total_amount}',c_id='${c_id}',c_number='${c_number}'  WHERE  id = '${data.expensedetails.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.editupdatefunction = function (c_id, c_number, data, callback) {
  //console.log()data, 15589);

  var cntxtDtls = "in updatefunction";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `update trip_created set status = '1',grantotal='${data.expensedetails.grandtotal}',salary_beta_tot_amount='${data.total_salary_beta}',total_amount='${data.total_amount}',c_id='${data.c_id}',c_number='${data.c_number}'  WHERE  id = '${data.expensedetails.id}'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getexpensesfiltere = function (data, callback) {
  var cntxtDtls = "in getexpensesfiltere";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  // Same shape as the unfiltered list (display names off the registers, the
  // filed amounts off the expense row) so the page renders both alike.
  var QRY_TO_EXEC = `SELECT
  t.*,
  t.id AS trip_creation_id,
  COALESCE(NULLIF(d1.nickname, ''), d1.driver_name, t.driver1_name) AS driver1_name,
  COALESCE(NULLIF(d2.nickname, ''), d2.driver_name, t.driver2_name) AS driver2_name,
  COALESCE(h.helper_name, t.helper_name) AS helper_name,
  COALESCE(s.fullName, t.conductor_name) AS conductor_name,
  CASE
    WHEN t.paid_to_type = 'driver' THEN COALESCE(NULLIF(d3.nickname, ''), d3.driver_name, t.paid_to_name)
    WHEN t.paid_to_type = 'helper' THEN COALESCE(h2.helper_name, t.paid_to_name)
    WHEN t.paid_to_type = 'staff' THEN COALESCE(s2.fullName, t.paid_to_name)
    ELSE t.paid_to_name
  END AS paid_to_name,
  te.driver1Beta AS exp_driver1_beta, te.driveronesalary AS exp_driver1_opt,
  te.driver2Beta AS exp_driver2_beta, te.drivertwosalary AS exp_driver2_opt,
  te.helpersudBeta AS exp_helper_beta, te.helpersalary AS exp_helper_opt,
  te.ConductorsudBeta AS exp_conductor_beta,
  -- parking_amt is a snapshot column added after initial launch; older filed
  -- expenses have NULL there even though the Parking debit row is correctly
  -- stored in expensive_details.  Fall back to that row's amount so the
  -- Others column and Paid To share on the list never drop parking.
  COALESCE(
    te.parking_amt,
    (SELECT SUM(ed_p.amount) FROM expensive_details ed_p
     WHERE ed_p.c_number = t.c_number AND ed_p.d_in = 0
       AND ed_p.amount_type = 'Debit Account'
       AND LOWER(REPLACE(ed_p.expensives, ' ', '')) REGEXP '^parking')
  ) AS exp_parking,
  te.id AS exp_row_id,
  ${TRIP_LEDGER_LINES_SQL}
  -- Extra debit line items (e.g. Wheel Alignment) — everything except the
  -- standard Betas, Salaries and Parking rows, returned as "Name:amount|..." so
  -- the frontend can split and display each one by name.
  (SELECT GROUP_CONCAT(CONCAT(ed.expensives, ':', ed.amount) ORDER BY ed.id SEPARATOR '|')
   FROM expensive_details ed
   WHERE ed.c_number = t.c_number AND ed.d_in = 0
     AND ed.amount_type = 'Debit Account'
     AND LOWER(REPLACE(ed.expensives, ' ', '')) NOT REGEXP '^(betas?|salari|parking)'
  ) AS exp_other_items,
  -- The hire Journal a hired-van trip posts at creation, so the expense screen
  -- can say the charge is already on the books instead of looking empty.
  vd.ledger_id AS hire_debit_ledger_id, vd.expensives AS hire_debit_ledger_name,
  vc.ledger_id AS hire_credit_ledger_id, vc.expensives AS hire_credit_ledger_name,
  -- Off the service route the trip ran: Up/Down for a bus, Pick/Drop for a van.
  COALESCE(NULLIF(t.up_down, ''), dn.up_down) AS up_down, dn.trip_type AS pick_drop,
  ${VAN_STOPS_SQL}
  -- The other services merged into this van trip: No. of Trips counts them.
  (SELECT GROUP_CONCAT(ms.service_no_id ORDER BY ms.id) FROM trip_merged_services ms WHERE ms.trip_id = t.id) AS merged_service_ids,
  (SELECT GROUP_CONCAT(CONCAT(sa.service_no_id, ':', COALESCE(sa.amount, '')) SEPARATOR '|') FROM trip_service_amounts sa WHERE sa.trip_id = t.id) AS service_amounts,
  (SELECT te_r.remarks FROM tripexpenses_data te_r WHERE te_r.c_number = t.c_number AND te_r.d_in = 0 ORDER BY te_r.id DESC LIMIT 1) AS expense_remarks,
  -- The route's rates, so an unfiled trip can show what it is expected to pay.
  dn.driverOneBeta AS rt_driver1_beta, dn.driverTwoBeta AS rt_driver2_beta, dn.helperBeta AS rt_helper_beta, dn.conductorBeta AS rt_conductor_beta, dn.parkingAmount AS rt_parking,
  -- Approval of the trip's voucher (Voucher Approvals), which locks the expense
  -- the same way the trip's own approval does.
  (SELECT mv.status FROM mainvoucher_t mv WHERE mv.c_number = t.voucher_number AND mv.d_in = 0 ORDER BY mv.id DESC LIMIT 1) AS voucher_status${tripAuthSelect()}
FROM trip_created t
${tripAuthJoin()}
LEFT JOIN driver_register d1 ON t.driver1_id = d1.id
LEFT JOIN driver_register d2 ON t.driver2_id = d2.id
LEFT JOIN helper_register h ON t.helper_id = h.id
LEFT JOIN staff_register s ON t.conductor_id = s.id
LEFT JOIN driver_register d3 ON t.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON t.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON t.paid_to_id = s2.id
LEFT JOIN tripexpenses_data te ON te.id = (SELECT MAX(te2.id) FROM tripexpenses_data te2 WHERE te2.c_number = t.c_number AND te2.d_in = 0)
LEFT JOIN mainvoucher_subt vd ON vd.c_number = t.voucher_number AND vd.account_type = 'Debit Account' AND vd.d_in = 0
  AND vd.id = (SELECT MIN(x.id) FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type = 'Debit Account' AND x.d_in = 0)
LEFT JOIN mainvoucher_subt vc ON vc.c_number = t.voucher_number AND vc.account_type = 'Credit Account' AND vc.d_in = 0
  AND vc.id = (SELECT MIN(x.id) FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type = 'Credit Account' AND x.d_in = 0)
LEFT JOIN driverone dn ON dn.id = t.service_no_id
WHERE t.d_in = 0 AND t.trip_date BETWEEN '${data.fromdate}' AND '${data.todate}'
ORDER BY t.id DESC`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// Why a filed trip expense may no longer be edited or deleted, or '' when it
// may: the trip is approved, or its voucher is approved in Voucher Approvals.
exports.tripExpenseLockMdl = function (c_number, callback) {
  sqldb.query(
    "SELECT t.admin_status, (SELECT mv.status FROM mainvoucher_t mv WHERE mv.c_number = t.voucher_number AND mv.d_in = 0 ORDER BY mv.id DESC LIMIT 1) AS voucher_status, t.voucher_number FROM trip_created t WHERE t.c_number = ? AND t.d_in = 0 LIMIT 1",
    [String(c_number || '')], function (err, rows) {
      if (err) return callback(err);
      var r = rows && rows[0];
      if (!r) return callback(null, '');
      if (Number(r.admin_status) === 1) return callback(null, 'This trip is approved - its expense can no longer be changed');
      if (Number(r.admin_status) === 2) return callback(null, 'This trip was rejected - reopen it in Trip Approvals before changing its expense');
      if (Number(r.voucher_status) === 1) return callback(null, 'Voucher ' + r.voucher_number + ' for this trip is already approved - reopen it in Voucher Approvals before changing the expense');
      callback(null, '');
    });
};

exports.deleteexpenseMdl = function (data, callback) {
  var cntxtDtls = "in deleteexpenseMdl";

  var QRY_TO_EXEC = `
  update tripexpenses_data set d_in = '1',delete_by_id='${data.delete_by_id}',delete_by_name='${data.delete_by_name}',delete_by_date='${data.delete_by_date}'  WHERE  c_number = '${data.c_number}';
  update expensive_details set d_in='1' WHERE c_number = '${data.c_number}';
  update trip_created set d_in='1' WHERE c_number = '${data.c_number}';
  `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getexpensesreportsfiltereMdl = function (data, callback) {
  var cntxtDtls = "in getexpensesreportsfiltereMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  let check2 = "";

  if (data.fromdate != "" && data.todate != "") {
    check2 = `  AND trip_date BETWEEN '${data.fromdate}' AND '${data.todate}' `;
  }

  let check = "";
  if (data.type == "1") {
    check = " and admin_status=1";
  } else {
    check = " and admin_status=2";
  }

  const authorizationGate = tripAuthTable.present && authorizeCol.present
    ? ` AND ((${tripAuthorizersSql}) = 0 OR EXISTS (SELECT 1 FROM trip_authorizations ta WHERE ta.c_number=tripexpenses_data.c_number))`
    : '';

  var QRY_TO_EXEC = `SELECT * FROM tripexpenses_data WHERE d_in = 0  ${check2}  ${check} ${authorizationGate} ORDER BY id DESC `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getbusseraching = function (data, callback) {
  var cntxtDtls = "in getbusseraching";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * FROM trip_created WHERE d_in = 0  AND bus_no = '${data.bus_no}' ORDER BY id DESC `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getaccountantanalysisdatas = function (data, callback) {
  var cntxtDtls = "in getaccountantanalysisdatas";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT 
    (
     (SELECT COALESCE(SUM(amount), 0) FROM cashreceipts 
      WHERE user_id = '${data.user_id}' AND status = '2') 
     - 
     (SELECT COALESCE(SUM(amount), 0) FROM expenses_data 
      WHERE user_id = '${data.user_id}' AND status = '2')) AS current_balance,


    (SELECT COALESCE(SUM(amount), 0) FROM cashreceipts 
     WHERE user_id = '${data.user_id}' AND status = '1') AS additional_income,


    (SELECT COALESCE(SUM(amount), 0) FROM expenses_data 
     WHERE user_id = '${data.user_id}' AND status = '1') AS expenses_amount,


    ((SELECT COALESCE(SUM(amount), 0) FROM cashreceipts 
      WHERE user_id = '${data.user_id}' AND status = '1') 
     - 
     (SELECT COALESCE(SUM(amount), 0) FROM expenses_data 
      WHERE user_id = '${data.user_id}' AND status = '1')) AS balance_amount;`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getserviceseraching = function (data, callback) {
  var cntxtDtls = "in getserviceseraching";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = `SELECT * FROM trip_created WHERE d_in = 0  AND service_no = '${data.service_no}' ORDER BY id DESC `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getpatientDiagnosticTestsmmdl = function (data, callback) {
  var cntxtDtls = "in getpatientDiagnosticTestsmmdl";
  var QRY_TO_EXEC = `SELECT 
    a.id AS expense_id,
    a.serial_no,
    a.expensives,
    a.amount,
    a.bus_no,
    a.service_no,
    b.driveronebeta,
    b.driveronebeta_payment,
    b.driveronesalary,
    b.driverone_payment,
    b.drivertwobeta,
    b.drivertwobeta_payment,
    b.drivertwosalary,
    b.drivertwo_payment,
    b.helperbeta,
    b.helperbeta_payment,
    b.helpersalary,
    b.helper_payment
FROM 
    expensive_details AS a
JOIN 
    tripexpenses_data AS b
ON 
    a.serial_no = b.id
WHERE 
    a.d_in = '0' 
AND 
    a.serial_no = '${data.group_id}';
`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// exports.addledgerpostmaindataMdl = function (data, callback) {
//     var cntxtDtls = "in addledgerpostmaindataMdl";
//     //console.log()data,1380);
//     var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
//     var dta = {
//         selectedasset: data.selectedasset,
//         user_id: data.user_id,
//         usr_nm: data.usr_nm,
//         i_ts: date,
//     }
//     //console.log()dta, 334);
//     var QRY_TO_EXEC = `insert into addledger set ?;`;
//     //console.log()QRY_TO_EXEC, 336)
//     if (callback && typeof callback == "function")
//         dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, dta, cntxtDtls, function (err, results) {
//             callback(err, results);
//             return;
//         });
//     else
//         return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
// };

// exports.addledgerpostsubdataMdl = function (data, p_id, callback) {
//     var cntxtDtls = "in addledgerpostsubdataMdl";
//     //console.log()data, 1403);
//     var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");
//     var baseQuery = "INSERT INTO addledger_sub ";
//     var columns = ['subType', 'user_id', 'lastinsertid', 'usr_nm', 'selectedasset', 'inputs', 'i_ts', 'asset_type'];
//     var valueRows = [];
//     if (data.assetform.liabilitySubType && data.assetform.liabilitySubType === 'group' && data.assetform.liabilityInputs && data.assetform.liabilityInputs.length > 0) {
//         let inputData = data.assetform.liabilityInputs.filter(input => input !== null);
//         inputData.forEach(function (input) {
//             var row = [
//                 data.assetform.liabilitySubType,
//                 data.user_id,
//                 p_id,
//                 data.usr_nm,
//                 data.selectedLiability.asset_name,
//                 input,
//                 date,
//                 'Liabilities'
//             ];
//             valueRows.push(row);
//         });
//     } else {
//         let inputData = data.assetform.inputs.filter(input => input !== null);
//         inputData.forEach(function (input) {
//             var row = [
//                 data.assetform.subType,
//                 data.user_id,
//                 p_id,
//                 data.usr_nm,
//                 data.selectedasset.asset_name,
//                 input,
//                 date,
//                 'Assets'
//             ];
//             valueRows.push(row);
//         });
//     }
//     baseQuery += `(${columns.join(', ')}) VALUES ?`;
//     //console.log()"Generated Query:", baseQuery);
//     //console.log()"Values to Insert:", valueRows);
//     dbutil.execupdateQuery(sqldb, baseQuery, [valueRows], cntxtDtls, function (err, results) {
//         if (err) {
//             //console.log()"Error executing query:", err);
//             callback(err, null);
//         } else {
//             //console.log()"Query executed successfully:", results);
//             callback(null, results);
//         }
//     });
// };
exports.addledgerpostsubdataMdl = function (data, p_id, callback) {
  var cntxtDtls = "in addledgerpostsubdataMdl";
  //console.log()data, 1403);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");
  var baseQuery = "INSERT INTO addledger_sub ";
  var columns = [
    "subType",
    "user_id",
    "lastinsertid",
    "usr_nm",
    "selectedasset",
    "inputs",
    "i_ts",
    "asset_type",
  ];
  var valueRows = [];

  // Check for valid liabilityInputs if liabilitySubType is 'group'
  if (
    (data.assetform.liabilitySubType &&
      data.assetform.liabilitySubType === "group") ||
    data.assetform.liabilitySubType === "ledger"
  ) {
    if (
      data.assetform.liabilityInputs &&
      data.assetform.liabilityInputs.length > 0
    ) {
      let inputData = data.assetform.liabilityInputs.filter(
        (input) => input !== null
      );
      //console.log()"Filtered Liability Inputs:", inputData, 1468);
      inputData.forEach(function (input) {
        var row = [
          data.assetform.liabilitySubType,
          data.user_id,
          p_id,
          data.usr_nm,
          data.selectedLiability.asset_name,
          input,
          date,
          "EQUITIES AND LIABILITIES",
        ];
        valueRows.push(row);
      });
    } else {
      //console.log()"No valid liability inputs found.");
    }
  } else {
    // Handle assets (if liabilitySubType is not 'group')
    if (data.assetform.inputs && data.assetform.inputs.length > 0) {
      let inputData = data.assetform.inputs.filter((input) => input !== null);
      //console.log()"Filtered Asset Inputs:", inputData);
      inputData.forEach(function (input) {
        var row = [
          data.assetform.subType,
          data.user_id,
          p_id,
          data.usr_nm,
          data.selectedasset.asset_name,
          input,
          date,
          "ASSETS",
        ];
        valueRows.push(row);
      });
    } else {
      //console.log()"No valid asset inputs found.");
    }
  }

  // Check if valueRows is empty
  if (valueRows.length === 0) {
    //console.log()"No data to insert. valueRows is empty.");
    callback("No data to insert", null);
    return; // Exit early if no data to insert
  }

  // Create the SQL query
  baseQuery += `(${columns.join(", ")}) VALUES ?`;

  //console.log()"Generated Query:", baseQuery);
  //console.log()"Values to Insert:", valueRows);

  // Execute the query
  dbutil.execupdateQuery(
    sqldb,
    baseQuery,
    [valueRows],
    cntxtDtls,
    function (err, results) {
      if (err) {
        //console.log()"Error executing query:", err);
        callback(err, null);
      } else {
        //console.log()"Query executed successfully:", results);
        callback(null, results);
      }
    }
  );
};

exports.addledgerpostmaindataMdl = function (data, callback) {
  var cntxtDtls = "in addledgerpostmaindataMdl";
  //console.log()"Received data:", data);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    user_id: data.user_id,
    usr_nm: data.usr_nm,
    i_ts: date,
  };
  if (
    data.selectedasset &&
    data.selectedasset !== "null" &&
    data.selectedasset !== ""
  ) {
    dta.selectedasset = data.selectedasset.asset_name; // If selectedasset is valid, use it
  } else if (
    data.selectedLiability &&
    data.selectedLiability !== "null" &&
    data.selectedLiability !== ""
  ) {
    dta.selectedasset = data.selectedLiability.asset_name; // If selectedasset is invalid, use selectedLiability
  } else {
    //console.log()"Error: Both selectedasset and selectedLiability are null or invalid.");
    return;
  }
  //console.log()"Data to insert:", dta);

  if (!dta.selectedasset || !dta.user_id || !dta.usr_nm) {
    //console.log()"Error: Missing required data fields. Cannot insert into database.");
    return; // Prevent query execution if required fields are missing
  }

  // SQL query to insert data into the `addledger` table
  var QRY_TO_EXEC = `INSERT INTO addledger SET ?;`;
  //console.log()"Generated Query: ", QRY_TO_EXEC);

  // Execute the query and handle callback
  if (callback && typeof callback === "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        if (err) {
          console.error("Error executing query:", err); // Log error if query fails
        } else {
          //console.log()"Query executed successfully. Results:", results); // Log success if query is successful
        }
        callback(err, results); // Pass error and results to the callback
      }
    );
  } else {
    // If no callback, execute the query without callback
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.addprofitlosspostsubdataMdl = function (data, p_id, callback) {
  var cntxtDtls = "in addprofitlosspostsubdataMdl";
  //console.log()data, 1403);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");
  var baseQuery = "INSERT INTO addprofitloss_sub ";
  var columns = [
    "subType",
    "user_id",
    "lastinsertid",
    "usr_nm",
    "selectedasset",
    "inputs",
    "i_ts",
    "asset_type",
  ];
  var valueRows = [];

  // Check for valid liabilityInputs if liabilitySubType is 'group'
  if (
    (data.assetform.liabilitySubType &&
      data.assetform.liabilitySubType === "group") ||
    data.assetform.liabilitySubType === "ledger"
  ) {
    if (
      data.assetform.liabilityInputs &&
      data.assetform.liabilityInputs.length > 0
    ) {
      let inputData = data.assetform.liabilityInputs.filter(
        (input) => input !== null
      );
      //console.log()"Filtered Liability Inputs:", inputData, 1468);
      inputData.forEach(function (input) {
        var row = [
          data.assetform.liabilitySubType,
          data.user_id,
          p_id,
          data.usr_nm,
          data.selectedLiability.asset_name,
          input,
          date,
          "EXPENSES",
        ];
        valueRows.push(row);
      });
    } else {
      //console.log()"No valid liability inputs found.");
    }
  } else {
    // Handle assets (if liabilitySubType is not 'group')
    if (data.assetform.inputs && data.assetform.inputs.length > 0) {
      let inputData = data.assetform.inputs.filter((input) => input !== null);
      //console.log()"Filtered Asset Inputs:", inputData);
      inputData.forEach(function (input) {
        var row = [
          data.assetform.subType,
          data.user_id,
          p_id,
          data.usr_nm,
          data.selectedasset.asset_name,
          input,
          date,
          "INCOME",
        ];
        valueRows.push(row);
      });
    } else {
      //console.log()"No valid asset inputs found.");
    }
  }

  // Check if valueRows is empty
  if (valueRows.length === 0) {
    //console.log()"No data to insert. valueRows is empty.");
    callback("No data to insert", null);
    return; // Exit early if no data to insert
  }

  // Create the SQL query
  baseQuery += `(${columns.join(", ")}) VALUES ?`;

  //console.log()"Generated Query:", baseQuery);
  //console.log()"Values to Insert:", valueRows);

  // Execute the query
  dbutil.execupdateQuery(
    sqldb,
    baseQuery,
    [valueRows],
    cntxtDtls,
    function (err, results) {
      if (err) {
        //console.log()"Error executing query:", err);
        callback(err, null);
      } else {
        //console.log()"Query executed successfully:", results);
        callback(null, results);
      }
    }
  );
};

exports.addprofitlosspostsubdatachildMdl = function (data, p_id, callback) {
  var cntxtDtls = "in addprofitlosspostsubdatachildMdl";
  //console.log()data, 1403);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");
  var baseQuery = "INSERT INTO addprofitlosschild";
  var columns = [
    "subType",
    "user_id",
    "lastinsertid",
    "usr_nm",
    "selectedasset",
    "inputs",
    "i_ts",
    "asset_type",
    "child",
  ];
  var valueRows = [];
  // Check for valid liabilityInputs if liabilitySubType is 'group'
  // if (data.assetform.liabilitySubType && data.assetform.liabilitySubType === 'group' || data.assetform.liabilitySubType === 'ledger') {
  //     if (data.assetform.liabilityInputs && data.assetform.liabilityInputs.length > 0) {
  //         let inputData = data.assetform.liabilityInputs.filter(input => input !== null);
  //         //console.log()"Filtered Liability Inputs:", inputData,1468);
  //         inputData.forEach(function (input) {
  //             var row = [
  //                 data.assetform.liabilitySubType,
  //                 data.user_id,
  //                 p_id,
  //                 data.usr_nm,
  //                 data.selectedLiability.asset_name,
  //                 input,
  //                 date,
  //                 'Expense',
  //                 data.childdata
  //             ];
  //             valueRows.push(row);
  //         });
  //     } else {
  //         //console.log()"No valid liability inputs found.");
  //     }
  // }
  // else {
  if (data.assetform.inputs && data.assetform.inputs.length > 0) {
    let inputData = data.assetform.inputs.filter((input) => input !== null);
    //console.log()"Filtered Asset Inputs:", inputData);
    inputData.forEach(function (input) {
      var row = [
        data.assetform.subType,
        data.user_id,
        p_id,
        data.usr_nm,
        data.selectedasset.asset_name,
        input,
        date,
        "INCOME",
        data.childdata,
      ];
      valueRows.push(row);
    });
  } else {
    //console.log()"No valid asset inputs found.");
  }
  // }

  // Check if valueRows is empty
  if (valueRows.length === 0) {
    //console.log()"No data to insert. valueRows is empty.");
    callback("No data to insert", null);
    return; // Exit early if no data to insert
  }

  // Create the SQL query
  baseQuery += `(${columns.join(", ")}) VALUES ?`;

  //console.log()"Generated Query:", baseQuery);
  //console.log()"Values to Insert:", valueRows);

  // Execute the query
  dbutil.execupdateQuery(
    sqldb,
    baseQuery,
    [valueRows],
    cntxtDtls,
    function (err, results) {
      if (err) {
        //console.log()"Error executing query:", err);
        callback(err, null);
      } else {
        //console.log()"Query executed successfully:", results);
        callback(null, results);
      }
    }
  );
};

exports.addprofitlosspostmaindataMdl = function (data, callback) {
  var cntxtDtls = "in addprofitlosspostmaindataMdl";
  //console.log()"Received data:", data);
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    user_id: data.user_id,
    usr_nm: data.usr_nm,
    i_ts: date,
  };
  if (
    data.selectedasset &&
    data.selectedasset !== "null" &&
    data.selectedasset !== ""
  ) {
    dta.selectedasset = data.selectedasset.asset_name; // If selectedasset is valid, use it
  } else if (
    data.selectedLiability &&
    data.selectedLiability !== "null" &&
    data.selectedLiability !== ""
  ) {
    dta.selectedasset = data.selectedLiability.asset_name; // If selectedasset is invalid, use selectedLiability
  } else {
    //console.log()"Error: Both selectedasset and selectedLiability are null or invalid.");
    return;
  }
  //console.log()"Data to insert:", dta);
  if (!dta.selectedasset || !dta.user_id || !dta.usr_nm) {
    //console.log()"Error: Missing required data fields. Cannot insert into database.");
    return; // Prevent query execution if required fields are missing
  }

  // SQL query to insert data into the `addledger` table
  var QRY_TO_EXEC = `INSERT INTO addprofitloss SET ?;`;
  //console.log()"Generated Query: ", QRY_TO_EXEC);

  // Execute the query and handle callback
  if (callback && typeof callback === "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        if (err) {
          console.error("Error executing query:", err); // Log error if query fails
        } else {
          //console.log()"Query executed successfully. Results:", results); // Log success if query is successful
        }
        callback(err, results); // Pass error and results to the callback
      }
    );
  } else {
    // If no callback, execute the query without callback
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};
exports.getassetsdropdownMdl = function (data, callback) {
  var cntxtDtls = "in getassetsdropdownMdl";
  var QRY_TO_EXEC = `select * from assets_t where d_in='0' order by asset_name`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.addassetpostdataMdl = function (data, callback) {
  var cntxtDtls = "in addassetpostdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    asset_name: data.asset_name,
    user_id: data.user_id,
    usr_nm: data.usr_nm,
    i_ts: date,
    asset_main: "ASSETS",
  };
  //console.log()dta, 334);

  var QRY_TO_EXEC = `insert into assets_t set ?;`;

  //console.log()QRY_TO_EXEC, 336)
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.selectedassetdropdowndataMdl = function (data, callback) {
  var cntxtDtls = "in selectedassetdropdowndataMdl";
  //console.log()data, 1677);

  var QRY_TO_EXEC = `select * from addledger_sub where d_in='0' and  selectedasset='${data.selectedAsset}' and asset_type='${data.asset_main}' order by id desc`;
  //console.log()QRY_TO_EXEC, 1674);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getliablitiesdropdownMdl = function (callback) {
  var cntxtDtls = "in getliablitiesdropdownMdl";
  var QRY_TO_EXEC = `select * from liablities_t where d_in='0' order by asset_name`;
  //console.log()QRY_TO_EXEC, 1688);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addliablitypostdataMdl = function (data, callback) {
  var cntxtDtls = "in addliablitypostdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    asset_name: data.asset_name,
    user_id: data.user_id,
    usr_nm: data.usr_nm,
    i_ts: date,
    asset_main: "Liabilities",
  };
  //console.log()dta, 334);

  var QRY_TO_EXEC = `insert into liablities_t set ?;`;

  //console.log()QRY_TO_EXEC, 336)
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addincomepostdataMdl = function (data, callback) {
  var cntxtDtls = "in addincomepostdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    asset_name: data.asset_name,
    user_id: data.user_id,
    usr_nm: data.usr_nm,
    i_ts: date,
    asset_main: "INCOME",
  };
  //console.log()dta, 334);

  var QRY_TO_EXEC = `insert into income_t set ?;`;

  //console.log()QRY_TO_EXEC, 336)
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.addexpensepostdataMdl = function (data, callback) {
  var cntxtDtls = "in addexpensepostdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var dta = {
    asset_name: data.asset_name,
    user_id: data.user_id,
    usr_nm: data.usr_nm,
    i_ts: date,
    asset_main: "Expense",
  };
  //console.log()dta, 334);

  var QRY_TO_EXEC = `insert into expense_t set ?;`;

  //console.log()QRY_TO_EXEC, 336)
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getincomedropdownMdl = function (data, callback) {
  var cntxtDtls = "in getincomedropdownMdl";
  var QRY_TO_EXEC = `select * from income_t where d_in='0' order by asset_name`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.selectedprofitsdropdowndataMdl = function (data, callback) {
  var cntxtDtls = "in selectedprofitsdropdowndataMdl";
  //console.log()data, 1677);

  var QRY_TO_EXEC = `select * from addprofitloss_sub where d_in='0' and  selectedasset='${data.selectedAsset}' and asset_type='${data.asset_main}' order by id desc`;
  //console.log()QRY_TO_EXEC, 1853);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.selectedprofitsdropdownmaindatagetchildMdl = function (data, callback) {
  var cntxtDtls = "in selectedprofitsdropdownmaindatagetchildMdl";
  //console.log()data, 1677);

  var QRY_TO_EXEC = `select * from addprofitlosschild where d_in='0' and  child='${data.childdata}' order by id desc`;
  //console.log()QRY_TO_EXEC, 1853);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.subchildselectedprofitsdropdownmaindatagetchildMdl = function (
  data,
  callback
) {
  var cntxtDtls = "in subchildselectedprofitsdropdownmaindatagetchildMdl";
  //console.log()data, 1677);

  var QRY_TO_EXEC = `select * from addprofitlosschild where d_in='0' and  child='${data.childdata}' order by id desc`;
  //console.log()QRY_TO_EXEC, 1853);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getexpensesdropdownMdl = function (callback) {
  var cntxtDtls = "in getexpensesdropdownMdl";
  var QRY_TO_EXEC = `select * from expense_t where d_in='0' order by asset_name`;
  //console.log()QRY_TO_EXEC, 1688);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getallstfdrivhelpMdl = function (callback) {
  var cntxtDtls = "in getallstfdrivhelpMdl";
  var QRY_TO_EXEC = `SELECT id AS paid_to_id, COALESCE(NULLIF(nickname, ''), driver_name) AS paid_to_name, 'driver' AS paid_to_type, ledger_id
FROM driver_register
WHERE d_in = 0

UNION ALL

SELECT id AS paid_to_id, fullName AS paid_to_name, 'staff' AS paid_to_type, ledger_id
FROM staff_register
WHERE d_in = 0

UNION ALL

SELECT id AS paid_to_id, helper_name AS paid_to_name, 'helper' AS paid_to_type, ledger_id
FROM helper_register
WHERE d_in = 0;`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

//courtcases start
exports.alldistrictsgetmdl = function (data, callback) {
  var cntxtDtls = "in alldistrictsgetmdl";
  var QRY_TO_EXEC = `select * from mainmastersadd where d_in=0  order by districtnm ASC;`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.Duplicatecheckdistrictsmdl = function (data, callback) {
  var cntxtDtls = "in Duplicatecheckdistrictsmdl";
  var QRY_TO_EXEC = `select * from mainmastersadd where d_in=0 and districtnm='${data.districtnm}';`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.postdistrictsdatamdl = function (data, callback) {
  var cntxtDtls = "in postdistrictsdatamdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    districtnm: data.districtnm,
    i_ts: date,
  };
  var QRY_TO_EXEC = `insert into mainmastersadd SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.dltdistrictsdatamdl = function (data, callback) {
  var cntxtDtls = "in dltdistrictsdatamdl";
  var m = [data.id];
  var QRY_TO_EXEC = `update mainmastersadd set d_in=1 where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.editdistrictsdatamdl = function (data, callback) {
  var cntxtDtls = "in editdistrictsdatamdl";
  var m = [data.districtnm, data.id];
  var QRY_TO_EXEC = `update mainmastersadd set districtnm=? where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.DuplicatecheckMandalsmdl = function (data, callback) {
  var cntxtDtls = "in DuplicatecheckMandalsmdl";
  //console.log()data, 5168);
  var QRY_TO_EXEC = `select * from mainmastersgroup where d_in=0 and mandal_name='${data.mandal_name}' and district_id='${data.district_id}';`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.submitMandalsDataMdl = function (data, callback) {
  var cntxtDtls = "in submitMandalsDataMdl";
  var curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    district_id: data.district_id,
    mandal_name: data.mandal_name,
    i_ts: curDate,
    staticentry: data.district_name,
  };
  var QRY_TO_EXEC = `insert into mainmastersgroup set ?;`;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getallmandaldataMdl = function (data, callback) {
  var cntxtDtls = "in getallmandaldataMdl";
  var QRY_TO_EXEC = `SELECT m.*,d.districtnm as district_name from mainmastersgroup as m JOIN mainmastersadd as d ON d.id=m.district_id where m.d_in=0 and d.d_in=0  order by m.id desc`;

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.editmandalsMdl = function (data, callback) {
  var cntxtDtls = "in editmandalsMdl";
  var m = [data.district_id, data.mandal_name, data.id];
  var QRY_TO_EXEC = `update mainmastersgroup set district_id=?,mandal_name=? where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deletemandalsMdl = function (data, callback) {
  var cntxtDtls = "in deletemandalsMdl";
  var m = [data.id];
  var QRY_TO_EXEC = `update mainmastersgroup set d_in=1 where id=?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getallchilddatadataMdl = function (data, callback) {
  var cntxtDtls = "in getallchilddatadataMdl";
  //console.log()data, 5242)
  // var r;
  // if(data.role_type == 0){
  //     r=``
  // }
  // else{
  //     r=`and m.district_id='${data.district_id}'`
  // }
  var QRY_TO_EXEC = `SELECT * from mainmasterssubgroup  where d_in=0 and mandal_id='${data.mandal_id}'  order by id desc`;
  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
//Villages

exports.Duplicatecheckvillagesmdl = function (data, callback) {
  var cntxtDtls = "in Duplicatecheckvillagesmdl";
  var QRY_TO_EXEC = `select * from mainmasterssubgroup where d_in=0 and village_name='${data.village_name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitVillagesDataMdl = function (data, callback) {
  var cntxtDtls = "in submitVillagesDataMdl";
  var curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    district_id: data.district_id,
    mandal_id: data.mandal_id,
    village_name: data.village_name,
    i_ts: curDate,
    staticentry: data.district_name,
  };
  var QRY_TO_EXEC = `insert into mainmasterssubgroup set ?;`;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getallvillagedataMdl = function (data, callback) {
  var cntxtDtls = "in getallvillagedataMdl";

  var QRY_TO_EXEC = `SELECT v.*,m.mandal_name,d.districtnm as district_name FROM mainmasterssubgroup as v JOIN mainmastersgroup as m ON v.mandal_id=m.id JOIN mainmastersadd as d on v.district_id=d.id WHERE v.d_in=0 and m.d_in=0 and d.d_in=0  order by v.id desc`;

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.editvillagesmdl = function (data, callback) {
  var cntxtDtls = "in editvillagesmdl";
  var m = [data.district_id, data.mandal_id, data.village_name, data.id];
  var QRY_TO_EXEC = `update mainmasterssubgroup set district_id=?,mandal_id =?,village_name=? where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.deletevillagesMdl = function (data, callback) {
  var cntxtDtls = "in deletevillagesMdl";
  var m = [data.id];
  var QRY_TO_EXEC = `update mainmasterssubgroup set d_in=1 where id=?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.Duplicatechecktemplesmdl = function (data, callback) {
  var cntxtDtls = "in Duplicatechecktemplesmdl";
  //console.log()data, 5391);
  var QRY_TO_EXEC = `select * from mainmasterssubchild where d_in=0 and temple_name='${data.temple_name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getallTemplesdataMdl = function (data, callback) {
  var cntxtDtls = "in getallTemplesdataMdl";

  var QRY_TO_EXEC = `select t.*,d.districtnm,m.mandal_name from mainmasterssubchild as t left JOIN mainmastersadd as d ON t.district_id=d.id left JOIN mainmastersgroup as m ON m.id=t.mandal_id where t.d_in=0 and d.d_in=0 and m.d_in=0  order by t.id desc;`;

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitTemplesMdl = function (data, callback) {
  var cntxtDtls = "in submitTemplesMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    temple_name: data.temple_name,
    district_id: data.district_id,
    mandal_id: data.mandal_id,
    entry_by: data.entry_by,
    child: data.child.village_name,
    village_id: data.child.id,
    i_ts: date,
    mandal_name: data.mandal_name,
    staticentry: data.district_name,
  };
  var QRY_TO_EXEC = `insert into mainmasterssubchild SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletetempleMdl = function (data, callback) {
  var cntxtDtls = "in deletetempleMdl";
  var m = [data.id];
  var QRY_TO_EXEC = `update mainmasterssubchild set d_in=1 where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.editTemplesMdl = function (data, callback) {
  var cntxtDtls = "in editTemplesMdl";
  var m = [data.temple_name, data.district_id, data.mandal_id, data.id];
  var QRY_TO_EXEC = `update mainmasterssubchild set temple_name=?,district_id=?,mandal_id=? where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.submitfinaldataMdl = function (data, callback) {
  var cntxtDtls = "in submitfinaldataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  // var dta = {
  //     temple_name: data.temple_name.temple_name,
  //     district_id: data.district_id,
  //     mandal_id: data.mandal_id,
  //     entry_by: data.entry_by,
  //     child: data.child.village_name,
  //     village_id: data.child.id,
  //     temple_id: data.temple_name.id,
  //     i_ts:date
  // };
  var dta = {
    temple_name: data.ledger.temple_name,
    district_id: data.ledger.district_id,
    mandal_id: data.ledger.mandal_id,
    entry_by: data.entry_by,
    child: data.ledger.village_name,
    village_id: data.ledger.village_id,
    temple_id: data.ledger.id,
    i_ts: date,
    amount: data.amount,
    date: data.date,
  };
  var QRY_TO_EXEC = `insert into mainmastersoveralldata SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getmainallchilddatadataMdl = function (data, callback) {
  var cntxtDtls = "in getmainallchilddatadataMdl";
  //console.log()data, 5484)
  // var r;
  // if(data.role_type == 0){
  //     r=``
  // }
  // else{
  //     r=`and m.district_id='${data.district_id}'`
  // }
  var QRY_TO_EXEC = `SELECT * from mainmasterssubchild  where d_in=0 and village_id='${data.id}'  order by id desc`;
  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getmainmasterchildsubseconddataMdl = function (data, callback) {
  var cntxtDtls = "in getmainmasterchildsubseconddataMdl";
  //console.log()data, 5484)
  // var r;
  // if(data.role_type == 0){
  //     r=``
  // }
  // else{
  //     r=`and m.district_id='${data.district_id}'`
  // }
  var QRY_TO_EXEC = `SELECT * from mainmasterssubchild  where d_in=0 and village_id='${data.id}'  order by id desc`;
  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.Duplicatechecksubchildtwomainmastermdl = function (data, callback) {
  var cntxtDtls = "in Duplicatechecksubchildtwomainmastermdl";
  //console.log()data, 5391);
  var QRY_TO_EXEC = `select * from mainmasterssubchildtwo where d_in=0 and temple_name='${data.temple_name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.submitsubchildtwomainmastersMdl = function (data, callback) {
  var cntxtDtls = "in submitsubchildtwomainmastersMdl";
  //console.log()data, 5533);

  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    temple_name: data.temple_name,
    district_id: data.district_id,
    staticname: data.district_name,
    mandal_id: data.mandal_id,
    mandal_name: data.mandal_name,
    entry_by: data.entry_by,
    child: data.child.village_name,
    village_id: data.child.id,
    i_ts: date,
    subchildtwo: data.subchildtwo.temple_name,
    subchildtwo_id: data.subchildtwo.id,
  };
  var QRY_TO_EXEC = `insert into mainmasterssubchildtwo SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getsubchildtworeportdataMdl = function (data, callback) {
  var cntxtDtls = "in getsubchildtworeportdataMdl";

  var QRY_TO_EXEC = `select * from mainmasterssubchildtwo  where d_in=0 order by id desc;`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getledgerdatadropdownMdl = function (data, callback) {
  var cntxtDtls = "in getledgerdatadropdownMdl";
  var QRY_TO_EXEC = `select *,mainmasterssubchildtwo.id as ledger_id from mainmasterssubchildtwo where d_in=0 order by temple_name ASC;`;
  //console.log()QRY_TO_EXEC, 50078);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getexpensetripledgerdataMdl = function (callback) {
  var cntxtDtls = "in getexpensetripledgerdataMdl";

  var QRY_TO_EXEC = `SELECT *,mainmasterssubchildtwo.id as ledger_id from mainmasterssubchildtwo where d_in=0 order by temple_name desc`;
  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getvouchermodaldataMdl = function (data, callback) {
  var cntxtDtls = "in getvouchermodaldataMdl";

  var QRY_TO_EXEC = `SELECT * from  mainvoucher_t where d_in=0 and c_number='${data.serviceNo}';
        SELECT * FROM mainvoucher_subt where c_number = '${data.serviceNo}' and d_in=0;
        `;

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// Bank bulk-payment file: for the given vouchers, every debit line that settles
// a Staff / Driver / Helper payable, with that person's bank details (looked up
// through the ledger_id each register keeps). Lines for any other ledger come
// back with has_person=0 so the page can list them as skipped.
exports.getbankbulkpaymentsMdl = function (data, callback) {
  var cntxtDtls = "in getbankbulkpaymentsMdl";
  var cNumbers = Array.isArray(data && data.c_numbers) ? data.c_numbers.filter(Boolean) : [];
  if (!cNumbers.length) return callback(null, []);
  var QRY = `SELECT s.c_number, s.ledger_id, s.amount, s.description,
      COALESCE(l.temple_name, '') AS ledger_name,
      p.person_type, p.account_holder_name, p.account_number, p.ifsc_code
    FROM mainvoucher_subt s
    LEFT JOIN mainmasterssubchildtwo l ON l.id = s.ledger_id
    LEFT JOIN (
      SELECT ledger_id, 'Staff' AS person_type, accountHolderName AS account_holder_name, accountNumber AS account_number, ifscCode AS ifsc_code FROM staff_register WHERE d_in=0 AND ledger_id IS NOT NULL
      UNION ALL
      SELECT ledger_id, 'Driver', account_holder_name, account_number, ifsc_code FROM driver_register WHERE d_in=0 AND ledger_id IS NOT NULL
      UNION ALL
      SELECT ledger_id, 'Helper', account_holder_name, account_number, ifsc_code FROM helper_register WHERE d_in=0 AND ledger_id IS NOT NULL
    ) p ON p.ledger_id = s.ledger_id
    WHERE s.d_in=0 AND s.account_type='Debit Account' AND s.c_number IN (?)
    ORDER BY s.c_number, s.id`;
  dbutil.execupdateQuery(sqldb, QRY, [cNumbers], cntxtDtls, function (err, rows) {
    callback(err, rows || []);
  });
};

exports.getallemployeesdropdownvoucherentryMdl = function (callback) {
  var cntxtDtls = "in getallemployeesdropdownvoucherentryMdl";
  var QRY_TO_EXEC = `select *,id as staff_id,"staff" as "type" from staff_register where  d_in='0' order by id desc;select *,id as staff_id, "helper" as "type" from  helper_register where  d_in='0' order by id desc;select *,id as staff_id,"driver" as "type" from  driver_register where  d_in='0' order by id desc`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// tripexpenses_data.opt_driver1_id / opt_driver2_id / opt_helper_id are INT
// columns and parking_amt is DECIMAL, but the INSERTs below build their VALUES
// by string interpolation and wrapped all four in quotes. An unfilled seat sends
// '', which MySQL in strict mode rejects for a numeric column ("Incorrect
// integer value: ''"), failing the whole INSERT — the trip expense then comes
// back as a 500 and nothing is saved. Every filing sends '' for all three opt_*
// ids now that opting is recorded on the seat itself rather than as a second
// person, so this was not an edge case: it broke filing outright.
function sqlIntOrNull(v) {
  if (v === undefined || v === null || String(v).trim() === '') return 'NULL';
  var n = parseInt(String(v).trim(), 10);
  return isNaN(n) ? 'NULL' : String(n);
}
function sqlNumOrNull(v) {
  if (v === undefined || v === null || String(v).trim() === '') return '0';
  var n = Number(String(v).trim());
  return isNaN(n) ? '0' : String(n);
}

exports.updateadddiagnoptntDtsmmdl = function (c_id, c_number, data, callback) {
  var cntxtDtls = "in adddiagnoptntDtsmmdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var QRY_TO_EXEC = `insert into tripexpenses_data(date,
		driveronebeta,driver1Beta,driveronesalary,driverone_payment,drivertwobeta,driver2Beta,drivertwosalary,drivertwo_payment ,helperbeta,helpersudBeta,helpersalary,conductor_beta,ConductorsudBeta,conductor_salary,helper_payment,bus_no,service_no,driver1_name,driver2_name,helper_name,amount,status,user_id,usr_nm,driveronebeta_payment,drivertwobeta_payment,helperbeta_payment,tot_salary,tot_beta,tot_salary_beta,total_amount,trip_date,trip_for,c_id,c_number,paid_to_id,paid_to_name,paid_to_type,trip_creation_id,driver1_id,driver2_id,helper_id,conductor_id,conductor_name,updatedby_id,updatedby_name,updatedby_date,service_no_id,trip_for_id,remarks,opt_driver1_id,opt_driver1_name,opt_driver2_id,opt_driver2_name,opt_helper_id,opt_helper_name,parking_amt)values( '${data.date}',
		'${data.expensedetails.driveronebeta}' , '${data.expensedetails.driveronesalary}','${data.expensedetails.driveronesudsalary}' , '${data.expensedetails.driverone_payment}' ,
		 '${data.expensedetails.drivertwobeta}' , '${data.expensedetails.drivertwosalary}','${data.expensedetails.drivertwosudsalary}', '${data.expensedetails.drivertwo_payment}','${data.expensedetails.helperbeta}','${data.expensedetails.helpersalary}',
     '${data.expensedetails.helpersudsalary}','${data.expensedetails.conductorbeta}','${data.expensedetails.conductorsalary}','${data.expensedetails.conductorudsalary}','${data.expensedetails.helper_payment}','${data.expensedetails.bus_no}','${data.expensedetails.service_no}','${data.expensedetails.driver1_name}','${data.expensedetails.driver2_name}','${data.expensedetails.helper_name}','${data.expensedetails.grandtotal}','1','${data.expensedetails.user_id}','${data.expensedetails.named}','${data.expensedetails.driveronebeta_payment}','${data.expensedetails.drivertwobeta_payment}','${data.expensedetails.helperbeta_payment}','${data.total_salary}','${data.total_beta}','${data.total_salary_beta}','${data.total_amount}','${data.expensedetails.trip_date}','${data.expensedetails.trip_for}','${data.c_id}','${data.c_number}','${data.paid_to_id}','${data.paid_to_name}','${data.paid_to_type}','${data.trip_creation_id}','${data.driver1_id}','${data.driver2_id}','${data.helper_id}','${data.conductor_id}','${data.expensedetails.conductor_name}','${data.updatedby_id}','${data.updatedby_nm}','${data.updatedby_date}','${data.service_no_id}','${data.trip_for_id}','${data.remarks}',${sqlIntOrNull(data.expensedetails.opt_driver1_id)},'${data.expensedetails.opt_driver1_name || ''}',${sqlIntOrNull(data.expensedetails.opt_driver2_id)},'${data.expensedetails.opt_driver2_name || ''}',${sqlIntOrNull(data.expensedetails.opt_helper_id)},'${data.expensedetails.opt_helper_name || ''}',${sqlNumOrNull(data.expensedetails.parking_amt)})`;

  console.log(QRY_TO_EXEC, 3645);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// Whether the trip already has a live expense filing (header in
// tripexpenses_data or ledger lines in expensive_details). /addexpensesdetails
// only ever inserts, so a second Submit used to file the lines a second time.
exports.tripExpenseAlreadyFiledMdl = function (c_number, callback) {
  dbutil.execupdateQuery(sqldb,
    "SELECT (SELECT COUNT(*) FROM tripexpenses_data WHERE c_number = ? AND d_in = 0) + (SELECT COUNT(*) FROM expensive_details WHERE c_number = ? AND d_in = 0) AS n",
    [String(c_number || ''), String(c_number || '')], "in tripExpenseAlreadyFiledMdl",
    function (err, rows) { callback(err, !err && rows && rows[0] && Number(rows[0].n) > 0); });
};

exports.adddiagnoptntDtsmmdl = function (c_id, c_number, data, callback) {
  var cntxtDtls = "in adddiagnoptntDtsmmdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var QRY_TO_EXEC = `insert into tripexpenses_data(date,
		driveronebeta,driver1Beta,driveronesalary,driverone_payment,drivertwobeta,	driver2Beta,drivertwosalary,drivertwo_payment ,helperbeta,helpersudBeta,helpersalary,conductor_beta,ConductorsudBeta,conductor_salary,helper_payment,bus_no,service_no,driver1_name,driver2_name,helper_name,amount,status,user_id,usr_nm,driveronebeta_payment,drivertwobeta_payment,helperbeta_payment,tot_salary,tot_beta,tot_salary_beta,total_amount,trip_date,trip_for,c_id,c_number,paid_to_id,paid_to_name,paid_to_type,trip_creation_id,driver1_id,driver2_id,helper_id,conductor_id,conductor_name,service_no_id,trip_for_id,remarks,opt_driver1_id,opt_driver1_name,opt_driver2_id,opt_driver2_name,opt_helper_id,opt_helper_name,parking_amt)values( '${date}',
		'${data.expensedetails.driveronebeta}' , '${data.expensedetails.driveronesalary}','${data.expensedetails.driveronesudsalary}' , '${data.expensedetails.driverone_payment}' ,
		 '${data.expensedetails.drivertwobeta}' , '${data.expensedetails.drivertwosalary}','${data.expensedetails.drivertwosudsalary}', '${data.expensedetails.drivertwo_payment}','${data.expensedetails.helperbeta}','${data.expensedetails.helpersalary}',
     '${data.expensedetails.helpersudsalary}','${data.expensedetails.conductorbeta}','${data.expensedetails.conductorsalary}','${data.expensedetails.conductorudsalary}','${data.expensedetails.helper_payment}','${data.expensedetails.bus_no}','${data.expensedetails.service_no}','${data.expensedetails.driver1_name}','${data.expensedetails.driver2_name}','${data.expensedetails.helper_name}','${data.expensedetails.grandtotal}','1','${data.expensedetails.user_id}','${data.expensedetails.named}','${data.expensedetails.driveronebeta_payment}','${data.expensedetails.drivertwobeta_payment}','${data.expensedetails.helperbeta_payment}','${data.total_salary}','${data.total_beta}','${data.total_salary_beta}','${data.total_amount}','${data.expensedetails.trip_date}','${data.expensedetails.trip_for}','${c_id}','${c_number}','${data.expensedetails.paid_to_id}','${data.expensedetails.paid_to_name}','${data.expensedetails.paid_to_type}','${data.expensedetails.trip_creation_id}','${data.expensedetails.driver1_id}','${data.expensedetails.driver2_id}','${data.expensedetails.helper_id}','${data.expensedetails.conductor_id}','${data.expensedetails.conductor_name}','${data.service_no_id}','${data.trip_for_id}','${data.remarks}',${sqlIntOrNull(data.expensedetails.opt_driver1_id)},'${data.expensedetails.opt_driver1_name || ''}',${sqlIntOrNull(data.expensedetails.opt_driver2_id)},'${data.expensedetails.opt_driver2_name || ''}',${sqlIntOrNull(data.expensedetails.opt_helper_id)},'${data.expensedetails.opt_helper_name || ''}',${sqlNumOrNull(data.expensedetails.parking_amt)})`;
  //console.log()1531, QRY_TO_EXEC);

  console.log(QRY_TO_EXEC);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.driverdata = function (callback) {
  var cntxtDtls = "in driverdata";
  var QRY_TO_EXEC = `select *,driver_register.nickname as driver_name from  driver_register
 where  d_in='0' `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};


var TRIP_FIELD_LABELS = {
  bus_no: 'Bus No', driver1_name: 'Driver 1', driver2_name: 'Driver 2',
  helper_name: 'Helper', conductor_name: 'Conductor',
  trip_run_status: 'Status', hirer_name: 'Hirer',
};

exports.tripcreated = function (c_id, c_number, data, callback) {
  // Get current time in milliseconds
  const now = new Date();

  // Convert to IST (UTC+05:30)
  const istTime = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);

  // Format as YYYY-MM-DD HH:mm:ss
  const year = istTime.getUTCFullYear();
  const month = String(istTime.getUTCMonth() + 1).padStart(2, "0");
  const day = String(istTime.getUTCDate()).padStart(2, "0");
  const hours = String(istTime.getUTCHours()).padStart(2, "0");
  const minutes = String(istTime.getUTCMinutes()).padStart(2, "0");
  const seconds = String(istTime.getUTCSeconds()).padStart(2, "0");

  const formattedDate = `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;

  console.log(formattedDate);

  var cntxtDtls = "in tripcreated";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD");
  var QRY_TO_EXEC = ``;
  //console.log()QRY_TO_EXEC);

  if (data.type == "add") {
    QRY_TO_EXEC = `insert into  trip_created (bus_no,service_no,optreg,driver1_name,optreg1,driver2_name,optreg2,helper_name,conductor_name,cts,trip_date,trip_for,trip_for_id,service_no_id,paid_to_id,paid_to_name,paid_to_type,remarks,created_id,created_name,driver1_id,driver2_id,conductor_id,helper_id,c_id,c_number) VALUES('${data.bus_no}','${data.service_no}',
  '${data.optreg}','${data.driver1_name}','${data.optreg1}','${data.driver2_name}','${data.optreg2}','${data.helper_name}','${data.conductor_name}','${formattedDate}','${data.trip_date}','${data.trip_for}','${data.trip_for_id}','${data.service_no_id}','${data.paid_to_id}','${data.paid_to_name}','${data.paid_to_type}','${data.remarks}','${data.created_id}','${data.created_name}','${data.driver1_id}','${data.driver2_id}','${data.conductor_id}','${data.helper_id}','${c_id}','${c_number}')`;

    console.log(QRY_TO_EXEC, 3820);

    if (callback && typeof callback == "function")
      dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
        callback(err, results);
        return;
      });
    else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
    return;
  }

  // ── Edit: select-before → update → diff bus/driver/helper/conductor →
  // log a trip_edit_history row if anything actually changed. Mirrors
  // updatebusnumber's history-logging pattern above.
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };
  // Only fields the edit actually sends are compared: Trip Expenses sends no
  // status or hirer, and diffing those against "missing" logged a false
  // "Status: 'Running' -> '—'" on every filing.
  var trackedFields = {};
  ['bus_no', 'driver1_name', 'driver2_name', 'helper_name', 'conductor_name', 'trip_run_status', 'hirer_name'].forEach(function (k) {
    if (data[k] !== undefined && String(data[k]) !== 'undefined') trackedFields[k] = data[k];
  });

  sqldb.query(`SELECT bus_no, driver1_name, driver1_id, driver2_name, helper_name, conductor_name, trip_run_status, hirer_name, phone_number, booking_amount, opt_driver1_name, opt_driver1_mobile, trip_date, vehicle_type, status, voucher_number, c_number, service_no_id FROM trip_created WHERE id = ?`, [data.id], function (selErr, rows) {
    // A column this server's trip_created does not have (an older table than the
    // van work added to) used to be swallowed here into `before = {}`. That did
    // two bad things at once: the filed-van lock below read an empty `before`,
    // saw no vehicle_type, and waved the edit through; then the UPDATE died on
    // the same missing column and the screen got a bare 500 with the reason
    // visible only in this process's log. Report it instead.
    if (selErr) { callback(selErr, null); return; }
    var before = (rows && rows[0]) ? rows[0] : {};
    // The Amount and Remarks are what Trip Creation entered. Filing or approving the
    // expense (Trip Expenses' save, source 'expense') never rewrites it: the
    // ledgers posted carry their own amounts.
    // Nor its Remarks: the expense keeps its own (tripexpenses_data.remarks).
    if (data.source === 'expense') { delete data.booking_amount; delete data.remarks; }

    // A merged van trip's Amount is the total of its services' own amounts
    // (trip_service_amounts). An edit opened from one service's row
    // (amount_scope 'service') types that service's amount: it alone changes
    // and the trip total follows. A trip of one service keeps its own amount
    // in step with the Amount.
    var scopeAmount = function (next) {
      var given = data.booking_amount !== undefined && String(data.booking_amount) !== 'undefined';
      if (String(before.vehicle_type || '') !== 'van' || !given) return next();
      var tid = Number(data.id);
      sqldb.query('SELECT COUNT(*) AS n FROM trip_merged_services WHERE trip_id = ?; SELECT service_no_id, amount FROM trip_service_amounts WHERE trip_id = ?', [tid, tid], function (aErr, rs) {
        if (aErr) return callback(aErr, null);
        var typed = svcAmt(data.booking_amount);
        if (!(Number(rs[0][0] && rs[0][0].n) > 0)) {
          var own = String(data.service_no_id || before.service_no_id || '').trim();
          if (own) data._svcSet = { sid: own, amount: typed };
          return next();
        }
        var sid = String(data.edit_service_no_id || '').trim();
        if (data.amount_scope !== 'service' || !sid) return next();
        var old = null;
        (rs[1] || []).forEach(function (a) { if (String(a.service_no_id).trim() === sid && a.amount != null) old = parseFloat(a.amount) || 0; });
        if (old === null) return next();
        data._svc = { sid: sid, amount: typed };
        data._svcSet = { sid: sid, amount: typed };
        var total = Math.max(0, (parseFloat(before.booking_amount) || 0) - old + (typed || 0));
        data.booking_amount = total ? String(total) : '';
        next();
      });
    };

    // A bus runs one trip a day (a van may run several), so a bus moved onto
    // this trip must not already be on another live bus trip the same date.
    // Answered as a conflict rather than an error so the screen can say which
    // trip has it.
    var guardBus = function (next) {
      var newBus = data.bus_no;
      var releaseBus = /^n\/?a$/i.test(String(newBus || '').trim());
      // A Road Service trip may share its bus with other trips that day.
      var status = data.trip_run_status !== undefined ? data.trip_run_status : before.trip_run_status;
      if (String(status || '').trim() === 'Road Service') return next();
      if (String(before.vehicle_type || '') === 'van' || newBus === undefined || !String(newBus || '') || releaseBus || String(newBus) === String(before.bus_no || '')) return next();
      sqldb.query("SELECT c_number FROM trip_created WHERE d_in = 0 AND trip_date = ? AND bus_no = ? AND (vehicle_type IS NULL OR vehicle_type <> 'van') AND COALESCE(trip_run_status, '') <> 'Road Service' AND id <> ? LIMIT 1",
        [before.trip_date, newBus, Number(data.id)], function (gErr, gRows) {
          if (!gErr && gRows && gRows.length) return callback(null, { affectedRows: 0, conflict: 'Bus ' + newBus + ' is already on trip ' + gRows[0].c_number + ' that day' });
          next();
        });
    };
    // A van trip edited from Trip Creation: once its expense is filed, the van,
    // the driver arrangement (registered / opting) and the Amount are what the
    // posted voucher was built from, so changing any of them here left the
    // voucher standing for a trip that no longer matched it (an opting pay on a
    // hired van, a 1200 hire on a 1500 trip). The expense has to be edited or
    // deleted in Trip Expenses first. Otherwise the same row rules as the Van
    // grid apply. Trip Expenses' own save (source 'expense') re-posts the
    // voucher itself, so it is not held to either check.
    var guardVan = function (next) {
      if (String(before.vehicle_type || '') !== 'van' || data.source === 'expense') return next();
      var eff = function (k) { return data[k] !== undefined ? data[k] : before[k]; };
      var isOpt = function (v) { return /^opting/i.test(String(v == null ? '' : v).trim()); };
      var amt = function (v) { return parseFloat(v) || 0; };
      if (Number(before.status) === 1) {
        var moved = data.bus_no !== undefined && String(data.bus_no || '') !== String(before.bus_no || '');
        var driverChanged = (data.driver1_id !== undefined && String(data.driver1_id || '') !== String(before.driver1_id || ''))
          || (data.driver1_name !== undefined && isOpt(data.driver1_name) !== isOpt(before.driver1_name));
        var amountChanged = data.booking_amount !== undefined && amt(data.booking_amount) !== amt(before.booking_amount);
        var haltChanged = data.trip_run_status !== undefined && (String(data.trip_run_status) === 'Halt') !== (String(before.trip_run_status) === 'Halt');
        if (moved || driverChanged || amountChanged || haltChanged) {
          return callback(null, { affectedRows: 0, conflict: 'The expense for trip ' + (before.c_number || '') + ' is already filed' + (before.voucher_number ? ' under voucher ' + before.voucher_number : '') + '. Edit or delete it in Trip Expenses before changing the van, driver, amount or status.' });
        }
      }
      var busNo = eff('bus_no');
      // A driver may do several van trips a day, on the same van or on
      // different vans, so an edit never refuses a driver for having another
      // trip that date; each trip counts toward their trips for the day.
      var guardDriver = function (then) { then(); };
      guardDriver(function () {
      sqldb.query("SELECT bus_category FROM busses WHERE bus_no = ? AND d_in = 0 LIMIT 1", [busNo || ''], function (bErr, bRows) {
        var hired = !bErr && bRows && bRows[0] && String(bRows[0].bus_category || '') === 'hire';
        var problem = exports.vanTripRowProblem({
          trip_run_status: eff('trip_run_status'), bus_no: busNo, driver1_name: eff('driver1_name'),
          opt_driver1_name: eff('opt_driver1_name'), opt_driver1_mobile: eff('opt_driver1_mobile'),
          hirer_name: eff('hirer_name'), phone_number: eff('phone_number'), booking_amount: eff('booking_amount'),
        }, hired);
        if (problem) return callback(null, { affectedRows: 0, conflict: problem });
        next();
      });
      });
    };
    scopeAmount(function () { guardBus(function () { guardVan(function () {
    // A van edit opened from a Van grid row that changes the van, driver or
    // status moves only that row's service off a trip covering several.
    exports.vanEditRegroup(data, before, function (rgErr, regrouped) {
    if (rgErr) { callback(rgErr, null); return; }
    if (regrouped) { callback(null, regrouped); return; }
    // An ordinary edit that puts a van trip on the same driver and van as
    // another of that day joins the two (one trip per driver per van per day).
    var vanMoved = String(before.vehicle_type || '') === 'van' && data.source !== 'expense' && (function () {
      var eff = function (k) { return data[k] !== undefined && String(data[k]) !== 'undefined' ? data[k] : before[k]; };
      return exports.vanTripKey(Object.assign({}, before, { vehicle_type: 'van' })) !== exports.vanTripKey({ vehicle_type: 'van', trip_run_status: eff('trip_run_status'), bus_no: eff('bus_no'), driver1_name: eff('driver1_name'), driver1_id: eff('driver1_id'), opt_driver1_mobile: eff('opt_driver1_mobile') });
    })();
    var reply = function (results) {
      if (!vanMoved) return callback(null, results);
      exports.foldEditedVanTrip(data.id, data.updatedby_name, function (fErr, msg) {
        if (fErr) console.log('[tripcreated edit] van fold:', fErr.message);
        callback(null, msg ? { affectedRows: 1, regrouped: true, msg: 'Trip updated. ' + msg } : results);
      });
    };
    // Only the fields actually supplied are written. A Bus edit has no
    // hirer_name and a Van edit has no service_no_id, so writing a fixed column
    // list would blank whichever the form didn't show. optreg/optreg1/optreg2
    // stay editable because Trip Expenses stores the per-role beta amounts in
    // them (buildUpdateTripPayload in TripExpensesPage.tsx).
    // Values are escaped - a name containing an apostrophe used to break this
    // query outright.
    var EDITABLE = ['bus_no', 'service_no', 'service_no_id',
      'driver1_name', 'driver1_id', 'driver2_name', 'driver2_id',
      'helper_name', 'helper_id', 'conductor_name', 'conductor_id',
      'optreg', 'optreg1', 'optreg2',
      'opt_driver1_id', 'opt_driver1_name', 'opt_driver1_mobile', 'opt_driver2_id', 'opt_driver2_name', 'opt_helper_id', 'opt_helper_name',
      'trip_date', 'trip_for', 'trip_for_id', 'trip_run_status',
      'paid_to_type', 'paid_to_name', 'paid_to_id',
      'hirer_name', 'phone_number', 'line_code', 'booking_amount', 'remarks', 'up_down',
      'driver1_paid_direct', 'driver2_paid_direct', 'helper_paid_direct', 'conductor_paid_direct',
      'updatedby_id', 'updatedby_name', 'updated_date'];
    // An unset numeric field arrives as '' (the form's empty string), and
    // '' is not a valid INT: MySQL rejects the whole statement with
    // "Incorrect integer value: '' for column trip_created.opt_driver1_id",
    // so saving any trip with no opting driver failed outright. Write NULL
    // for those instead, which is what "not chosen" means here.
    var INT_COLUMNS = ['service_no_id', 'trip_for_id', 'paid_to_id', 'driver1_id',
      'driver2_id', 'helper_id', 'conductor_id', 'opt_driver1_id', 'opt_driver2_id',
      'opt_helper_id', 'booking_amount', 'driver1_paid_direct', 'driver2_paid_direct',
      'helper_paid_direct', 'conductor_paid_direct'];
    var sets = EDITABLE
      // The literal 'undefined' is never a value: it is what a corrupted
      // expense row echoed back from Trip Expenses looks like.
      .filter(function (k) { return data[k] !== undefined && String(data[k]) !== 'undefined'; })
      .map(function (k) {
        var v = data[k];
        if (INT_COLUMNS.indexOf(k) !== -1) {
          if (v === null || String(v).trim() === '') return '`' + k + '` = NULL';
          if (!/^-?\d+(\.\d+)?$/.test(String(v).trim())) {
            return callback(new Error('`trip_created`.`' + k + '` expects a number, got "' + v + '"'), null);
          }
        }
        return '`' + k + "` = '" + esc(v) + "'";
      });
    if (sets.length === 0) { callback(null, { affectedRows: 0 }); return; }
    QRY_TO_EXEC = 'UPDATE trip_created SET ' + sets.join(', ') + ' WHERE id = ' + Number(data.id);

    console.log(QRY_TO_EXEC, 3820);

    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      if (err) { callback(err, results); return; }
      if (!data._svcSet) return afterUpdate(results);
      sqldb.query(SET_SERVICE_AMOUNT_SQL, [Number(data.id), data._svcSet.sid, data._svcSet.amount], function (saErr) {
        if (saErr) console.log('[tripcreated edit] service amount:', saErr.message);
        afterUpdate(results);
      });
    });
    function afterUpdate(results) {
      var changes = [];
      Object.keys(trackedFields).forEach(function (k) {
        var oldV = before[k] == null ? '' : String(before[k]);
        var newV = trackedFields[k] == null ? '' : String(trackedFields[k]);
        if (oldV !== newV) changes.push(`${TRIP_FIELD_LABELS[k] || k}: '${oldV || '—'}' -> '${newV || '—'}'`);
      });

      if (changes.length === 0) { reply(results); return; }

      var histQ = `INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES ('${data.id}', '${esc(data.c_number || '')}', '${esc(changes.join('\n'))}', '${esc(data.updatedby_id)}', '${esc(data.updatedby_name)}')`;
      sqldb.query(histQ, function (histErr) {
        if (histErr) console.log('[tripcreated edit] history log error:', histErr.message);
        reply(results);
      });
    }
    });
    }); }); });
  });
};

// The Van grid's row rules (vanRowReady in TripCreationPage.tsx), kept on the
// server too: the screen blocks these rows, but a stale screen or a direct call
// used to save an own van with no driver, an opting driver with no name or a
// bad mobile, and a hired van with no hirer or amount. Returns the reason a row
// is incomplete, or '' when it is fine. A halted van needs nothing.
// Who a van row's driver is, for one-trip-per-driver-per-day: a registered
// driver by id, an opting driver by the mobile typed for them. '' = no driver
// (a halted row, or nothing picked) - such rows never merge.
exports.vanDriverKey = function (r) {
  var s = function (v) { return String(v == null ? '' : v).trim(); };
  if (String(r.vehicle_type || '') !== 'van' || s(r.trip_run_status) === 'Halt') return '';
  if (/^opting/i.test(s(r.driver1_name))) return s(r.opt_driver1_mobile) ? 'o:' + s(r.opt_driver1_mobile) : '';
  return s(r.driver1_id) && s(r.driver1_id) !== '0' ? 'd:' + s(r.driver1_id) : '';
};
// A driver may drive different vans the same day: each van is a trip of its
// own. Only services of the same driver on the same van fold into one trip.
exports.vanTripKey = function (r) {
  var k = exports.vanDriverKey(r);
  return k ? k + '|v:' + String(r.bus_no == null ? '' : r.bus_no).trim().toUpperCase() : '';
};

// Folds van rows of the same driver on the same van on trip_date into one
// trip (a driver on another van that day gets a trip of their own). Rows in the
// batch merge into an already-saved van trip of that driver and van (UPDATE), or else
// into the first row of the group (which is then inserted carrying _merged).
// The merged trip lists every service ("S1, S2"), keeps each distinct line
// code, adds up the amounts and joins the remarks. A saved trip that is
// already filed/approved cannot be merged into and those rows come back as
// problems instead.
// ── Per-service van amounts (trip_service_amounts) ──
// SQL that records a trip's own service amount from booking_amount when it has
// no merged services yet (its booking_amount is then that one service's).
var SEED_OWN_AMOUNT_SQL = 'INSERT IGNORE INTO trip_service_amounts (trip_id, service_no_id, amount) SELECT t.id, t.service_no_id, t.booking_amount FROM trip_created t WHERE t.id = ? AND COALESCE(t.service_no_id, \'\') <> \'\' AND NOT EXISTS (SELECT 1 FROM trip_merged_services m WHERE m.trip_id = t.id);';
var SET_SERVICE_AMOUNT_SQL = 'INSERT INTO trip_service_amounts (trip_id, service_no_id, amount) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE amount = VALUES(amount);';
var svcAmt = function (v) { var n = parseFloat(v); return isFinite(n) && n > 0 ? n : null; };
exports.SEED_OWN_AMOUNT_SQL = SEED_OWN_AMOUNT_SQL;
exports.SET_SERVICE_AMOUNT_SQL = SET_SERVICE_AMOUNT_SQL;

exports.mergeVanTripsByDriver = function (trip_date, rows, callback) {
  var s = function (v) { return String(v == null ? '' : v).trim(); };
  var joinUniq = function (a, b, sep) {
    var out = [];
    [a, b].forEach(function (v) { s(v).split(sep.trim()).map(function (x) { return x.trim(); }).forEach(function (x) { if (x && out.indexOf(x) < 0) out.push(x); }); });
    return out.join(sep);
  };
  var groups = {}, order = [];
  rows.forEach(function (r) {
    // A Road Service trip stays a trip of its own.
    if (s(r.trip_run_status) === 'Road Service') return;
    var k = exports.vanTripKey(r);
    if (!k) return;
    if (!groups[k]) { groups[k] = []; order.push(k); }
    groups[k].push(r);
  });
  var result = { rows: rows.slice(), merged: 0, mergedInto: [], problems: [] };
  if (!order.length) return callback(null, result);
  var drop = function (r) { result.rows = result.rows.filter(function (x) { return x !== r; }); };
  var who = function (r) { return /^opting/i.test(s(r.driver1_name)) ? (s(r.opt_driver1_name) || 'Opting driver') : (s(r.driver1_name) || 'Driver'); };

  var ids = [], mobiles = [];
  order.forEach(function (k) { var d = k.split('|v:')[0]; if (d.indexOf('d:') === 0) ids.push(d.slice(2)); else mobiles.push(d.slice(2)); });
  // Authorization lives in trip_authorizations (when that table exists).
  var authSel = tripAuthTable.present ? ', (SELECT ta.authorized_at FROM trip_authorizations ta WHERE ta.c_number = t.c_number LIMIT 1) AS authorized_at' : '';
  sqldb.query("SELECT t.id, t.c_number, t.bus_no, t.service_no, t.service_no_id, t.line_code, t.booking_amount, t.remarks, t.driver1_id, t.driver1_name, t.opt_driver1_mobile, t.trip_run_status, t.status, t.admin_status" + authSel + " FROM trip_created t WHERE t.d_in = 0 AND t.vehicle_type = 'van' AND t.trip_date = ? AND (t.trip_run_status IS NULL OR t.trip_run_status NOT IN ('Halt', 'Road Service')) AND (t.driver1_id IN (?) OR (t.driver1_name LIKE 'opting%' AND t.opt_driver1_mobile IN (?))) ORDER BY t.id",
    [trip_date, ids.length ? ids : ['-'], mobiles.length ? mobiles : ['-']], function (err, saved) {
    if (err) return callback(err);
    var savedByKey = {};
    (saved || []).forEach(function (t) {
      var k = exports.vanTripKey(Object.assign({ vehicle_type: 'van' }, t));
      if (k && !savedByKey[k]) savedByKey[k] = t;
    });
    var updates = [];
    order.forEach(function (k) {
      var list = groups[k];
      var target = savedByKey[k];
      // The driver's trip on this van is already filed or approved: it takes no
      // more services, so the new rows make a trip of their own. An authorized
      // one takes them and is authorized again (unauthorizeIfMixed).
      if (target && (Number(target.status) === 1 || Number(target.admin_status) === 1 || Number(target.admin_status) === 2)) target = null;
      var base = target ? null : list[0];
      // Same driver and same van (the key holds both), so every row merges.
      var ok = target ? list : list.slice(1);
      if (!ok.length) return;
      if (target) {
        var t = { service_no: target.service_no, line_code: target.line_code, amount: parseFloat(target.booking_amount) || 0, remarks: target.remarks };
        ok.forEach(function (r) {
          drop(r);
          t.service_no = joinUniq(t.service_no, r.service_no, ', ');
          t.line_code = joinUniq(t.line_code, r.line_code, ', ');
          t.amount += parseFloat(r.booking_amount) || 0;
          t.remarks = joinUniq(t.remarks, r.remarks, ' | ');
        });
        updates.push({ target: target, t: t, services: ok.map(function (r) { return { service_no_id: r.service_no_id, service_no: r.service_no, booking_amount: r.booking_amount }; }) });
        result.merged += ok.length;
        result.mergedInto.push(target.c_number);
      } else {
        base._merged = base._merged || [];
        if (base._own_amount === undefined) base._own_amount = base.booking_amount;
        ok.forEach(function (r) {
          drop(r);
          base.service_no = joinUniq(base.service_no, r.service_no, ', ');
          base.line_code = joinUniq(base.line_code, r.line_code, ', ');
          var sum = (parseFloat(base.booking_amount) || 0) + (parseFloat(r.booking_amount) || 0);
          base.booking_amount = sum ? String(sum) : base.booking_amount;
          base.remarks = joinUniq(base.remarks, r.remarks, ' | ');
          base._merged.push({ service_no_id: r.service_no_id, service_no: r.service_no, booking_amount: r.booking_amount });
        });
        result.merged += ok.length;
      }
    });
    if (!updates.length) return callback(null, result);
    var n = 0, failed = null;
    updates.forEach(function (u) {
      var q = SEED_OWN_AMOUNT_SQL + ' UPDATE trip_created SET service_no = ?, line_code = ?, booking_amount = ?, remarks = ? WHERE id = ?;';
      var p = [u.target.id, u.t.service_no, u.t.line_code || null, u.t.amount || null, u.t.remarks || null, u.target.id];
      u.services.forEach(function (m) {
        q += ' INSERT INTO trip_merged_services (trip_id, trip_date, service_no_id, service_no) VALUES (?, ?, ?, ?);';
        p.push(u.target.id, trip_date, String(m.service_no_id), m.service_no || null);
        q += ' ' + SET_SERVICE_AMOUNT_SQL;
        p.push(u.target.id, String(m.service_no_id), svcAmt(m.booking_amount));
      });
      sqldb.query(q, p, function (e) {
        if (e && !failed) failed = e;
        var fin = function () { if (++n === updates.length) callback(failed, failed ? null : result); };
        if (e || !u.target.authorized_at) return fin();
        unauthorizeIfMixed(sqldb, u.target, false, 'service ' + u.services.map(function (m) { return m.service_no; }).join(', '), 'System', function (e2) {
          if (e2 && !failed) failed = e2;
          fin();
        });
      });
    });
  });
};

exports.vanTripRowProblem = function (r, hired) {
  var s = function (v) { return String(v == null ? '' : v).trim(); };
  var validMobile = function (m) { return /^[6-9]\d{9}$/.test(s(m)); };
  if (s(r.trip_run_status) === 'Halt') return '';
  if (!s(r.bus_no)) return 'Pick the van';
  var opting = /^opting/i.test(s(r.driver1_name));
  if (hired) {
    if (!s(r.hirer_name)) return 'A hired van needs the hirer name';
    if (s(r.phone_number) && !validMobile(r.phone_number)) return 'The hirer mobile must be 10 digits starting 6-9';
    if (!((parseFloat(r.booking_amount) || 0) > 0)) return 'A hired van needs the hire amount';
    return '';
  }
  if (opting) {
    if (!s(r.opt_driver1_name)) return 'An opting driver needs a name';
    if (!validMobile(r.opt_driver1_mobile)) return 'An opting driver needs a 10-digit mobile starting 6-9';
    if (!((parseFloat(r.booking_amount) || 0) > 0)) return 'An opting driver needs the amount';
    return '';
  }
  if (!s(r.driver1_name)) return 'Pick the driver';
  return '';
};

// ── Bulk Trip Creation (date-picker + per-service-route grid) ─────────────────
// Rows without a bus_no (Halt / left blank) are dropped before insert — nothing
// is saved for them. c_number is minted once per batch (fetch max c_id, then
// increment locally per row) and inserted in a single multi-row statement,
// mirroring bulkUploadServiceRoutesMdl's array-of-arrays batch-insert shape.
//
// Ledger/voucher wiring: every row (Bus or Van) can carry its own
// `debit_ledger_id`/`debit_ledger_name` + `credit_ledger_id`/`credit_ledger_name`
// + amount (`amount` for Bus, `booking_amount` for Van — both persisted into the
// same `trip_created.booking_amount` column so Trip Records has one "Amount"
// column regardless of vehicle type) — the frontend pre-fills debit from the
// selected Paid-To person (Bus) but the user can override it per row. A hired
// van's row carries both sides itself (Hire vehicle charges against the owner
// ledger from Bus Masters); nothing here creates a ledger on its own - the
// per-hirer Receivables ledger this used to mint for every van booking left a
// new ledger in the master each time a trip was filed.
// Nothing is posted at creation: the trip's voucher (hire charge, crew pay) is
// filed from Trip Expenses, which links it back with `voucher_number`. Rows
// that carry both ledgers are still listed in `voucherCandidates` for callers
// that want to know, but the controller no longer acts on them.
// Trip sheets are filed one at a time. The duplicate checks below read the day's
// trips and the insert comes after, so two submits arriving together (a double
// click, a retry) both passed the check and both inserted - the same trip twice
// under one reference number. Each call now waits for the one before it, so the
// second sees the first's rows and skips them.
var tripCreateQueue = Promise.resolve();
exports.bulkCreateTripsMdl = function (trip_date, rows, userId, usrNm, callback) {
  var run = function () {
    return new Promise(function (resolve) {
      var done = false;
      exports.bulkCreateTripsNow(trip_date, rows, userId, usrNm, function (err, res) {
        if (done) return;
        done = true;
        resolve();
        callback(err, res);
      });
    });
  };
  tripCreateQueue = tripCreateQueue.then(run, run);
};

exports.bulkCreateTripsNow = function (trip_date, rows, userId, usrNm, callback) {
  var cntxtDtls = 'in bulkCreateTripsMdl';
  // A Halt row records that the service did not run, so it legitimately has no
  // bus and no crew — filtering on bus_no alone silently threw those away and
  // the day's sheet lost them.
  var toInsert = (rows || []).filter(function (r) {
    return r && (r.bus_no || r.trip_run_status === 'Halt');
  });
  if (toInsert.length === 0) return callback(null, { inserted: 0, total: (rows || []).length, skipped: 0, voucherCandidates: [] });

  // One trip per service number per day. The grids already hide a service
  // that has a trip for the date, but a double submit or a stale screen could
  // still send it again, so rows whose service already has a live trip on
  // this date are dropped here and counted back as skipped.
  // And one trip per bus per day: a bus already out on a live bus trip that
  // date, or picked twice within this batch, is dropped and counted back as
  // skipped_bus. Vans are exempt - a van may run several services a day.
  var skipped = 0, skippedBus = 0, skippedInactive = 0, skippedInvalid = 0, invalidReasons = [];
  var isVanRow = function (r) { return String(r.vehicle_type || '') === 'van'; };
  var serviceIds = toInsert.map(function (r) { return r.service_no_id; }).filter(function (v) { return v != null && v !== ''; });
  // A halted service is saved with bus N/A (no bus ran), so N/A is not a bus
  // that can be double-booked - any number of halted services may carry it.
  var noBus = function (v) { return /^n\/?a$/i.test(String(v || '').trim()); };
  // A Road Service trip may use a bus already out that day, and does not hold
  // the bus against other trips either.
  var isRoadService = function (r) { return String(r.trip_run_status || '').trim() === 'Road Service'; };
  var busNos = toInsert.filter(function (r) { return !isVanRow(r) && !isRoadService(r) && r.bus_no && !noBus(r.bus_no); }).map(function (r) { return r.bus_no; });
  var dedupe = function (next) {
    var byService = function (then) {
      if (!serviceIds.length) return then();
      // A van service merged into another trip of the same driver is taken too.
      // Road Service trips neither take a service's slot nor need a free one.
      sqldb.query("SELECT service_no_id FROM trip_created WHERE d_in = 0 AND trip_date = ? AND COALESCE(trip_run_status, '') <> 'Road Service' AND service_no_id IN (?) UNION SELECT ms.service_no_id FROM trip_merged_services ms JOIN trip_created t ON t.id = ms.trip_id AND t.d_in = 0 WHERE t.trip_date = ? AND ms.service_no_id IN (?)", [trip_date, serviceIds, trip_date, serviceIds.map(String)], function (err, rows) {
        if (err || !rows) return then();
        var taken = {};
        rows.forEach(function (x) { taken[String(x.service_no_id)] = true; });
        toInsert = toInsert.filter(function (r) {
          if (isRoadService(r)) return true;
          if (r.service_no_id != null && r.service_no_id !== '' && taken[String(r.service_no_id)]) { skipped++; return false; }
          return true;
        });
        then();
      });
    };
    var byBus = function (then) {
      if (!busNos.length) return then();
      sqldb.query("SELECT bus_no FROM trip_created WHERE d_in = 0 AND trip_date = ? AND (vehicle_type IS NULL OR vehicle_type <> 'van') AND COALESCE(trip_run_status, '') <> 'Road Service' AND bus_no IN (?)", [trip_date, busNos], function (err, rows) {
        var out = {};
        (rows || []).forEach(function (x) { out[String(x.bus_no)] = true; });
        toInsert = toInsert.filter(function (r) {
          if (isVanRow(r) || isRoadService(r) || !r.bus_no || noBus(r.bus_no)) return true;
          if (out[String(r.bus_no)]) { skippedBus++; return false; }
          out[String(r.bus_no)] = true;
          return true;
        });
        then();
      });
    };
    // An inactive service number (Masters > Service Numbers) takes no trips
    // until it is reactivated; the grid hides it, a stale screen is caught here.
    var byInactive = function (then) {
      if (!serviceIds.length) return then();
      // Only from the day it was switched off - an earlier date still takes trips.
      sqldb.query('SELECT id FROM driverone WHERE is_active = 0 AND (inactive_from IS NULL OR inactive_from <= ?) AND id IN (?)', [trip_date, serviceIds], function (err, rows) {
        if (err || !rows || !rows.length) return then();
        var off = {};
        rows.forEach(function (x) { off[String(x.id)] = true; });
        toInsert = toInsert.filter(function (r) {
          if (r.service_no_id != null && off[String(r.service_no_id)]) { skippedInactive++; return false; }
          return true;
        });
        then();
      });
    };
    // Van rows the grid would not have let through (see vanTripRowProblem) are
    // dropped and counted back as skipped_invalid with their reasons.
    var byVanRules = function (then) {
      var vans = toInsert.filter(isVanRow);
      if (!vans.length) return then();
      var nos = vans.map(function (r) { return r.bus_no; }).filter(function (v) { return v; });
      sqldb.query("SELECT bus_no, bus_category FROM busses WHERE d_in = 0 AND bus_no IN (?)", [nos.length ? nos : ['']], function (err, rows) {
        var hire = {};
        (rows || []).forEach(function (x) { if (String(x.bus_category || '') === 'hire') hire[String(x.bus_no)] = true; });
        toInsert = toInsert.filter(function (r) {
          if (!isVanRow(r)) return true;
          var problem = exports.vanTripRowProblem(r, !!hire[String(r.bus_no || '')]);
          if (!problem) return true;
          skippedInvalid++; invalidReasons.push((r.service_no || '') + ': ' + problem);
          return false;
        });
        then();
      });
    };
    // One trip per driver per van per day: rows of the same driver (registered
    // id, or an opting driver's mobile) on the same van this date fold into a
    // single trip - into the trip already saved for that driver and van, or
    // into the first such row here. A different van is a trip of its own.
    var byDriver = function (then) {
      exports.mergeVanTripsByDriver(trip_date, toInsert, function (err, out) {
        if (err) return callback(err, null);
        toInsert = out.rows;
        merged = out.merged; mergedInto = out.mergedInto;
        out.problems.forEach(function (p) { skippedInvalid++; invalidReasons.push(p); });
        then();
      });
    };
    // A driver's services on the same van that day are one trip (byDriver); a
    // different van is a trip of its own. An edit from a Van grid row moves only
    // that row's service (vanEditRegroup), so the others never change with it.
    byInactive(function () { byVanRules(function () { byService(function () { byBus(function () { byDriver(next); }); }); }); });
  };
  var merged = 0, mergedInto = [];
  var summary = function (inserted) {
    return { inserted: inserted, total: (rows || []).length, skipped: skipped, skipped_bus: skippedBus, skipped_inactive: skippedInactive, skipped_invalid: skippedInvalid, invalid_reasons: invalidReasons, merged: merged, merged_into: mergedInto };
  };
  dedupe(function () {
    if (toInsert.length === 0) return callback(null, Object.assign(summary(0), { voucherCandidates: [] }));
    resolveNext();
  });

  // Ledgers are picked, never minted, on a trip sheet: the hirer's name and
  // mobile are kept on the trip as details, not turned into a ledger.
  var resolveNext = function () { proceedWithInsert(); };

  function proceedWithInsert() {
    exports.maintripexpenseuniquenoMdl(function (err, cresults1) {
      if (err) return callback(err, null);
      var c_id = cresults1[0] ? cresults1[0].c_id : 0;
      c_id = c_id * 1;

      // T<yymmdd><nnn> for the sheet's date, one per row, in the voucher-number
      // style (utils/refnumber); c_id stays the running counter.
      refnum.nextRefNumbers(sqldb, 'trip_created', 'T', trip_date, toInsert.length, function (numErr, tripNumbers) {
      if (numErr) return callback(numErr, null);
      var now = new Date();
      var istTime = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
      var formattedDate = istTime.getUTCFullYear() + '-' +
        String(istTime.getUTCMonth() + 1).padStart(2, '0') + '-' +
        String(istTime.getUTCDate()).padStart(2, '0') + ' ' +
        String(istTime.getUTCHours()).padStart(2, '0') + ':' +
        String(istTime.getUTCMinutes()).padStart(2, '0') + ':' +
        String(istTime.getUTCSeconds()).padStart(2, '0');

      var voucherCandidates = [];
      var vals = toInsert.map(function (r, idx) {
        c_id = c_id + 1;
        var c_number = tripNumbers[idx];

        var amount = parseFloat(r.vehicle_type === 'van' ? r.booking_amount : r.amount) || 0;
        var debitLedgerId = r.debit_ledger_id || null;
        var debitLedgerName = r.debit_ledger_name || (r.vehicle_type === 'van' ? r.hirer_name : r.paid_to_name);
        if (debitLedgerId && r.credit_ledger_id && amount > 0) {
          voucherCandidates.push({
            c_number: c_number, amount: amount,
            debit_ledger_id: debitLedgerId, debit_ledger_name: debitLedgerName,
            credit_ledger_id: r.credit_ledger_id, credit_ledger_name: r.credit_ledger_name,
            // Carried so the posted Journal names the vehicle and service it
            // came from instead of landing blank in Voucher Approvals.
            bus_no: r.bus_no || '', service_no: r.service_no || '',
          });
        }

        return [
          r.bus_no || null, r.service_no || null, r.optreg || null,
          r.driver1_name || null, r.optreg1 || null, r.driver2_name || null, r.optreg2 || null,
          r.helper_name || null, r.conductor_name || null, formattedDate, trip_date,
          r.trip_for || null, r.trip_for_id || null, r.service_no_id || null,
          r.paid_to_id || null, r.paid_to_name || null, r.paid_to_type || null, r.remarks || null,
          userId, usrNm, r.driver1_id || null, r.driver2_id || null, r.conductor_id || null, r.helper_id || null,
          c_id, c_number, r.trip_run_status || 'Running',
          r.vehicle_type || 'bus', r.line_code || null, r.hirer_name || null, (amount || null), r.phone_number || null,
          r.hirer_ledger_id || null,
          r.opt_driver1_id || null, r.opt_driver1_name || null, r.opt_driver1_mobile || null,
          r.opt_driver2_id || null, r.opt_driver2_name || null,
          r.opt_helper_id || null, r.opt_helper_name || null,
          r.driver1_paid_direct ? 1 : 0, r.driver2_paid_direct ? 1 : 0,
          r.helper_paid_direct ? 1 : 0, r.conductor_paid_direct ? 1 : 0,
          r.up_down || null,
        ];
      });
      var QRY = 'INSERT INTO trip_created (bus_no, service_no, optreg, driver1_name, optreg1, driver2_name, optreg2, helper_name, conductor_name, cts, trip_date, trip_for, trip_for_id, service_no_id, paid_to_id, paid_to_name, paid_to_type, remarks, created_id, created_name, driver1_id, driver2_id, conductor_id, helper_id, c_id, c_number, trip_run_status, vehicle_type, line_code, hirer_name, booking_amount, phone_number, hirer_ledger_id, opt_driver1_id, opt_driver1_name, opt_driver1_mobile, opt_driver2_id, opt_driver2_name, opt_helper_id, opt_helper_name, driver1_paid_direct, driver2_paid_direct, helper_paid_direct, conductor_paid_direct, up_down) VALUES ?';
      dbutil.execupdateQuery(sqldb, QRY, [vals], cntxtDtls, function (err) {
        if (err) return callback(err, null);
        var done = function () { callback(null, Object.assign(summary(toInsert.length), { voucherCandidates: voucherCandidates })); };
        // Record the extra services a merged new trip covers, against its id.
        var extra = [];
        toInsert.forEach(function (r, idx) { (r._merged || []).forEach(function (m) { extra.push([tripNumbers[idx], m.service_no_id, m.service_no]); }); });
        // Each van service's own amount, against the new trip.
        var amounts = [];
        toInsert.forEach(function (r, idx) {
          if (String(r.vehicle_type || '') !== 'van' || !String(r.service_no_id || '').trim()) return;
          amounts.push([tripNumbers[idx], r.service_no_id, svcAmt(r._own_amount !== undefined ? r._own_amount : r.booking_amount)]);
          (r._merged || []).forEach(function (m) { amounts.push([tripNumbers[idx], m.service_no_id, svcAmt(m.booking_amount)]); });
        });
        var afterExtra = done;
        done = function () {
          if (!amounts.length) return afterExtra();
          var n2 = 0;
          amounts.forEach(function (a) {
            sqldb.query('INSERT INTO trip_service_amounts (trip_id, service_no_id, amount) SELECT id, ?, ? FROM trip_created WHERE c_number = ? AND d_in = 0 ORDER BY id DESC LIMIT 1 ON DUPLICATE KEY UPDATE amount = VALUES(amount)', [String(a[1]), a[2], a[0]], function (e) {
              if (e) console.log('[bulkCreateTrips] service amounts:', e.message);
              if (++n2 === amounts.length) afterExtra();
            });
          });
        };
        if (!extra.length) return done();
        var n = 0, failed = null;
        extra.forEach(function (x) {
          sqldb.query('INSERT INTO trip_merged_services (trip_id, trip_date, service_no_id, service_no) SELECT id, trip_date, ?, ? FROM trip_created WHERE c_number = ? AND d_in = 0 ORDER BY id DESC LIMIT 1', [String(x[1]), x[2] || null, x[0]], function (e) {
            if (e && !failed) failed = e;
            if (++n === extra.length) { if (failed) console.log('[bulkCreateTrips] merged services:', failed.message); done(); }
          });
        });
      });
      });
    });
  }
};

// The next trip number for a date, for the single-trip create path.
exports.nextTripNumberMdl = function (tripDate, callback) {
  refnum.nextRefNumber(sqldb, 'trip_created', 'T', tripDate, callback);
};

exports.addtoexpensive_details = function (c_id, c_number, data, callback) {
  const cntxtDtls = "in addtoexpensive_details";

  const QRY_TO_EXEC = `
    INSERT INTO expensive_details (
      bus_no,
      service_no,
      trip_date,
      paid_to_type,
      paid_to_name,
      paid_to_id,
      c_number,
      c_id
    )
    VALUES (
      '${data.bus_no}',
      '${data.service_no}',
      '${data.trip_date}',
      '${data.paid_to_type}',
      '${data.paid_to_name}',
      '${data.paid_to_id}',
      '${c_number}',
      '${c_id}')`;

  console.log(QRY_TO_EXEC);

  if (callback && typeof callback === "function") {
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, (err, results) => {
      callback(err, results);
    });
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};


exports.updatetripcreated = function (data, callback) {
  var cntxtDtls = "in updatetripcreated";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");
  var QRY_TO_EXEC = ``;

  // Only the fields the edit actually carries are copied onto the filed
  // expense. A Van edit from Trip Creation sends no trip date, service, crew
  // or paid-to, and writing a fixed column list turned every one of those into
  // the text 'undefined' - which Trip Expenses then read back and saved onto
  // the trip itself, so the trip lost its date and service.
  var present = function (v) { return v !== undefined && v !== null && String(v) !== 'undefined'; };
  var build = function (map) {
    var sets = [], vals = [];
    Object.keys(map).forEach(function (col) {
      var key = map[col];
      if (present(data[key])) { sets.push('`' + col + '` = ?'); vals.push(data[key]); }
    });
    return { sets: sets, vals: vals };
  };
  var te = build({
    trip_date: 'trip_date', bus_no: 'bus_no', service_no: 'service_no', service_no_id: 'service_no_id',
    trip_for: 'trip_for', trip_for_id: 'trip_for_id',
    driveronebeta: 'optreg', driver1_name: 'driver1_name', driver1_id: 'driver1_id',
    drivertwobeta: 'optreg1', driver2_name: 'driver2_name', driver2_id: 'driver2_id',
    helperbeta: 'optreg2', helper_name: 'helper_name', helper_id: 'helper_id',
    conductor_name: 'conductor_name', conductor_id: 'conductor_id',
    paid_to_type: 'paid_to_type', paid_to_name: 'paid_to_name', paid_to_id: 'paid_to_id',
    opt_driver1_name: 'opt_driver1_name',
    remarks: 'remarks',
  });
  var ed = build({
    bus_no: 'bus_no', service_no: 'service_no', trip_date: 'trip_date',
    paid_to_type: 'paid_to_type', paid_to_name: 'paid_to_name', paid_to_id: 'paid_to_id',
  });
  var tripId = String(data.id);
  var runTe = function (next) {
    if (!te.sets.length) return next(null, null);
    dbutil.execupdateQuery(sqldb, 'UPDATE tripexpenses_data SET ' + te.sets.join(', ') + ' WHERE trip_creation_id = ?', te.vals.concat([tripId]), cntxtDtls, next);
  };
  runTe(function (err, r1) {
    if (err) { if (callback) callback(err, r1); return; }
    if (!ed.sets.length) { if (callback) callback(null, r1 || { affectedRows: 0 }); return; }
    dbutil.execupdateQuery(sqldb, 'UPDATE expensive_details SET ' + ed.sets.join(', ') + ' WHERE trip_creation_id = ?', ed.vals.concat([tripId]), cntxtDtls, function (err2, r2) {
      if (callback) callback(err2, r2);
    });
  });
};

exports.gettripceated = function (callback) {
  var cntxtDtls = "in gettripceated";
  var QRY_TO_EXEC = `select * from trip_created where  d_in='0' and status!='1'`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// A van trip's services as "line code|starting point|service number", '~'
// between them. Several services share a line code and even a start, so the
// lists show the service number and the start beside it.
var VAN_STOPS_SQL = `CASE WHEN t.vehicle_type = 'van' THEN (SELECT GROUP_CONCAT(CONCAT(COALESCE(vs.line_code, ''), '|', REPLACE(COALESCE(NULLIF(TRIM(vs.start_boarding_point), ''), vs.fromCity, ''), '|', '/'), '|', COALESCE(vs.serviceNo, ''), '|', COALESCE(vs.trip_type, '')) ORDER BY vs.id SEPARATOR '~')
    FROM driverone vs WHERE vs.id = t.service_no_id OR vs.id IN (SELECT ms.service_no_id FROM trip_merged_services ms WHERE ms.trip_id = t.id)) END AS van_stops,`;
exports.gettripceated1Mdl = function (callback) {
  var cntxtDtls = "in gettripceated1Mdl";
  // var QRY_TO_EXEC = `select * from trip_created where  d_in='0' order by cts`;
  // COALESCE falls back to driver_name/the plain-text column stored at insert
  // time whenever the JOIN'd nickname is null — driver_register.nickname is
  // optional and 4/10 active drivers don't have one set, so the un-COALESCE'd
  // join was silently blanking out driver1/driver2/paid_to names for any trip
  // assigned to one of those drivers, even though the trip was saved correctly.
  var QRY_TO_EXEC = `SELECT
  t.*,
  (SELECT GROUP_CONCAT(ms.service_no_id ORDER BY ms.id) FROM trip_merged_services ms WHERE ms.trip_id = t.id) AS merged_service_ids,
  (SELECT GROUP_CONCAT(CONCAT(sa.service_no_id, ':', COALESCE(sa.amount, '')) SEPARATOR '|') FROM trip_service_amounts sa WHERE sa.trip_id = t.id) AS service_amounts,
  (SELECT te_r.remarks FROM tripexpenses_data te_r WHERE te_r.c_number = t.c_number AND te_r.d_in = 0 ORDER BY te_r.id DESC LIMIT 1) AS expense_remarks,
  COALESCE(NULLIF(d1.nickname, ''), d1.driver_name, t.driver1_name) AS driver1_name,
  COALESCE(NULLIF(d2.nickname, ''), d2.driver_name, t.driver2_name) AS driver2_name,
  COALESCE(h.helper_name, t.helper_name) AS helper_name,
  COALESCE(s.fullName, t.conductor_name) AS conductor_name,
  CASE
    WHEN t.paid_to_type = 'driver' THEN COALESCE(NULLIF(d3.nickname, ''), d3.driver_name, t.paid_to_name)
    WHEN t.paid_to_type = 'helper' THEN COALESCE(h2.helper_name, t.paid_to_name)
    WHEN t.paid_to_type = 'staff' THEN COALESCE(s2.fullName, t.paid_to_name)
    ELSE t.paid_to_name
  END AS paid_to_name,
  vd.expensives AS debit_ledger_name,
  vc.expensives AS credit_ledger_name,
  -- Every ledger line of the trip with its amount ('|' separated, in the same
  -- order). A trip with a voucher reads the voucher's lines. A trip without one
  -- (filed for the trip screens only, no voucher posted) reads the rows its
  -- expense wrote to expensive_details, so Trip Approvals still shows them.
  COALESCE(
    (SELECT GROUP_CONCAT(x.expensives ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Debit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(e.expensives ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Debit%' AND e.d_in = 0)
  ) AS debit_lines_names,
  COALESCE(
    (SELECT GROUP_CONCAT(x.amount ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Debit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(e.amount ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Debit%' AND e.d_in = 0)
  ) AS debit_lines_amounts,
  COALESCE(
    (SELECT GROUP_CONCAT(x.expensives ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Credit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(e.expensives ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Credit%' AND e.d_in = 0)
  ) AS credit_lines_names,
  COALESCE(
    (SELECT GROUP_CONCAT(x.amount ORDER BY x.id SEPARATOR '|') FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type LIKE 'Credit%' AND x.d_in = 0),
    (SELECT GROUP_CONCAT(COALESCE(e.credit_amount, e.amount) ORDER BY e.id SEPARATOR '|') FROM expensive_details e WHERE e.c_number = t.c_number AND e.account_type LIKE 'Credit%' AND e.d_in = 0)
  ) AS credit_lines_amounts,
  -- Off the service route the trip ran: Up/Down for a bus, Pick/Drop for a van.
  COALESCE(NULLIF(t.up_down, ''), dn.up_down) AS up_down, dn.trip_type AS pick_drop,
  ${VAN_STOPS_SQL}
  -- Approval of the trip's voucher (Voucher Approvals), which locks the expense
  -- the same way the trip's own approval does.
  ${TRIP_PAID_REFS_SQL}
  (SELECT mv.status FROM mainvoucher_t mv WHERE mv.c_number = t.voucher_number AND mv.d_in = 0 ORDER BY mv.id DESC LIMIT 1) AS voucher_status${tripAuthSelect()}
FROM
  trip_created t
${tripAuthJoin()}
LEFT JOIN
  driver_register d1 ON t.driver1_id = d1.id
LEFT JOIN
  driver_register d2 ON t.driver2_id = d2.id
LEFT JOIN
  helper_register h ON t.helper_id = h.id
LEFT JOIN
  staff_register s ON t.conductor_id = s.id
LEFT JOIN driver_register d3 ON t.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON t.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON t.paid_to_id = s2.id
LEFT JOIN mainvoucher_subt vd ON vd.c_number = t.voucher_number AND vd.account_type = 'Debit Account' AND vd.d_in = 0
  AND vd.id = (SELECT MIN(x.id) FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type = 'Debit Account' AND x.d_in = 0)
LEFT JOIN mainvoucher_subt vc ON vc.c_number = t.voucher_number AND vc.account_type = 'Credit Account' AND vc.d_in = 0
  AND vc.id = (SELECT MIN(x.id) FROM mainvoucher_subt x WHERE x.c_number = t.voucher_number AND x.account_type = 'Credit Account' AND x.d_in = 0)
LEFT JOIN driverone dn ON dn.id = t.service_no_id
WHERE
  t.d_in = '0'
ORDER BY
  CAST(SUBSTRING(t.c_number, 6) AS UNSIGNED) DESC;
`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletetripcreatedMdl = function (reqdata, callback) {
  // Soft delete (d_in = 1) of a trip with its expense and ledger rows. Once the
  // trip has moved past creation (authorized, filed, approved or rejected) only
  // an approved editor (Super Admin, DSP) may delete it; its ledger lines and
  // any linked voucher go with it.
  var id = Number(reqdata && reqdata.id);
  if (!id) return callback(null, { refused: 'No trip given' });
  var authorizedSel = tripAuthTable.present ? '(SELECT COUNT(*) FROM trip_authorizations ta WHERE ta.c_number = t.c_number)' : '0';
  sqldb.query('SELECT t.id, t.c_number, t.status, t.admin_status, t.voucher_number, ' + authorizedSel + ' AS authorized FROM trip_created t WHERE t.id = ? AND t.d_in = 0', [id], function (err, rows) {
    if (err) return callback(err);
    if (!rows.length) return callback(null, { refused: 'Trip not found or already deleted' });
    var trip = rows[0];
    var run = function () {
      var c = String(trip.c_number || '');
      var q = 'UPDATE trip_created SET d_in = 1 WHERE id = ?;' +
        ' UPDATE tripexpenses_data SET d_in = 1 WHERE trip_creation_id = ? OR (c_number = ? AND c_number <> \'\');' +
        ' UPDATE expensive_details SET d_in = 1 WHERE trip_creation_id = ? OR (c_number = ? AND c_number <> \'\');';
      var params = [id, id, c, id, c];
      if (trip.voucher_number) {
        q += ' UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ?; UPDATE mainvoucher_t SET d_in = 1 WHERE c_number = ?;';
        params.push(trip.voucher_number, trip.voucher_number);
      }
      sqldb.getConnection(function (cErr, conn) {
        if (cErr) return callback(cErr);
        conn.beginTransaction(function (tErr) {
          if (tErr) { conn.release(); return callback(tErr); }
          conn.query(q, params, function (qErr, results) {
            if (qErr) return conn.rollback(function () { conn.release(); callback(qErr); });
            conn.commit(function (kErr) {
              if (kErr) return conn.rollback(function () { conn.release(); callback(kErr); });
              conn.release(); callback(null, results);
            });
          });
        });
      });
    };
    var stage = Number(trip.admin_status) === 1 ? 'an approved' : Number(trip.admin_status) === 2 ? 'a rejected'
      : Number(trip.status) === 1 || trip.voucher_number ? 'a filed' : Number(trip.authorized) > 0 ? 'an authorized' : '';
    if (!stage) return run();
    require('../utils/approvedVouchers').isApprovedEditor(reqdata.auth_user_id, function (ok) {
      if (!ok) return callback(null, { refused: 'Only a Super Admin can delete ' + stage + ' trip' });
      run();
    });
  });
};

exports.getvoucherentrydataMdl = function (callback) {
  var cntxtDtls = "in getvoucherentrydataMdl";
  var QRY_TO_EXEC = `SELECT mv.*,
    GROUP_CONCAT(CASE WHEN sub.account_type='Debit Account'  THEN sub.expensives END SEPARATOR '|') AS debit_ledger_name,
    GROUP_CONCAT(CASE WHEN sub.account_type='Credit Account' THEN sub.expensives END SEPARATOR '|') AS credit_ledger_name,
    SUM(CASE WHEN sub.account_type='Debit Account' THEN sub.amount ELSE 0 END) AS debit_total
  FROM mainvoucher_t mv
  LEFT JOIN mainvoucher_subt sub ON mv.c_number = sub.c_number AND sub.d_in = 0
  WHERE mv.d_in = '0' AND mv.status = '0'
  GROUP BY mv.c_number
  ORDER BY mv.id DESC;`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitvoucherentrysubtable = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitvoucherentrysubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.creditaddrowdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};
    const row = {
      lastinsert_id: lastid,
      account_type: credit.creditaccount || null,
      amount: credit.creditamount || 0,
      child: credit.creditledger?.child || null,
      district_id: credit.creditledger?.district_id || null,
      mandal_id: credit.creditledger?.mandal_id || null,
      subchildtwo: credit.creditledger?.subchildtwo || null,
      expensives: credit.creditledger?.temple_name || null,
      village_id: credit.creditledger?.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      user_id: data.user_id,
      staticname: credit.creditledger?.staticname || null,
      mandal_name: credit.creditledger?.mandal_name || null,
      subchildtwo_id: credit.creditledger?.subchildtwo_id || null,
      description: credit.description || data.expensedetails.description,
      name: credit.name || data.expensedetails.name,
      staff_type: credit.staff_type || data.expensedetails.staff_type,
      staff_type_id: credit.staff_type_id || data.expensedetails.staff_type_id,
      valueDate: credit.valueDate || data.expensedetails.valueDate,
      vehicleNo: credit.vehicleNo || data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.vouchertype.voucher_type,
      voucher_type_id: data.expensedetails.voucher_type_id,
      voucherdate: data.expensedetails.voucherdate,
      parent_subgroup_id: credit.creditledger?.parent_subgroup_id,
      parent_subchild_id: credit.creditledger?.parent_subchild_id,
      parent_grp_level: credit.creditledger?.parent_grp_level,
      ledger_id: credit.creditledger?.ledger_id,
    };
    // console.log(row,2948)
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);
  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_subt SET ?`;
  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          // console.error(? Insert error at index ${i}:, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

exports.updatesubmitvoucherentrysubtable = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitvoucherentrysubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.creditaddrowdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};
    const row = {
      lastinsert_id: lastid,
      account_type: credit.creditaccount || null,
      amount: credit.creditamount || 0,
      child: credit.creditledger?.child || null,
      district_id: credit.creditledger?.district_id || null,
      mandal_id: credit.creditledger?.mandal_id || null,
      subchildtwo: credit.creditledger?.subchildtwo || null,
      expensives: credit.creditledger?.temple_name || null,
      village_id: credit.creditledger?.village_id || null,
      i_ts: data.i_ts,
      c_number: data.c_number,
      c_id: data.c_id,
      entry_by: data.entry_by,
      user_id: data.user_id,
      staticname: credit.creditledger?.staticname || null,
      mandal_name: credit.creditledger?.mandal_name || null,
      subchildtwo_id: credit.creditledger?.subchildtwo_id || null,
      description: credit.description || data.expensedetails.description,
      name: credit.name || data.expensedetails.name,
      staff_type: credit.staff_type || data.expensedetails.staff_type,
      staff_type_id: credit.staff_type_id || data.expensedetails.staff_type_id,
      valueDate: credit.valueDate || data.expensedetails.valueDate,
      vehicleNo: credit.vehicleNo || data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.vouchertype.voucher_type,
      voucher_type_id: data.expensedetails.voucher_type_id,
      voucherdate: data.expensedetails.voucherdate,
      parent_subgroup_id: credit.creditledger?.parent_subgroup_id,
      parent_subchild_id: credit.creditledger?.parent_subchild_id,
      parent_grp_level: credit.creditledger?.parent_grp_level,
      ledger_id: credit.creditledger?.ledger_id,
    };
    // console.log(row,2948)
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);
  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_subt SET ?`;
  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          // console.error(? Insert error at index ${i}:, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

exports.submitvoucherentrysubtableseconddata = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitvoucherentrysubtableseconddata";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.patientsTstdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: patient.debitaccount || null,
      amount: patient.d_test_amount || 0,
      child: patient.d_test_name?.child || null,
      district_id: patient.d_test_name?.district_id || null,
      mandal_id: patient.d_test_name?.mandal_id || null,
      subchildtwo: patient.d_test_name?.subchildtwo || null,
      expensives: patient.d_test_name?.temple_name || null,
      village_id: patient.d_test_name?.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      user_id: data.user_id,
      staticname: patient.d_test_name?.staticname || null,
      mandal_name: patient.d_test_name?.mandal_name || null,
      subchildtwo_id: patient.d_test_name?.subchildtwo_id || null,
      description: patient.description || data.expensedetails.description,
      name: patient.name || data.expensedetails.name,
      valueDate: patient.valueDate || data.expensedetails.valueDate,
      vehicleNo: patient.vehicleNo || data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.vouchertype.voucher_type,
      voucher_type_id: data.expensedetails.voucher_type_id,
      staff_type: patient.staff_type || data.expensedetails.staff_type,
      staff_type_id: patient.staff_type_id || data.expensedetails.staff_type_id,
      voucherdate: data.expensedetails.voucherdate,
      parent_subgroup_id: patient.d_test_name?.parent_subgroup_id,
      parent_subchild_id: patient.d_test_name?.parent_subchild_id,
      parent_grp_level: patient.d_test_name?.parent_grp_level,
      ledger_id: patient.d_test_name?.ledger_id,
    };
    // console.log(row,3033)
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);

  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_subt SET ?`;

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          // console.error(? Insert error at index ${i}:, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

exports.updatesubmitvoucherentrysubtableseconddata = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitvoucherentrysubtableseconddata";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.patientsTstdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: patient.debitaccount || null,
      amount: patient.d_test_amount || 0,
      child: patient.d_test_name?.child || null,
      district_id: patient.d_test_name?.district_id || null,
      mandal_id: patient.d_test_name?.mandal_id || null,
      subchildtwo: patient.d_test_name?.subchildtwo || null,
      expensives: patient.d_test_name?.temple_name || null,
      village_id: patient.d_test_name?.village_id || null,
      i_ts: data.i_ts,
      c_number: data.c_number,
      c_id: data.c_id,
      entry_by: data.entry_by,
      user_id: data.user_id,
      staticname: patient.d_test_name?.staticname || null,
      mandal_name: patient.d_test_name?.mandal_name || null,
      subchildtwo_id: patient.d_test_name?.subchildtwo_id || null,
      description: patient.description || data.expensedetails.description,
      name: patient.name || data.expensedetails.name,
      valueDate: patient.valueDate || data.expensedetails.valueDate,
      vehicleNo: patient.vehicleNo || data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.vouchertype.voucher_type,
      voucher_type_id: data.expensedetails.voucher_type_id,
      staff_type: patient.staff_type || data.expensedetails.staff_type,
      staff_type_id: patient.staff_type_id || data.expensedetails.staff_type_id,
      voucherdate: data.expensedetails.voucherdate,
      parent_subgroup_id: patient.d_test_name?.parent_subgroup_id,
      parent_subchild_id: patient.d_test_name?.parent_subchild_id,
      parent_grp_level: patient.d_test_name?.parent_grp_level,
      ledger_id: patient.d_test_name?.ledger_id,
    };
    // console.log(row,3033)
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);

  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_subt SET ?`;

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          // console.error(? Insert error at index ${i}:, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

exports.getcollectionagentMdl = function (callback) {
  var cntxtDtls = "in getcollectionagentMdl";
  var QRY_TO_EXEC = `SELECT * from users where d_in=0 and usertype='2'  order by id desc`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.SelectdatagetfinaltranscationsreportMdl = function (data, callback) {
  const cntxtDtls = "in SelectdatagetfinaltranscationsreportMdl";

  // Base WHERE clauses
  let expenseCondition = `ed.d_in='0' AND ed.admin_status='1'`;
  let voucherCondition = `mv.d_in='0' AND mv.status='1' AND ${voucherHeaderApproved('mv')}`;
  let fuelCondition = `f.d_in='0' AND f.admin_status='1'`;
  let laundryCondition = `l.d_in='0' AND l.admin_status='1'`;
  let jobCondition = `j.d_in='0' AND j.admin_status='1'`;

  // const typeFilter = `(mm.district_id = "3" OR mm.district_id = "4")`;
  const typeFilter = ``;

  // The range is applied on each entry's accounting date - the trip date of a
  // trip expense, the voucher date of a voucher or fuel entry - falling back
  // to the entry timestamp only where that date is missing. Filtering on the
  // entry timestamp put a trip expense keyed in on the 5th for a trip on the
  // 1st into the wrong period, and disagreed with Payables, which already
  // works on these dates. The optional ledger match is bracketed: written as
  // a bare OR it overrode the date range.
  if (data.fromdate && data.todate) {
    const between = (dateCol, tsCol) => `COALESCE(DATE(${dateCol}), DATE(${tsCol})) BETWEEN '${data.fromdate}' AND '${data.todate}'`;
    const ledgerMatch = (nameCol, idCol) => (data.ledger_name || data.ledger_id)
      ? ` AND (${nameCol} = '${String(data.ledger_name || '').replace(/'/g, "''")}' OR ${idCol} = '${data.ledger_id}')`
      : '';

    expenseCondition += ` AND ${between('ed.trip_date', 'ed.i_ts')}` + ledgerMatch('ed.temple_name', 'ed.ledger_id');
    voucherCondition += ` AND ${between('mv.voucherdate', 'mv.i_ts')}` + ledgerMatch('mv.expensives', 'mv.ledger_id');
    fuelCondition += ` AND ${between('f.voucherdate', 'f.i_ts')}` + ledgerMatch('f.expensives', 'f.ledger_id');
    laundryCondition += ` AND DATE(l.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}'` + ledgerMatch('l.expensives', 'l.ledger_id');
    jobCondition += ` AND ${between('j.voucherdate', 'j.i_ts')}` + ledgerMatch('j.expensives', 'j.ledger_id');
  }

  // Optional: only ledgers of the given sections (mm.district_id 1-4), so a
  // report showing one section (Group Wise) doesn't pull every line.
  const sectionIds = Array.isArray(data.district_ids) ? data.district_ids.map(String).filter(d => /^[1-4]$/.test(d)) : [];
  const sectionFilter = sectionIds.length ? ` AND mm.district_id IN (${sectionIds.map(d => `'${d}'`).join(',')})` : '';

  const QRY_TO_EXEC = `
        SELECT ed.*, mm.district_id FROM expensive_details AS ed
        JOIN mainmasterssubchildtwo AS mm ON mm.id = ed.ledger_id
        WHERE mm.d_in = '0' AND ${tripRowsWithoutVoucher('ed')} AND ${expenseCondition}${sectionFilter};

        SELECT mv.*, mm.district_id FROM mainvoucher_subt AS mv
        JOIN mainmasterssubchildtwo AS mm ON mm.id = mv.ledger_id
        WHERE mm.d_in = '0' AND ${voucherCondition}${sectionFilter};

        SELECT f.*, mm.district_id FROM fuelentry_subt AS f
        JOIN mainmasterssubchildtwo AS mm ON mm.id = f.ledger_id
        WHERE mm.d_in = '0' AND ${fuelCondition}${sectionFilter};

        SELECT l.*, mm.district_id FROM laundrybill_subt AS l
        JOIN mainmasterssubchildtwo AS mm ON mm.id = l.ledger_id
        WHERE mm.d_in = '0' AND ${laundryCondition}${sectionFilter};

        SELECT j.*, mm.district_id FROM jobsheet_subt AS j
        JOIN mainmasterssubchildtwo AS mm ON mm.id = j.ledger_id
        WHERE mm.d_in = '0' AND ${jobCondition}${sectionFilter};
    `;

  console.log(QRY_TO_EXEC, 3360);

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.getLedgerWiseReportMdl = function (data, callback) {
  var cntxtDtls = "in getLedgerWiseReportMdl";

  var ledgerFilter = data.ledger_id
    ? `AND ms2.ledger_id = '${data.ledger_id}'`
    : '';

  var dateFilter = (data.fromdate && data.todate)
    ? `AND DATE(mv.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}'`
    : '';

  var QRY_TO_EXEC = `
    SELECT
      mv.c_number,
      mv.vouchertype,
      mv.voucherdate,
      mv.valueDate,
      mv.vehicleNo,
      mv.staff_type,
      mv.entry_by,
      s.credit_ledger_name,
      s.debit_ledger_name,
      s.amount
    FROM mainvoucher_t mv
    INNER JOIN (
      SELECT
        ms.c_number,
        MAX(CASE WHEN ms.account_type = 'Credit Account' THEN ms.expensives END) AS credit_ledger_name,
        MAX(CASE WHEN ms.account_type = 'Debit Account' THEN ms.expensives END) AS debit_ledger_name,
        MAX(ms.amount) AS amount
      FROM mainvoucher_subt ms
      WHERE ms.d_in = 0 AND ms.status = 1
        AND ms.c_number IN (
          SELECT DISTINCT ms2.c_number
          FROM mainvoucher_subt ms2
          WHERE ms2.d_in = 0 AND ms2.status = 1 ${ledgerFilter}
        )
      GROUP BY ms.c_number
    ) s ON mv.c_number = s.c_number
    WHERE mv.d_in = 0 AND mv.status = 1 ${dateFilter}
    ORDER BY mv.voucherdate DESC, CAST(SUBSTRING(mv.c_number, 5) AS UNSIGNED) DESC
  `;

  if (callback && typeof callback === 'function') {
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
    });
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.getvouchertypedatamdl = function (data, callback) {
  var cntxtDtls = "in getvouchertypedatamdl";
  var QRY_TO_EXEC = `select * from voucher_type where d_in=0  order by voucher_type ASC;`;
  //console.log()QRY_TO_EXEC, 50078);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitvouchertypemdl = function (data, callback) {
  var cntxtDtls = "in submitvouchertypemdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    voucher_type: data.vouchertype,
    i_ts: date,
    d_in: 0,
  };
  //console.log()dta);

  var QRY_TO_EXEC = `insert into voucher_type SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.editvouchernamemdl = function (data, callback) {
  var cntxtDtls = "in editvouchernamemdl";
  var m = [data.vouchertype, data.id];
  var QRY_TO_EXEC = `update voucher_type set voucher_type='${data.vouchertype}' where id = '${data.id}';`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletevouchernamemdl = function (data, callback) {
  var cntxtDtls = "in deletevouchernamemdl";
  var m = [data.id];
  var QRY_TO_EXEC = `update voucher_type set d_in=1 where id = ?;`;
  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updatevoucherentrystatusMdl = function (data, callback) {
  var cntxtDtls = "in updatevoucherentrystatusMdl";
  var QRY_TO_EXEC = `update mainvoucher_t set status=?, admin_status_by_id=?, admin_status_by_name=?, admin_status_by_date=?, rejection_reason=? where c_number=?;
  update mainvoucher_subt set status=? where c_number=?;`;

  var m = [
    data.vouchervalue,
    data.admin_status_by_id,
    data.admin_status_by_name,
    data.admin_status_by_date,
    data.rejection_reason || '',
    data.voucherdata.c_number,
    data.vouchervalue,
    data.voucherdata.c_number
  ];

  console.log(QRY_TO_EXEC, 4255);

  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls);
};

exports.insertVoucherAuditMdl = function (data, callback) {
  var cntxtDtls = "insertVoucherAuditMdl";
  var QRY_TO_EXEC = `INSERT INTO mainvoucher_audit (c_number, action, action_by_id, action_by_name, action_at, changes_note)
     VALUES (?, ?, ?, ?, ?, ?)`;
  var m = [
    data.c_number, 
    data.action, 
    data.action_by_id || '', 
    data.action_by_name || '', 
    data.action_at || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss'),
    data.changes_note || ''
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.getVoucherAuditMdl = function (c_number, callback) {
  var cntxtDtls = "getVoucherAuditMdl";
  var QRY_TO_EXEC = `SELECT * FROM mainvoucher_audit WHERE c_number = ? ORDER BY action_at ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [c_number], cntxtDtls, callback);
};
// Once anyone holds the Authorize grant, a trip has to be authorized before it
// can be approved. With nobody holding it the step does not exist, so approvals
// keep working exactly as before.
exports.updatetripadminstatusMdl = function (data, callback) {
  if (!(tripAuthTable.present && authorizeCol.present && ['1', '2'].includes(String(data.vouchervalue)) && data.voucherdata)) {
    return exports.updatetripadminstatusNow(data, callback);
  }
  sqldb.query(`SELECT (${tripAuthorizersSql}) AS required,
      (SELECT COUNT(*) FROM trip_authorizations WHERE c_number = ?) AS done`, [data.voucherdata.c_number], function (err, rows) {
    if (err) return callback(err, null);
    var r = (rows && rows[0]) || {};
    if (Number(r.required) > 0 && Number(r.done) === 0) return callback(new Error('This trip has not been authorized yet'), 'NOT_AUTHORIZED');
    exports.updatetripadminstatusNow(data, callback);
  });
};

// A trip is created, then authorized (Trip Approvals > To Authorize), and only
// then can its expense be filed. Answers true while a trip that has not had an
// expense filed still waits for authorization; with nobody holding the
// Authorize grant the step does not exist.
exports.tripAwaitingAuthorizationMdl = function (c_number, callback) {
  if (!(tripAuthTable.present && authorizeCol.present)) return callback(null, false);
  sqldb.query(`SELECT (${tripAuthorizersSql}) AS required,
      (SELECT COUNT(*) FROM trip_authorizations WHERE c_number = ?) AS done,
      (SELECT COUNT(*) FROM trip_created WHERE c_number = ? AND d_in = 0 AND status = 1) AS filed`, [String(c_number || ''), String(c_number || '')], function (err, rows) {
    if (err) return callback(err, false);
    var r = (rows && rows[0]) || {};
    callback(null, Number(r.required) > 0 && Number(r.done) === 0 && Number(r.filed) === 0);
  });
};

// Authorize a trip. Authorizing twice keeps the first authorization.
exports.authorizeTripMdl = function (data, callback) {
  if (!tripAuthTable.present) return callback(new Error('Authorization is not available'), null);
  sqldb.query(`SELECT t.id, t.status, t.admin_status FROM trip_created t WHERE t.c_number = ? AND t.d_in = 0 LIMIT 1`, [data.c_number], function (err, rows) {
    if (err) return callback(err, null);
    if (!rows || !rows.length) return callback(null, { ok: false, msg: 'Trip not found' });
    if (Number(rows[0].admin_status) === 1) return callback(null, { ok: false, msg: 'This trip is already approved' });
    if (Number(rows[0].admin_status) === 2) return callback(null, { ok: false, msg: 'This trip was rejected - it has to be corrected and filed again before it can be authorized' });
    sqldb.query(`INSERT IGNORE INTO trip_authorizations (c_number, trip_id, authorized_by_id, authorized_by_name, authorized_at) VALUES (?, ?, ?, ?, ?)`,
      [data.c_number, rows[0].id, data.user_id, data.user_nm, data.authorized_at], function (err2) {
        callback(err2, err2 ? null : { ok: true });
      });
  });
};

// An authorization is for the trip itself and comes before its expense is filed,
// so re-filing or deleting the expense keeps it; only deleting the trip clears it.
exports.clearTripAuthorizationMdl = function (c_number, callback) {
  if (!tripAuthTable.present) return callback(null);
  sqldb.query(`DELETE FROM trip_authorizations WHERE c_number = ?`, [String(c_number || '')], function (err) { callback(err || null); });
};

// A re-filed trip goes back to pending: if it had been approved or rejected, so
// is that decision (the new ledger lines are pending, so leaving the trip marked
// approved would hide them from the books with nothing left to approve). Its
// authorization stays.
exports.resetTripApprovalMdl = function (c_number, callback) {
  sqldb.query(`UPDATE trip_created SET admin_status = 0 WHERE c_number = ? AND d_in = 0`, [String(c_number || '')], function (e2) { callback(e2 || null); });
};

// Everything the ref-number popup shows: created, last edited, filed, authorized, approved.
exports.getTripAuditMdl = function (data, callback) {
  var authSel = tripAuthTable.present
    ? `(SELECT JSON_OBJECT('id', ta.authorized_by_id, 'by', ta.authorized_by_name, 'at', DATE_FORMAT(ta.authorized_at, '%Y-%m-%d %H:%i:%s')) FROM trip_authorizations ta WHERE ta.c_number = t.c_number LIMIT 1)`
    : 'NULL';
  sqldb.query(`SELECT t.c_number, t.created_name, DATE_FORMAT(t.cts, '%Y-%m-%d %H:%i:%s') AS cts, t.updatedby_name, t.updated_date, t.admin_status,
      te.user_id AS filed_by_id, te.date AS filed_date, te.updatedby_name AS expense_edited_by, te.updatedby_date AS expense_edited_date,
      te.admin_action_by AS approved_by_id, te.action_by_name AS action_by_name, te.admin_action_date AS admin_action_date,
      (SELECT u.name FROM users u WHERE u.id = te.user_id LIMIT 1) AS filed_by_name,
      ${authSel} AS authorization
    FROM trip_created t
    LEFT JOIN tripexpenses_data te ON te.id = (SELECT te2.id FROM tripexpenses_data te2 WHERE te2.c_number = t.c_number ORDER BY (te2.d_in=0) DESC, te2.id DESC LIMIT 1)
    WHERE t.c_number = ? ORDER BY (t.d_in = 0) DESC, t.id DESC LIMIT 1`, [data.c_number], function (err, rows) {
    if (err) return callback(err, null);
    var r = rows && rows[0] ? rows[0] : null;
    if (r && typeof r.authorization === 'string') { try { r.authorization = JSON.parse(r.authorization); } catch (e) { r.authorization = null; } }
    if (!r) return callback(null, null);
    sqldb.query('SELECT * FROM trip_created WHERE c_number=? ORDER BY (d_in=0) DESC,id DESC LIMIT 1', [data.c_number], function (tripErr, tripRows) {
      if (tripErr) return callback(tripErr, null);
      sqldb.query('SELECT * FROM tripexpenses_data WHERE c_number=? ORDER BY (d_in=0) DESC,id DESC LIMIT 1', [data.c_number], function (expenseErr, expenseRows) {
        if (expenseErr) return callback(expenseErr, null);
        sqldb.query(`SELECT id,serial_no,expensives,amount,credit_amount,amount_type,account_type,ledger_id,
            paid_to_name,paid_to_type,bus_no,service_no,trip_date,i_ts
          FROM expensive_details WHERE c_number=? AND d_in=0 ORDER BY id`, [data.c_number], function (ledgerErr, ledgerRows) {
          if (ledgerErr) return callback(ledgerErr, null);
          r.report = { trip: tripRows && tripRows[0] || null, expense: expenseRows && expenseRows[0] || null, ledger: ledgerRows || [] };
          callback(null, r);
        });
      });
    });
  });
};

exports.updatetripadminstatusNow = function (data, callback) {
  require('../utils/tripApproval').updateTripApproval(sqldb, data, callback);
};
exports.updatefueladminstatusMdl = function (data, callback) {
  var cntxtDtls = "in updatefueladminstatusMdl";
  let vouchervalue = "";
  var QRY_TO_EXEC = `update fuel_entry set admin_status='${data.vouchervalue}',admin_status_byid='${data.admin_status_byid}',admin_status_byname='${data.admin_status_byname}',admin_status_bydate='${data.admin_status_bydate}' where c_number='${data.voucherdata.c_number}';
    update fuelentry_subt set admin_status='${data.vouchervalue}' where c_number='${data.voucherdata.c_number}';`;
  console.log(QRY_TO_EXEC, 7132);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// exports.updatelaundryadminstatusMdl = function (data, callback) {
//     var cntxtDtls = "in updatelaundryadminstatusMdl";
//     let vouchervalue = '';
//     var QRY_TO_EXEC = `update laundrybill_subt set admin_status='${data.vouchervalue}' where lastinsert_id='${data.voucherdata.id}';update laundrybill_maint set admin_status='${data.vouchervalue}' where id='${data.voucherdata.id}';`;
//     //console.log()QRY_TO_EXEC, 7149);
//     if (callback && typeof callback == "function") {
//         dbutil.execQuery(
//             sqldb,
//             QRY_TO_EXEC,
//             cntxtDtls,
//             function (err, results) {
//                 callback(err, results);
//                 return;
//             }
//         );
//     } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
// };

exports.updatelaundryadminstatusMdl = function (data, callback) {
  var cntxtDtls = "in updatelaundryadminstatusMdl";
  let vouchervalue = "";
  var QRY_TO_EXEC = `update laundrybill_subt set admin_status='${data.vouchervalue}' where c_number='${data.voucherdata.c_number}';
    update laundrybill_maint set admin_status='${data.vouchervalue}',admin_action_date ='${data.admin_action_date}',admin_action_name ='${data.admin_action_name}',admin_action_id = '${data.admin_action_id}' where c_number='${data.voucherdata.c_number}';`;
  //console.log()QRY_TO_EXEC, 7149);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletelaundrybillMdl = function (data, callback) {
  var cntxtDtls = "in deletelaundrybillMdl";
  let vouchervalue = "";
  var QRY_TO_EXEC = `update laundrybill_subt set d_in='1' where c_number='${data.c_number}';
    update laundrybill_maint set d_in='1',delete_by_date ='${data.admin_action_date}',delete_by_name ='${data.admin_action_name}',delete_by_id = '${data.admin_action_id}' where c_number='${data.c_number}';`;
  //console.log()QRY_TO_EXEC, 7149);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getbetaMdl = function (data, callback) {
  var cntxtDtls = "in getbetaMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `SELECT * from driverone where d_in=0 and serviceNo='${data.serviceNo}'`;
  //console.log()QRY_TO_EXEC, 6529);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// ── Halt Beta ───────────────────────────────────────────────────────────────
// One amount for the whole company: what each assigned crew member is paid when
// a service is marked Halt on Trip Creation, in place of their running beta.
exports.gethaltbetaMdl = function (data, callback) {
  var cntxtDtls = "in gethaltbetaMdl";
  var QRY_TO_EXEC = `SELECT setting_value FROM app_settings WHERE setting_key = 'halt_beta'`;
  return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
    if (callback && typeof callback == "function") callback(err, results);
  });
};

exports.savehaltbetaMdl = function (data, callback) {
  var cntxtDtls = "in savehaltbetaMdl";
  var date = moment().format("YYYY-MM-DD HH:mm:ss");
  var QRY_TO_EXEC = `INSERT INTO app_settings (setting_key, setting_value, updated_by, updated_userid, u_ts)
    VALUES ('halt_beta', ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by),
      updated_userid = VALUES(updated_userid), u_ts = VALUES(u_ts)`;
  var params = [String(data.halt_beta == null ? '' : data.halt_beta), data.usrnm || null, data.userid || null, date];
  return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls, function (err, results) {
    if (callback && typeof callback == "function") callback(err, results);
  });
};

// ── Payroll duty rates ──────────────────────────────────────────────────────
// What one duty pays a driver / a helper, set on Main Masters > Duty Rates.
// Kept in app_settings like halt_beta; until someone saves them the company
// defaults (500 / 300) apply.
// van_trips_per_day is the trips a van driver must do for a full day's pay
// (monthly salaries, models/monthlySalaryModel.js).
var DUTY_RATE_DEFAULTS = { driver_duty_rate: '500', helper_duty_rate: '300', van_trips_per_day: '4' };

function readDutyRates(callback) {
  sqldb.query(
    "SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('driver_duty_rate','helper_duty_rate','van_trips_per_day')",
    function (err, rows) {
      if (err) return callback(err);
      var out = Object.assign({}, DUTY_RATE_DEFAULTS);
      (rows || []).forEach(function (r) {
        if (r.setting_value !== null && String(r.setting_value).trim() !== '') out[r.setting_key] = String(r.setting_value);
      });
      callback(null, out);
    }
  );
}

exports.readDutyRates = readDutyRates;
exports.getdutyratesMdl = function (data, callback) {
  readDutyRates(callback);
};

exports.savedutyratesMdl = function (data, callback) {
  var date = moment().format("YYYY-MM-DD HH:mm:ss");
  var keys = ['driver_duty_rate', 'helper_duty_rate'];
  for (var i = 0; i < keys.length; i++) {
    var v = Number(data[keys[i]]);
    if (data[keys[i]] === undefined || data[keys[i]] === '' || !isFinite(v) || v < 0) {
      return callback(new Error((keys[i] === 'driver_duty_rate' ? 'Driver' : 'Helper') + ' amount must be a number of 0 or more'));
    }
  }
  // Optional, so a page still open from before this setting can save the rates.
  var perDay = data.van_trips_per_day;
  var hasPerDay = perDay !== undefined && perDay !== '';
  if (hasPerDay && !(Number.isInteger(Number(perDay)) && Number(perDay) >= 1)) return callback(new Error('Van trips per day must be a whole number of 1 or more'));
  var QRY_TO_EXEC = `INSERT INTO app_settings (setting_key, setting_value, updated_by, updated_userid, u_ts)
    VALUES ('driver_duty_rate', ?, ?, ?, ?), ('helper_duty_rate', ?, ?, ?, ?)${hasPerDay ? ", ('van_trips_per_day', ?, ?, ?, ?)" : ''}
    ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by),
      updated_userid = VALUES(updated_userid), u_ts = VALUES(u_ts)`;
  var who = [data.usrnm || null, data.userid || null, date];
  var params = [String(Number(data.driver_duty_rate))].concat(who, [String(Number(data.helper_duty_rate))], who, hasPerDay ? [String(Number(perDay))].concat(who) : []);
  sqldb.query(QRY_TO_EXEC, params, function (err, results) {
    callback(err, results);
  });
};

// ── Salary report ───────────────────────────────────────────────────────────
// One row per registered driver / helper with the duties they did between
// fromdate and todate (the pay period runs from the 21st to the 20th of the
// next month; the page works the dates out). A trip on Trip Creation counts
// as one duty for each crew member on it; a service marked Halt is counted
// separately as a halt and is not paid here yet. Opting drivers (no register
// id) are paid on the trip itself and are left out.
// Duty Amount = duties x the role's rate from Duty Rates.
// Salary duties come only from APPROVED trips (admin_status = 1), counted in
// the pay period of the trip's own date - a trip approved after its period
// closed still lands in that old period. Everything is read live from
// trip_created and the registers, so an edited trip (driver swapped) or an
// edited register name shows up as edited. Names are the Aadhaar names:
// driver_register.nickname (driver_name is the DL name), helper_name for helpers.
// One row per (trip, person, role); opting drivers (no register id) are left out.
// A bus trip with only one driver - the same driver in both slots, or the
// other slot left empty - was driven alone, so it counts for them as Driver 1
// AND Driver 2: two duties. An Opting Driver in the other slot is a second
// person, so that trip stays one duty. Halts and van trips (a van has a single
// driver seat) count once.
function salaryDutyRows(data) {
  var from = String(data.fromdate || '').slice(0, 10);
  var to = String(data.todate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  var role = String(data.role || '').toLowerCase();
  var part = function (personType, roleName, col, extraWhere) {
    return `SELECT '${personType}' AS person_type, t.${col} AS person_id, '${roleName}' AS role, t.id AS trip_id,
        (COALESCE(t.trip_run_status, '') = 'Halt') AS halt,
        (COALESCE(t.vehicle_type, '') = 'van') AS van,
        -- Pay period key: the month the period ends in (21st..20th).
        DATE_FORMAT(CASE WHEN DAY(t.trip_date) >= 21 THEN DATE_ADD(DATE(t.trip_date), INTERVAL 1 MONTH) ELSE DATE(t.trip_date) END, '%Y-%m') AS period
      FROM trip_created t
      WHERE t.d_in = 0 AND t.admin_status = 1
        AND t.trip_date BETWEEN ? AND ?
        AND t.${col} REGEXP '^[0-9]+$'${extraWhere || ''}`;
  };
  // The slot holds nobody: no register id, no opting name.
  var emptySlot = function (n) {
    return ` AND NOT COALESCE(t.driver${n}_id, '') REGEXP '^[1-9]'
        AND UPPER(TRIM(COALESCE(t.driver${n}_name, ''))) IN ('', 'NA', 'N/A')
        AND TRIM(COALESCE(t.opt_driver${n}_name, '')) = ''`;
  };
  var parts = [], params = [];
  if (role === '' || role === 'driver') {
    parts.push(part('driver', 'driver1', 'driver1_id'), part('driver', 'driver2', 'driver2_id'),
      part('driver', 'driver2', 'driver1_id', emptySlot(2)), part('driver', 'driver1', 'driver2_id', emptySlot(1)));
    params.push(from, to, from, to, from, to, from, to);
  }
  if (role === '' || role === 'helper') {
    parts.push(part('helper', 'helper', 'helper_id'));
    params.push(from, to);
  }
  // One row per person, trip and slot; halts and van trips collapse to one row.
  var sql = parts.length ? `SELECT u.person_type, u.person_id, MIN(u.role) AS role, u.trip_id, MAX(u.halt) AS halt, MIN(u.period) AS period
    FROM (${parts.join(' UNION ALL ')}) u
    GROUP BY u.person_type, u.person_id, u.trip_id, CASE WHEN u.halt = 1 OR u.van = 1 THEN '' ELSE u.role END` : null;
  return { sql: sql, params: params };
}

exports.getsalaryreportMdl = function (data, callback) {
  var src = salaryDutyRows(data);
  if (!src) return callback(new Error('fromdate and todate are required'));
  if (!src.sql) return callback(null, []);

  var QRY_TO_EXEC = `SELECT x.person_type, x.person_id,
      CASE WHEN x.person_type = 'driver' THEN COALESCE(NULLIF(TRIM(d.nickname), ''), d.driver_name)
           ELSE h.helper_name END AS name,
      CASE WHEN x.person_type = 'driver' THEN d.driver_name ELSE h.helper_name END AS dl_name,
      CASE WHEN x.person_type = 'driver' THEN d.driver_id_number ELSE h.helper_id_number END AS id_number,
      MAX(CASE WHEN x.person_type = 'driver' THEN d.on_attendance ELSE h.on_attendance END) AS on_attendance,
      SUM(x.role = 'driver1' AND x.halt = 0) AS driver1_count,
      SUM(x.role = 'driver2' AND x.halt = 0) AS driver2_count,
      SUM(x.halt = 0) AS totalduties,
      COUNT(DISTINCT x.trip_id) AS trips,
      SUM(x.halt = 1) AS halts
    FROM (${src.sql}) x
    LEFT JOIN driver_register d ON x.person_type = 'driver' AND d.id = x.person_id
    LEFT JOIN helper_register h ON x.person_type = 'helper' AND h.id = x.person_id
    GROUP BY x.person_type, x.person_id
    ORDER BY x.person_type, name`;

  readDutyRates(function (err, rates) {
    if (err) return callback(err);
    sqldb.query(QRY_TO_EXEC, src.params, function (err, rows) {
      if (err) return callback(err);
      var out = (rows || []).map(function (r) {
        var rate = Number(r.person_type === 'driver' ? rates.driver_duty_rate : rates.helper_duty_rate) || 0;
        var duties = Number(r.totalduties) || 0;
        return {
          person_type: r.person_type,
          person_id: r.person_id,
          id_number: r.id_number || '',
          name: r.name || ('#' + r.person_id),
          dl_name: r.dl_name || '',
          // On Staff Attendance (Masters > Staff; by default "VD" in a driver's
          // name, e.g. "VD Karre Babu"): paid on Monthly Salaries, not here.
          is_van: r.person_type === 'driver' && require('./attendanceModel').onAttendance('driver', { on_attendance: r.on_attendance, nickname: r.name, driver_name: r.dl_name }),
          is_monthly: require('./attendanceModel').onAttendance(r.person_type, { on_attendance: r.on_attendance, nickname: r.name, driver_name: r.dl_name }),
          driver1_count: Number(r.driver1_count) || 0,
          driver2_count: Number(r.driver2_count) || 0,
          totalduties: duties,
          // Trips actually run or halted; a trip driven alone is one trip, two duties.
          trips: Number(r.trips) || 0,
          halts: Number(r.halts) || 0,
          rate: rate,
          amount: duties * rate,
        };
      });
      callback(null, out);
    });
  });
};

// The trips behind one person's salary-sheet counts for a period: the same
// approved-only rows the sheet adds up, one line per trip (a trip driven alone
// says "Driver 1 & Driver 2" and 2 duties), with each trip's details. Halt trips are listed too (counted as halts, not duties).
exports.getsalarypersondutiesMdl = function (data, callback) {
  var type = String(data.person_type || '');
  if (type !== 'driver' && type !== 'helper') return callback(new Error('person_type must be driver or helper'));
  if (!/^[0-9]+$/.test(String(data.person_id || ''))) return callback(new Error('person_id is required'));
  var src = salaryDutyRows({ fromdate: data.fromdate, todate: data.todate, role: type });
  if (!src) return callback(new Error('fromdate and todate are required'));
  var QRY_TO_EXEC = `SELECT GROUP_CONCAT(x.role ORDER BY x.role) AS role, MAX(x.halt) AS halt, SUM(x.halt = 0) AS duties, t.id, t.c_number, t.trip_date, t.service_no, t.trip_for, t.bus_no,
      t.vehicle_type, COALESCE(NULLIF(t.trip_run_status, ''), 'Running') AS trip_run_status, t.up_down,
      t.driver1_name, t.driver2_name, t.helper_name, t.admin_status_by_name, t.status_date
    FROM (${src.sql}) x
    JOIN trip_created t ON t.id = x.trip_id
    WHERE x.person_type = ? AND x.person_id = ?
    GROUP BY t.id
    ORDER BY t.trip_date, t.c_number`;
  sqldb.query(QRY_TO_EXEC, src.params.concat([type, String(data.person_id)]), function (err, rows) {
    if (err) return callback(err);
    callback(null, (rows || []).map(function (r) {
      return Object.assign({}, r, {
        halt: Number(r.halt) === 1,
        duties: Number(r.duties) || 0,
        role: r.role === 'driver1,driver2' ? 'Driver 1 & Driver 2' : r.role === 'driver1' ? 'Driver 1' : r.role === 'driver2' ? 'Driver 2' : 'Helper',
      });
    }));
  });
};

// Month-wise salary summary: one row per pay period in the range (keyed by the
// month it ends in), same approved-only, trip-date rules as the salary sheet.
// Van drivers (VD) are on a monthly salary and are left out of it.
exports.getsalarymonthlyMdl = function (data, callback) {
  var src = salaryDutyRows(data);
  if (!src) return callback(new Error('fromdate and todate are required'));
  if (!src.sql) return callback(null, []);

  var QRY_TO_EXEC = `SELECT x.period,
      COUNT(DISTINCT CASE WHEN x.person_type = 'driver' THEN x.person_id END) AS drivers,
      COUNT(DISTINCT CASE WHEN x.person_type = 'helper' THEN x.person_id END) AS helpers,
      SUM(x.role = 'driver1' AND x.halt = 0) AS driver1_count,
      SUM(x.role = 'driver2' AND x.halt = 0) AS driver2_count,
      SUM(x.person_type = 'helper' AND x.halt = 0) AS helper_duties,
      SUM(x.halt = 1) AS halts
    FROM (${src.sql}) x
    LEFT JOIN driver_register d ON x.person_type = 'driver' AND d.id = x.person_id
    WHERE d.id IS NULL OR NOT CONCAT_WS(' ', d.nickname, d.driver_name) REGEXP '(^|[^A-Za-z])[Vv][Dd]([^A-Za-z]|$)'
    GROUP BY x.period
    ORDER BY x.period DESC`;

  readDutyRates(function (err, rates) {
    if (err) return callback(err);
    sqldb.query(QRY_TO_EXEC, src.params, function (err, rows) {
      if (err) return callback(err);
      var dRate = Number(rates.driver_duty_rate) || 0, hRate = Number(rates.helper_duty_rate) || 0;
      sqldb.query(`SELECT ${SALARY_PERIOD_SQL} AS period, COUNT(DISTINCT t.id) AS changed_trips
        FROM trip_edit_history h JOIN trip_created t ON t.id = h.trip_id
        WHERE ${SALARY_CHANGE_WHERE} GROUP BY period`, [String(data.fromdate).slice(0, 10), String(data.todate).slice(0, 10)], function (cErr, cRows) {
      var changed = {};
      (cErr ? [] : cRows || []).forEach(function (c) { changed[c.period] = Number(c.changed_trips) || 0; });
      callback(null, (rows || []).map(function (r) {
        var d1 = Number(r.driver1_count) || 0, d2 = Number(r.driver2_count) || 0, hd = Number(r.helper_duties) || 0;
        return {
          period: r.period,
          drivers: Number(r.drivers) || 0,
          helpers: Number(r.helpers) || 0,
          driver1_count: d1,
          driver2_count: d2,
          helper_duties: hd,
          totalduties: d1 + d2 + hd,
          halts: Number(r.halts) || 0,
          amount: (d1 + d2) * dRate + hd * hRate,
          changed_trips: changed[r.period] || 0,
        };
      }));
      });
    });
  });
};

// Crew changes (Driver 1 / Driver 2 / Helper) made to the approved trips of a
// pay period, from the trip edit history: the salary sheet already counts the
// edited crew, this says what changed, when and by whom.
var SALARY_PERIOD_SQL = "DATE_FORMAT(CASE WHEN DAY(t.trip_date) >= 21 THEN DATE_ADD(DATE(t.trip_date), INTERVAL 1 MONTH) ELSE DATE(t.trip_date) END, '%Y-%m')";
var SALARY_CHANGE_WHERE = "t.d_in = 0 AND t.admin_status = 1 AND t.trip_date BETWEEN ? AND ? AND h.changes_note REGEXP 'Driver 1:|Driver 2:|Helper:'";
exports.getsalarychangesMdl = function (data, callback) {
  var from = String(data.fromdate || '').slice(0, 10), to = String(data.todate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return callback(new Error('fromdate and todate are required'));
  sqldb.query(`SELECT h.id, h.trip_id, t.c_number, t.trip_date, t.bus_no, h.changes_note, h.changed_by_name, h.changed_at
      FROM trip_edit_history h JOIN trip_created t ON t.id = h.trip_id
      WHERE ${SALARY_CHANGE_WHERE}
      ORDER BY h.changed_at DESC, h.id DESC`, [from, to], function (err, rows) {
    if (err) return callback(err);
    callback(null, (rows || []).map(function (r) {
      // Only the crew lines; a note can also carry bus / route edits.
      var lines = String(r.changes_note || '').split(/\r?\n/).filter(function (l) { return /^(Driver 1|Driver 2|Helper):/.test(l.trim()); });
      var people = [];
      lines.forEach(function (l) {
        var m = l.match(/^\s*(Driver 1|Driver 2|Helper):\s*'(.*)'\s*->\s*'(.*)'\s*$/);
        if (m) people.push({ role: m[1], from: m[2].trim(), to: m[3].trim() });
      });
      people = people.filter(function (p) { return p.from.toLowerCase() !== p.to.toLowerCase(); });
      return {
        id: r.id, trip_id: r.trip_id, c_number: r.c_number, trip_date: r.trip_date, bus_no: r.bus_no,
        changes: people, changed_by_name: r.changed_by_name || '', changed_at: r.changed_at,
      };
    }).filter(function (r) { return r.changes.length > 0; }));
  });
};

exports.getmodaldataMdl = function (data, callback) {
  var cntxtDtls = "in getbetaMdl";
  //console.log()data, 5242);
  if (data.sudId == 2) {
    var QRY_TO_EXEC = `SELECT * from  expensive_details where d_in=0 and c_number='${data.serviceNo}';
        `;
  } else if (data.sudId == 3) {
    var QRY_TO_EXEC = `SELECT * from  expensive_details where d_in=0 and c_number='${data.serviceNo}';
        SELECT
  te.*,
  COALESCE(NULLIF(d1.nickname, ''), d1.driver_name, te.driver1_name) AS driver1_name,
  COALESCE(NULLIF(d2.nickname, ''), d2.driver_name, te.driver2_name) AS driver2_name,
  COALESCE(h.helper_name, te.helper_name) AS helper_name,
  COALESCE(s.fullName, te.conductor_name) AS conductor_name,
  d1.ledger_id AS driver1_ledger_id,
  d2.ledger_id AS driver2_ledger_id,
  h.ledger_id AS helper_ledger_id,
  s.ledger_id AS conductor_ledger_id,
  CASE
      WHEN te.paid_to_type = 'driver' THEN COALESCE(NULLIF(d3.nickname, ''), d3.driver_name, te.paid_to_name)
      WHEN te.paid_to_type = 'helper' THEN COALESCE(h2.helper_name, te.paid_to_name)
      WHEN te.paid_to_type = 'staff'  THEN COALESCE(s2.fullName, te.paid_to_name)
      ELSE te.paid_to_name
  END AS paid_to_name
FROM
  tripexpenses_data te
LEFT JOIN driver_register d1 ON te.driver1_id = d1.id
LEFT JOIN driver_register d2 ON te.driver2_id = d2.id
LEFT JOIN helper_register h ON te.helper_id = h.id
LEFT JOIN staff_register s ON te.conductor_id = s.id
LEFT JOIN driver_register d3 ON te.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON te.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON te.paid_to_id = s2.id
WHERE
  te.c_number = '${data.serviceNo}'
  AND te.d_in = 0;


        `;
  } else {
    var QRY_TO_EXEC = `SELECT * from mainvoucher_subt where d_in=0 and 	c_number='${data.serviceNo}'`;
  }
  console.log(QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.gettripdeletedmodaldataMdl = function (data, callback) {
  var cntxtDtls = "in gettripdeletedmodaldataMdl";

  var QRY_TO_EXEC = `SELECT * from  expensive_details where  serial_no='${data.serviceNo}';
        SELECT * FROM tripexpenses_data where id = '${data.serviceNo}';
        `;

  console.log(QRY_TO_EXEC)

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitlaundrytypemainmastersMdl = function (data, callback) {
  var cntxtDtls = "in submitlaundrytypemainmastersMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    product_name: data.vouchertype,
    i_ts: date,
    d_in: 0,
  };
  //console.log()dta);

  var QRY_TO_EXEC = `insert into laundryproduct_t SET ? `;
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getlaundrytypemainmastersMdl = function (data, callback) {
  var cntxtDtls = "in getlaundrytypemainmastersMdl";
  var QRY_TO_EXEC = `select * from laundryproduct_t where d_in=0  order by id ASC;`;
  //console.log()QRY_TO_EXEC, 50078);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// Renames a laundry product in laundryproduct_t. This used to be routed to
// editvouchernamemdl, which updates `voucher_type` - a different table with its
// own id sequence. Renaming product #3 renamed voucher type #3, so the product
// name never changed while every voucher, approval and report reading that type
// silently showed the new name. Same story for the delete.
exports.editlaundrytypemainmastersMdl = function (data, callback) {
  var cntxtDtls = "in editlaundrytypemainmastersMdl";
  var id = parseInt(data.id) || 0;
  if (!id || !String(data.vouchertype || "").trim()) {
    callback(new Error("A product id and name are both required"), null);
    return;
  }
  dbutil.execupdateQuery(
    sqldb,
    `update laundryproduct_t set product_name = ? where id = ? and d_in = 0`,
    [String(data.vouchertype).trim(), id],
    cntxtDtls,
    function (err, results) {
      if (err) { callback(err, results); return; }
      if (results && results.affectedRows === 0) {
        callback(new Error("No laundry product with id " + id), results);
        return;
      }
      callback(null, results);
    }
  );
};
exports.dellaundrytypemainmastersMdl = function (data, callback) {
  var cntxtDtls = "in dellaundrytypemainmastersMdl";
  var id = parseInt(data.id) || 0;
  if (!id) { callback(new Error("A product id is required"), null); return; }
  dbutil.execupdateQuery(
    sqldb,
    `update laundryproduct_t set d_in = 1 where id = ? and d_in = 0`,
    [id],
    cntxtDtls,
    function (err, results) {
      if (err) { callback(err, results); return; }
      if (results && results.affectedRows === 0) {
        callback(new Error("No laundry product with id " + id), results);
        return;
      }
      callback(null, results);
    }
  );
};

////////laundry post code starts
exports.submitlaundrydataMdlreferencenumber = function (callback) {
  var cntxtDtls = "in submitlaundrydataMdlreferencenumber";
  var QRY_TO_EXEC = `SELECT c_id FROM mainlaundry_t  WHERE d_in='0' order by id desc limit 1 ;`;
  //console.log()QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitlaundrymaindata = function (c_number, c_id, data, callback) {
  const cntxtDtls = "in submitlaundrymaindata";
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const dta = {
    description: data.expensedetails.description,
    name: data.expensedetails.name,
    valueDate: data.expensedetails.valueDate,
    vehicleNo: data.expensedetails.vehicleNo,
    creditanddebitamount: data.creditanddebitamount,
    i_ts: curDate,
    vouchertype: data.expensedetails.vouchertype,
    voucherdate: data.expensedetails.voucherdate,
    c_number: c_number,
    c_id: c_id,
    entry_by: data.named,
    user_id: data.user_id,
    fromdate: data.expensedetails.fromdate,
    todate: data.expensedetails.todate,
  };
  const QRY_TO_EXEC = `INSERT INTO mainlaundry_t SET ?;`;
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.submitlaundrysubtable = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitlaundrysubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];
  //console.log()data, 7309);

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }
  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  const selectedledger = data.expensedetails?.selectedledger || {};

  data.patientsTstdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: patient.debitaccount || null,
      amount: patient.d_test_amount || 0,
      child: selectedledger.child || null,
      district_id: selectedledger.district_id || null,
      mandal_id: selectedledger.mandal_id || null,
      subchildtwo: selectedledger.subchildtwo || null,
      expensives: selectedledger.temple_name || null,
      village_id: selectedledger.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      user_id: data.user_id,
      staticname: selectedledger.staticname || null,
      mandal_name: selectedledger.mandal_name || null,
      subchildtwo_id: selectedledger.subchildtwo_id || null,
      description: data.expensedetails.description,
      name: data.expensedetails.name,
      valueDate: data.expensedetails.valueDate,
      vehicleNo: data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.voucher_type,
      voucherdate: data.expensedetails.voucherdate,
      product_name: patient.d_test_name?.product_name || null,
      parent_subgroup_id: selectedledger.parent_subgroup_id,
      parent_subchild_id: selectedledger.parent_subchild_id,
      parent_grp_level: selectedledger.parent_grp_level,
      ledger_id: selectedledger.ledger_id,
    };

    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into laundry_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);

  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO laundry_subt SET ?`;

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

///fuei post code starts
exports.mainfuelticketMdl = function (callback) {
  var cntxtDtls = "in mainfuelticketMdl";
  // var QRY_TO_EXEC = `SELECT c_id FROM fuelentry_subt  WHERE d_in='0' order by id desc limit 1 ;`;
  var QRY_TO_EXEC = `SELECT max(c_id) as c_id FROM fuelentry_subt  WHERE d_in='0' order by id desc limit 1 ;`;
  //console.log()QRY_TO_EXEC, 7610);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitfuelentrymaindata = function (c_number, c_id, data, callback) {
  // console.log(data, 7282);
  const cntxtDtls = "in submitvoucherentrymaindata";
  // const curDate = moment().utcOffset("+05:30").format('YYYY-MM-DD HH:mm:ss');
  //console.log()data.previousOdometer1, 7512)
  const dta = {
    date: data.date,
    vehicle_number: data.vehicleNumber,
    // previous_odometer: data.previousOdometer1,
    prev_odometer: data.previousOdometer1=='null' ? 0 : data.previousOdometer1,
    present_odometer: data.presentOdometer || 0,
    driver1: data.driver1,
    driver2: data.driver2, 
    quantity_filled: data.qtyFilled,
    price_per_liter: data.pricePerLitre,
    total_bill: data.totalBill,
    avg_kmpl: data.averageKMPL,
    // The main fuel row stores the side totals, while fuelentry_subt stores
    // each ledger allocation. Using only row zero made the displayed debit / credit
    // figures stale or incomplete whenever an entry had multiple ledgers.
    debit_account: (Array.isArray(data.patientsTstdts) ? data.patientsTstdts : [])
      .reduce((sum, row) => sum + (Number(row && row.d_test_amount) || 0), 0),
    credit_account: (Array.isArray(data.creditaddrowdts) ? data.creditaddrowdts : [])
      .reduce((sum, row) => sum + (Number(row && row.creditamount) || 0), 0),
    d_in: 0,
    c_number: c_number,
    c_id: c_id,
    entry_by: data.named,
    user_id: data.user_id,
    previous_odometer: data.previousodometer,
    service_number: data.serviceNumber,
    kilometers: data.kilometers,
    target: data.fueltraget,
    driver1_id: data.driver1_id,
    driver2_id: data.driver2_id,
    issparetank: data.issparetank
  };

  // console.log(dta)
  const QRY_TO_EXEC = `INSERT INTO  fuel_entry SET ?;`;
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

 exports.editsubmitfuelentrysubtable = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitfuelentrysubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];
  //console.log()data, 7403);
  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  data.creditaddrowdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: "Credit Account",
      amount: data.creditaddrowdts[index].creditamount || 0,
      child: data.creditaddrowdts[index].creditledger.child || null,
      district_id: data.creditaddrowdts[index].creditledger.district_id || null,
      mandal_id: data.creditaddrowdts[index].creditledger.mandal_id || null,
      subchildtwo: data.creditaddrowdts[index].creditledger.subchildtwo || null,
      expensives: data.creditaddrowdts[index].creditledger.temple_name || null,
      village_id: data.creditaddrowdts[index].creditledger.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.entry_by,
      staticname: data.creditaddrowdts[index].creditledger.staticname || null,
      mandal_name: data.creditaddrowdts[index].creditledger.mandal_name || null,
      subchildtwo_id:
        data.creditaddrowdts[index].creditledger.subchildtwo_id || null,
      user_id: data.user_id,
      vehicleNo: data.vehicleNumber,
      // creditanddebitamount: (data.patientsTstdts[0].d_test_amount + data.creditaddrowdts[0].creditamount),
      // debit_amount: data.patientsTstdts[index].d_test_amount,
      // credit_amount: data.creditaddrowdts[index].creditamount,
      status: 0,
      d_in: 0,
      voucherdate: data.date,
      parent_subgroup_id:
        data.creditaddrowdts[index].creditledger.parent_subgroup_id,
      parent_subchild_id:
        data.creditaddrowdts[index].creditledger.parent_subchild_id,
      parent_grp_level:
        data.creditaddrowdts[index].creditledger.parent_grp_level,
      ledger_id: data.creditaddrowdts[index].creditledger.ledger_id,
    };
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert 1:", insertRows);
  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO fuelentry_subt SET ?`;
  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          console.error(`? Insert error at index ${i}:`, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };
  insertNext(); // Start insert loop
};

 exports.editsubmitfuelentrysubtableseconddata = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitfuelentrysubtableseconddata";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.patientsTstdts.forEach((patient, index) => {
    const credit = data.patientsTstdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: "Debit Account",
      amount: data.patientsTstdts[index].d_test_amount || 0,
      child: data.patientsTstdts[index].d_test_name.child || null,
      district_id: data.patientsTstdts[index].d_test_name.district_id || null,
      mandal_id: data.patientsTstdts[index].d_test_name.mandal_id || null,
      subchildtwo: data.patientsTstdts[index].d_test_name.subchildtwo || null,
      expensives: data.patientsTstdts[index].d_test_name.temple_name || null,
      village_id: data.patientsTstdts[index].d_test_name.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.entry_by,
      user_id: data.user_id,
      staticname: data.patientsTstdts[index].d_test_name.staticname || null,
      mandal_name: data.patientsTstdts[index].d_test_name.mandal_name || null,
      subchildtwo_id:
        data.patientsTstdts[index].d_test_name.subchildtwo_id || null,
      vehicleNo: data.vehicleNumber,
      // creditanddebitamount: (data.patientsTstdts[0].d_test_amount + data.creditaddrowdts[0].creditamount),
      // debit_amount: data.patientsTstdts[index].d_test_amount,
      // credit_amount: data.creditaddrowdts[index].creditamount,
      status: 0,
      d_in: 0,
      voucherdate: data.date,
      parent_subgroup_id:
        data.patientsTstdts[index].d_test_name.parent_subgroup_id,
      parent_subchild_id:
        data.patientsTstdts[index].d_test_name.parent_subchild_id,
      parent_grp_level: data.patientsTstdts[index].d_test_name.parent_grp_level,
      ledger_id: data.patientsTstdts[index].d_test_name.ledger_id,
    };
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert2:", insertRows);

  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO fuelentry_subt SET ?`;

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          console.error(`? Insert error at index ${i}:`, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};
exports.submitfuelentrysubtable = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitfuelentrysubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];
  //console.log()data, 7403);
  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.creditaddrowdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: "Credit Account",
      amount: data.creditaddrowdts[index].creditamount || 0,
      child: data.creditaddrowdts[index].creditledger.child || null,
      district_id: data.creditaddrowdts[index].creditledger.district_id || null,
      mandal_id: data.creditaddrowdts[index].creditledger.mandal_id || null,
      subchildtwo: data.creditaddrowdts[index].creditledger.subchildtwo || null,
      expensives: data.creditaddrowdts[index].creditledger.temple_name || null,
      village_id: data.creditaddrowdts[index].creditledger.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      staticname: data.creditaddrowdts[index].creditledger.staticname || null,
      mandal_name: data.creditaddrowdts[index].creditledger.mandal_name || null,
      subchildtwo_id:
        data.creditaddrowdts[index].creditledger.subchildtwo_id || null,
      user_id: data.user_id,
      vehicleNo: data.vehicleNumber,
      // creditanddebitamount: (data.patientsTstdts[0].d_test_amount + data.creditaddrowdts[0].creditamount),
      // debit_amount: data.patientsTstdts[index].d_test_amount,
      // credit_amount: data.creditaddrowdts[index].creditamount,
      status: 0,
      d_in: 0,
      voucherdate: data.date,
      parent_subgroup_id:
        data.creditaddrowdts[index].creditledger.parent_subgroup_id,
      parent_subchild_id:
        data.creditaddrowdts[index].creditledger.parent_subchild_id,
      parent_grp_level:
        data.creditaddrowdts[index].creditledger.parent_grp_level,
      ledger_id: data.creditaddrowdts[index].creditledger.ledger_id,
    };
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert 1:", insertRows);
  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO fuelentry_subt SET ?`;
  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          console.error(`? Insert error at index ${i}:`, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };
  insertNext(); // Start insert loop
};

exports.submitfuelentrysubtableseconddata = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitfuelentrysubtableseconddata";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.patientsTstdts.forEach((patient, index) => {
    const credit = data.patientsTstdts[index] || {};

    const row = {
      lastinsert_id: lastid,
      account_type: "Debit Account",
      amount: data.patientsTstdts[index].d_test_amount || 0,
      child: data.patientsTstdts[index].d_test_name.child || null,
      district_id: data.patientsTstdts[index].d_test_name.district_id || null,
      mandal_id: data.patientsTstdts[index].d_test_name.mandal_id || null,
      subchildtwo: data.patientsTstdts[index].d_test_name.subchildtwo || null,
      expensives: data.patientsTstdts[index].d_test_name.temple_name || null,
      village_id: data.patientsTstdts[index].d_test_name.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      user_id: data.user_id,
      staticname: data.patientsTstdts[index].d_test_name.staticname || null,
      mandal_name: data.patientsTstdts[index].d_test_name.mandal_name || null,
      subchildtwo_id:
        data.patientsTstdts[index].d_test_name.subchildtwo_id || null,
      vehicleNo: data.vehicleNumber,
      // creditanddebitamount: (data.patientsTstdts[0].d_test_amount + data.creditaddrowdts[0].creditamount),
      // debit_amount: data.patientsTstdts[index].d_test_amount,
      // credit_amount: data.creditaddrowdts[index].creditamount,
      status: 0,
      d_in: 0,
      voucherdate: data.date,
      parent_subgroup_id:
        data.patientsTstdts[index].d_test_name.parent_subgroup_id,
      parent_subchild_id:
        data.patientsTstdts[index].d_test_name.parent_subchild_id,
      parent_grp_level: data.patientsTstdts[index].d_test_name.parent_grp_level,
      ledger_id: data.patientsTstdts[index].d_test_name.ledger_id,
    };
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert2:", insertRows);

  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO fuelentry_subt SET ?`;

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          console.error(`? Insert error at index ${i}:`, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

exports.setpreviousodometerMdl = function (data, callback) {
  var cntxtDtls = "in setpreviousodometerMdl";
  var m = [data.presentOdometer, data.busid];
  //console.log()m);

  var QRY_TO_EXEC = `UPDATE busses SET odometer = ? WHERE id=?`;

  //console.log()QRY_TO_EXEC);

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletefueldataMdl1 = function (data, callback) {
  const QRY_TO_EXEC = `
    update fuel_entry set d_in = 1,deletedby_id='${data.deletedby_id}',deletedby_name='${data.deletedby_name}',deletedby_date='${data.deletedby_date}' WHERE c_number = '${data.c_number}';
    update fuelentry_subt set d_in = 1 WHERE c_number = '${data.c_number}';
  `;

  //   console.log(QRY_TO_EXEC,4319)

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      data,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, data);
  }
};

exports.updatemaintablesubtableMdl = function (data, callback) {
  const QRY_TO_EXEC = `
    update fuel_entry set d_in = 2 WHERE c_number = '${data.c_number}';
    update fuelentry_subt set d_in = 2 WHERE c_number = '${data.c_number}';
  `;
  //console.log()QRY_TO_EXEC);

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      data,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, data);
  }
};

exports.updatemaintablesubtablerefeMdl = function (c_id, data, callback) {
  //console.log()c_id, 7953);
  const QRY_TO_EXEC = `
    UPDATE fuel_entry 
    SET c_id = '${data.id}', c_number = '${data.c_number}',updatedid ='${data.user_id}',updatedby ='${data.named}'
    WHERE c_number = '${data.c_number}';

    UPDATE fuelentry_subt 
    SET c_id = '${data.id}', c_number ='${data.c_number}',updatedid ='${data.user_id}',updatedby ='${data.named}'
    WHERE c_id = '${c_id}';
  `;
  //console.log()QRY_TO_EXEC, 7962);

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      data,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, data);
  }
};

 exports.submitfuelentryupdatemaindata = function (
  c_number,
  c_id,
  data,
  callback
) {
  const cntxtDtls = "in submitfuelentryupdatemaindata";
  const dta = {
    date: data.date,
    vehicle_number: data.vehicleNumber,
    prev_odometer: data.previousOdometer, // ? Corrected
    present_odometer: data.presentOdometer,
    driver1: data.driver1,
    driver2: data.driver2,
    quantity_filled: data.qtyFilled,
    price_per_liter: data.pricePerLitre,
    total_bill: data.totalBill,
    avg_kmpl: data.averageKMPL,
    debit_account: (Array.isArray(data.patientsTstdts) ? data.patientsTstdts : [])
      .reduce((sum, row) => sum + (Number(row && row.d_test_amount) || 0), 0),
    credit_account: (Array.isArray(data.creditaddrowdts) ? data.creditaddrowdts : [])
      .reduce((sum, row) => sum + (Number(row && row.creditamount) || 0), 0),
    d_in: 0,
    c_number: c_number,
    c_id: c_id,
    entry_by: data.entry_by,
    user_id: data.user_id,
    previous_odometer: data.previousOdometer,
    service_number: data.serviceNumber,
    kilometers: data.kilometers,
    target: data.fueltraget,
    updatedid: data.updatedid,
    updatedby: data.updatedby,
    updated_date: data.updated_date,
    driver1_id: data.driver1_id,
    driver2_id: data.driver2_id,
    issparetank:data.issparetank
  };
  const QRY_TO_EXEC = `INSERT INTO  fuel_entry SET ?;`;
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

///update fuel code ends

exports.getVehicleDetailsMdl = function (data, callback) {
  var cntxtDtls = "in getbetaMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `SELECT * from busses where d_in=0 and   bus_no='${data.bus_no}'`;
  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.Selectdatagetfinaltranscationsreport1Mdl = function (data, callback) {
  var cntxtDtls = "in Selectdatagetfinaltranscationsreport1Mdl";
  //console.log()data, 7711);

  // Base conditions
  var expenseCondition = "d_in='0' AND admin_status='1'";
  var voucherCondition = "d_in='0' AND status='1' AND " + voucherHeaderApproved('mainvoucher_subt');
  var fuelCondition = "d_in='0' AND admin_status='1'";
  var laundryCondition = "d_in='0' AND admin_status='1'";
  var jobCondition = "d_in='0' AND admin_status='1'";
  if (data.fromdate && data.todate) {
    const dateFilter = `DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}'`;
    expenseCondition += ` AND ${dateFilter}`;
    if (data.ledger_name) expenseCondition += ` AND temple_name = '${data.ledger_name}'`;
    voucherCondition += ` AND ${dateFilter}`;
    if (data.ledger_name) voucherCondition += ` AND expensives = '${data.ledger_name}'`;
    fuelCondition += ` AND ${dateFilter}`;
    if (data.ledger_name) fuelCondition += ` AND expensives = '${data.ledger_name}'`;
    laundryCondition += ` AND ${dateFilter}`;
    if (data.ledger_name) laundryCondition += ` AND expensives = '${data.ledger_name}'`;
    jobCondition += ` AND ${dateFilter}`;
    if (data.ledger_name) jobCondition += ` AND expensives = '${data.ledger_name}'`;
  }

  const QRY_TO_EXEC = `
        SELECT * FROM expensive_details WHERE ${tripRowsWithoutVoucher('')} AND ${expenseCondition};
        SELECT * FROM mainvoucher_subt WHERE ${voucherCondition};
        SELECT * FROM fuelentry_subt WHERE ${fuelCondition};
        SELECT * FROM  laundrybill_subt WHERE ${laundryCondition};
        SELECT * FROM jobsheet_subt WHERE ${jobCondition};
    `;

  //console.log()QRY_TO_EXEC, 8081);

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.getledgernameMdl = function (callback) {
  var cntxtDtls = "in getledgernameMdl";
  const QRY_TO_EXEC = `
    select *,mainmasterssubchildtwo.id as ledger_id from mainmasterssubchildtwo where d_in=0`;
  // console.log(QRY_TO_EXEC )
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getmainmasterssubgroupMdl = function (callback) {
  var cntxtDtls = "in getmainmasterssubgroupMdl";
  const QRY_TO_EXEC = `
    SELECT * FROM mainmasterssubgroup where d_in=0`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getmainmasterssubchildMdl = function (callback) {
  var cntxtDtls = "in getmainmasterssubchildMdl";
  const QRY_TO_EXEC = `
    SELECT * FROM mainmasterssubchild where d_in=0`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getlaundryreportdataMdl = function (callback) {
  var cntxtDtls = "in getlaundryreportdataMdl";
  var QRY_TO_EXEC = `SELECT sm.lastinsert_id as lastinserid,sm.expensives,sm.account_type,sm.ledger_id,sm.expensives,sm.amount,sm.child,sm.expensives,sm.id,sm.product_name,m.name,m.vouchertype,m.voucherdate,m.fromdate,m.c_number,m.id as mainid,m.todate,sm.d_in,m.d_in FROM mainlaundry_t as m JOIN laundry_subt as sm ON sm.c_number=m.c_number WHERE sm.d_in=0 and m.d_in=0`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};


// exports.getlaundryreportdataMdl = function (callback) {
//   const cntxtDtls = "in getlaundryreportdataMdl";

//   const QRY_TO_EXEC = `
//     SELECT 
//       sm.lastinsert_id as lastinserid,
//       sm.expensives,
//       sm.account_type,
//       sm.ledger_id,
//       sm.amount,
//       sm.child,
//       sm.id,
//       sm.product_name,
//       m.name,
//       m.vouchertype,
//       m.voucherdate,
//       m.fromdate,
//       m.c_number,
//       m.id as mainid,
//       m.todate,
//       sm.d_in,
//       m.d_in 
//     FROM mainlaundry_t as m 
//     JOIN laundry_subt as sm 
//       ON sm.c_number = m.c_number 
//     WHERE sm.d_in = 0 
//       AND m.d_in = 0`;

//   if (typeof callback === "function") {
//     dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, callback);
//   } else {
//     return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
//   }
// };


exports.getvendorlistlaundrydropdownMdl = function (callback) {
  var cntxtDtls = "in getvendorlistlaundrydropdownMdl";
  const QRY_TO_EXEC = `
    SELECT name, expensives, SUM(amount) AS total_amount FROM laundry_subt WHERE d_in = 0 GROUP BY name, expensives;`;
    // select * from laundry_subt where d_in=0 group by name
  //console.log()QRY_TO_EXEC, 7675);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.SelectedvendordropdownoptionMdl = function (data, callback) {
  var cntxtDtls = "in SelectedvendordropdownoptionMdl";

  const QRY_TO_EXEC = `SELECT * FROM  laundry_subt WHERE d_in='0' and name= '${data.ledger_name}';`;

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.updateLaundryDataMdl = function (data, callback) {
  var cntxtDtls = "in updateLaundryDataMdl";

  const today = new Date();
  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, "0"); // Months are 0-indexed
  const day = String(today.getDate()).padStart(2, "0");

  const formattedDate = `${year}-${month}-${day}`;

  let parentdata = data.parent;

  const QRY_TO_EXEC = `
        UPDATE mainlaundry_t 
        SET 
            name='${parentdata.name}',
            creditanddebitamount='${parentdata.creditanddebitamount}',
            vouchertype='${parentdata.vouchertype}',
            voucherdate='${parentdata.voucherdate}',
            fromdate='${parentdata.fromdate}',
            todate='${parentdata.todate}',
            updated_by='${parentdata.user_id}',
            updated_at='${formattedDate}'
        WHERE c_number='${parentdata.c_number}'
    `;

  // console.log(QRY_TO_EXEC)

  const SELECT_QUERY = `
        SELECT * FROM mainlaundry_t 
        WHERE c_number='${parentdata.c_number}'
    `;

  if (callback && typeof callback === "function") {
    // Execute update query first
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, updateResult) {
        if (err) return callback(err);

        // Then select the updated record
        dbutil.execQuery(
          sqldb,
          SELECT_QUERY,
          cntxtDtls,
          function (err, selectResult) {
            callback(err, selectResult);
          }
        );
      }
    );
  } else {
    // Promise-style return if no callback
    return dbutil
      .execQuery(sqldb, QRY_TO_EXEC, cntxtDtls)
      .then(() =>
        dbutil.execQuery(sqldb, SELECT_QUERY, cntxtDtls)
      );
  }
};

exports.updateLaundryDataMdl1 = function (data, c_id, c_number, callback) {
  var cntxtDtls = "in updateLaundryDataMdl1";

  const today = new Date();
  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, "0");
  const day = String(today.getDate()).padStart(2, "0");
  const formattedDate = `${year}-${month}-${day}`;

  let childata = data.child; // array of objects

  // 1. Update existing rows to mark d_in = 1
  const updateDInQuery = `UPDATE laundry_subt SET d_in = 1 WHERE c_number = '${c_number}'`;

  dbutil.execQuery(
    sqldb,
    updateDInQuery,
    cntxtDtls,
    function (err, results) {
      if (err) return callback(err);

      // 2. Insert new rows from childata
      let processedCount = 0;
      let errorOccurred = false;

      childata.forEach((child) => {
        const insertQuery = `
                INSERT INTO laundry_subt (
                    parent_subgroup_id, parent_subchild_id, parent_grp_level, ledger_id,
                    account_type, amount, creditanddebitamount, child, staticname,
                    district_id, mandal_name, mandal_id, subchildtwo, subchildtwo_id,
                    expensives, village_id, i_ts, d_in, lastinsert_id, status, c_number,
                    c_id, entry_by, user_id, description, name, valueDate, vehicleNo,
                    vouchertype, voucherdate, product_name
                ) VALUES (
                    '${child.parent_subgroup_id}', '${child.parent_subchild_id}', '${child.parent_grp_level}', '${child.ledger_id}',
                    '${child.account_type}', '${child.amount}', '${child.creditanddebitamount}', '${child.child}', '${child.staticname}',
                    '${child.district_id}', '${child.mandal_name}', '${child.mandal_id}', '${child.subchildtwo}', '${child.subchildtwo_id}',
                    '${child.expensives}', '${child.village_id}', '${formattedDate}', '${child.d_in}', '${c_id}', '${child.status}', '${child.c_number}',
                    '${c_id}', '${child.entry_by}', '${child.user_id}', '${child.description}', '${child.name}', '${child.valueDate}', '${child.vehicleNo}',
                    '${child.vouchertype}', '${child.voucherdate}', '${child.product_name}'
                )
            `;

        dbutil.execQuery(
          sqldb,
          insertQuery,
          cntxtDtls,
          function (err, results) {
            if (err) {
              errorOccurred = true;
              return callback(err);
            }

            processedCount++;
            if (processedCount === childata.length && !errorOccurred) {
              callback(null, {
                message: "Rows updated and inserted successfully",
              });
            }
          }
        );
      });

      // In case childata array is empty, call callback immediately
      if (childata.length === 0) {
        callback(null, { message: "Rows updated, no new data to insert" });
      }
    }
  );
};

///submit laundry bill post code starts
exports.laundrybillrefMdl = function (callback) {
  var cntxtDtls = "in laundrybillrefMdl";
  var QRY_TO_EXEC = `SELECT c_id FROM laundrybill_maint  WHERE d_in='0' order by id desc limit 1 ;`;
  //console.log()QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitlaundrybillmaindata = function (
  c_number,
  c_id,
  dataArray,
  callback
) {
  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return callback && callback(new Error("No data provided"));
  }

  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  // Prepare an array of insert objects
  const records = dataArray.map((data) => {
    const maindata = data.maindata || {};
    console.log(data.service_no, 'model');

    return {
      date: data.date_of_selection,
      account_type: maindata.account_type || "",
      child: maindata.child || "",
      staticname: maindata.staticname || "",
      district_id: maindata.district_id || "",
      mandal_name: maindata.mandal_name || "",
      mandal_id: maindata.mandal_id || "",
      subchildtwo: maindata.subchildtwo || "",
      subchildtwo_id: maindata.subchildtwo_id || "",
      expensives: maindata.expensives || "",
      village_id: maindata.village_id || "",
      voucherdate: maindata.voucherdate || "",
      vouchertype: maindata.vouchertype || "",
      name: maindata.name || "",
      c_number: c_number,
      c_id: c_id,
      entry_by: dataArray[0].created_name,
      user_id: dataArray[0].created_by,
      totalamount: data.total || "",
      its_1: curDate,
      remarks: data.remarks || "",
      vehicle_no: data.vehicle_no,
      service_no: data.service_no,
      // Added laundry item fields
      blanket_qty: data.blanket_qty || 0,
      blanket_rate: data.blanket_rate || 0,
      blanket_amount: data.blanket_amount || 0,

      white_qty: data.white_qty || 0,
      white_rate: data.white_rate || 0,
      white_amount: data.white_amount || 0,

      pillow_qty: data.pillow_qty || 0,
      pillow_rate: data.pillow_rate || 0,
      pillow_amount: data.pillow_amount || 0,

      cover_qty: data.cover_qty || 0,
      cover_rate: data.cover_rate || 0,
      cover_amount: data.cover_amount || 0,

      curtain_qty: data.curtain_qty || 0,
      curtain_rate: data.curtain_rate || 0,
      curtain_amount: data.curtain_amount || 0,
    };
  });

  const QRY_TO_EXEC = `INSERT INTO laundrybill_maint SET ?;`;

  // Use async iteration to insert all
  let inserted = 0;
  records.forEach((record, index) => {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      record,
      "in submitlaundrybillmaindata",
      (err, result) => {
        if (err) return callback && callback(err);
        inserted++;
        if (inserted === records.length) {
          return (
            callback &&
            callback(null, {
              message: "All records inserted successfully",
              count: inserted,
            })
          );
        }
      }
    );
  });
};

exports.submitlaundrybillsubtable = function (
  c_number,
  c_id,
  dataArray,
  lastid,
  callback
) {
  const cntxtDtls = "in submitlaundrybillsubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return callback(new Error("Invalid dataArray"));
  }

  const data = dataArray[0]; // Credit is one-time
  const creditRow = data.creditaddrowdts[0] || {};
  const creditLedger = creditRow.creditledger || {};

  const row = {
    lastinsert_id: lastid,
    account_type: "Credit Account",
    amount: creditRow.creditamount || 0,
    child: creditLedger.child || null,
    district_id: creditLedger.district_id || null,
    mandal_id: creditLedger.mandal_id || null,
    subchildtwo: creditLedger.subchildtwo || null,
    expensives: creditLedger.temple_name || null,
    village_id: creditLedger.village_id || null,
    its_1: curDate,
    c_number: c_number,
    c_id: c_id,
    staticname: creditLedger.staticname || null,
    mandal_name: creditLedger.mandal_name || null,
    subchildtwo_id: creditLedger.subchildtwo_id || null,
    entry_by: dataArray[0].created_name,
    user_id: dataArray[0].created_by,
    vehicleNo: null,
    debit_amount: 0,
    credit_amount: creditRow.creditamount || 0,
    status: 0,
    d_in: 0,
    parent_subgroup_id: creditLedger.parent_subgroup_id,
    parent_subchild_id: creditLedger.parent_subchild_id,
    parent_grp_level: creditLedger.parent_grp_level,
    ledger_id: creditLedger.ledger_id,

    // Laundry columns set to zero
    blanket_qty: 0,
    blanket_rate: 0,
    blanket_amount: 0,
    white_qty: 0,
    white_rate: 0,
    white_amount: 0,
    pillow_qty: 0,
    pillow_rate: 0,
    pillow_amount: 0,
    cover_qty: 0,
    cover_rate: 0,
    cover_amount: 0,
    curtain_qty: 0,
    curtain_rate: 0,
    curtain_amount: 0,
    total: 0,
    i_ts: dataArray[0].date_of_selection,
    remarks: dataArray[0].remarks,
  };

  const QRY_TO_EXEC = `INSERT INTO laundrybill_subt SET ?`;

  dbutil.sqlinjection(
    sqldb,
    QRY_TO_EXEC,
    row,
    cntxtDtls,
    (err, result) => {
      if (err) return callback(err);
      return callback(null, { message: "Credit Account inserted", count: 1 });
    }
  );
};
//tow
exports.submitlaundrysubtableseconddata = function (
  c_number,
  c_id,
  dataArray,
  lastid,
  callback
) {
  const cntxtDtls = "in submitlaundrysubtableseconddata";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return callback(new Error("Invalid or empty dataArray"));
  }

  const QRY_TO_EXEC = `INSERT INTO laundrybill_subt SET ?`;
  let parentIndex = 0;
  let childIndex = 0;

  function insertNext() {
    if (parentIndex >= dataArray.length) {
      // ? Done with all parents
      return callback(null, {
        message: `Insertion complete`,
        count: parentIndex,
      });
    }

    const parentItem = dataArray[parentIndex];

    // ? Get all test rows inside patientsTstdts
    const patientsTests = Array.isArray(parentItem.patientsTstdts)
      ? parentItem.patientsTstdts
      : [];

    if (childIndex >= patientsTests.length) {
      // ? Move to next parent item
      parentIndex++;
      childIndex = 0;
      return insertNext();
    }

    const testItem = patientsTests[childIndex];

    // Skip if invalid
    if (!testItem || typeof testItem !== "object") {
      childIndex++;
      return insertNext();
    }

    const patientData = testItem.d_test_name || {};

    const row = {
      lastinsert_id: lastid,
      account_type: testItem.debitaccount || "Debit Account",
      amount: testItem.d_test_amount || 0,
      child: patientData.child || null,
      district_id: patientData.district_id || null,
      mandal_id: patientData.mandal_id || null,
      subchildtwo: patientData.subchildtwo || null,
      expensives: patientData.temple_name || null,
      village_id: patientData.village_id || null,
      staticname: patientData.staticname || null,
      mandal_name: patientData.mandal_name || null,
      subchildtwo_id: patientData.subchildtwo_id || null,
      parent_subgroup_id: patientData.parent_subgroup_id || null,
      parent_subchild_id: patientData.parent_subchild_id || null,
      parent_grp_level: patientData.parent_grp_level || null,
      ledger_id: patientData.ledger_id || null,
      vehicleNo: parentItem.vehicle_no || null,
      entry_by: dataArray[0].created_name,
      user_id: dataArray[0].created_by,
      its_1: curDate,
      c_number: c_number,
      c_id: c_id,
      debit_amount: testItem.d_test_amount || 0,
      credit_amount: 0,
      status: 0,
      d_in: 0,
      blanket_qty: parentItem.blanket_qty || 0,
      blanket_rate: parentItem.blanket_rate || 0,
      blanket_amount: parentItem.blanket_amount || 0,
      white_qty: parentItem.white_qty || 0,
      white_rate: parentItem.white_rate || 0,
      white_amount: parentItem.white_amount || 0,
      pillow_qty: parentItem.pillow_qty || 0,
      pillow_rate: parentItem.pillow_rate || 0,
      pillow_amount: parentItem.pillow_amount || 0,
      cover_qty: parentItem.cover_qty || 0,
      cover_rate: parentItem.cover_rate || 0,
      cover_amount: parentItem.cover_amount || 0,
      curtain_qty: parentItem.curtain_qty || 0,
      curtain_rate: parentItem.curtain_rate || 0,
      curtain_amount: parentItem.curtain_amount || 0,
      total: testItem.d_test_amount || 0,
      i_ts: parentItem.date_of_selection || curDate,
      remarks: parentItem.remarks || null,
    };

    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      row,
      cntxtDtls,
      (err, result) => {
        if (err) {
          console.error("Insert error:", err);
          return callback(err);
        }
        console.log(
          `? Inserted test ${childIndex + 1} of parent ${parentIndex + 1}`
        );
        childIndex++;
        insertNext();
      }
    );
  }

  insertNext();
};

exports.setLaundrybillMainInactive = function (c_number, callback) {
  const QRY = `UPDATE laundrybill_maint SET d_in = 2 WHERE c_number = ?`;
  dbutil.sqlinjection(
    sqldb,
    QRY,
    [c_number],
    "setLaundrybillMainInactive",
    callback
  );
};

// Mark sub table records as inactive for given c_number
exports.setLaundrySubbillMainInactive = function (c_number, callback) {
  const QRY = `UPDATE laundrybill_subt SET d_in = 2 WHERE c_number = ?`;
  dbutil.sqlinjection(
    sqldb,
    QRY,
    [c_number],
    "setLaundrybillSubInactive",
    callback
  );
};

exports.updatelaundrybillmaindata = function (
  c_number,
  c_id,
  dataArray,
  callback
) {
  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return callback && callback(new Error("No data provided"));
  }
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const records = dataArray.map((data) => {
    const maindata = data.maindata || {};
    return {
      account_type: maindata.account_type || "",
      child: maindata.child || "",
      staticname: maindata.staticname || "",
      district_id: maindata.district_id || "",
      mandal_name: maindata.mandal_name || "",
      mandal_id: maindata.mandal_id || "",
      subchildtwo: maindata.subchildtwo || "",
      subchildtwo_id: maindata.subchildtwo_id || "",
      expensives: maindata.expensives || "",
      village_id: maindata.village_id || "",
      voucherdate: maindata.voucherdate || "",
      vouchertype: maindata.vouchertype || "",
      name: maindata.name || "",
      totalamount: data.total || "",
      remarks: data.remarks || "",
      vehicle_no: data.vehicle_no,
      service_no: data.service_no,
      blanket_qty: data.blanket_qty || 0,
      blanket_rate: data.blanket_rate || 0,
      blanket_amount: data.blanket_amount || 0,
      white_qty: data.white_qty || 0,
      white_rate: data.white_rate || 0,
      white_amount: data.white_amount || 0,
      pillow_qty: data.pillow_qty || 0,
      pillow_rate: data.pillow_rate || 0,
      pillow_amount: data.pillow_amount || 0,
      cover_qty: data.cover_qty || 0,
      cover_rate: data.cover_rate || 0,
      cover_amount: data.cover_amount || 0,
      curtain_qty: data.curtain_qty || 0,
      curtain_rate: data.curtain_rate || 0,
      curtain_amount: data.curtain_amount || 0,
      // Audit fields
      updated_by: dataArray[0].updated_by_id,
      updated_at: dataArray[0].updated_by_date, // default to now
      updated_by_name: dataArray[0].updated_by_name,
      date: data.date,
      c_number: c_number,
      c_id: c_id,
      entry_by: dataArray[0].entry_by,
      user_id: dataArray[0].user_id,
      its_1: dataArray[0].its_1,
    };
  });

  const QRY_TO_EXEC = `INSERT INTO laundrybill_maint SET ?;`;
  let inserted = 0;
  let firstInsertId = null;
  records.forEach((record, index) => {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      record,
      "in updatelaundrybillmaindata",
      (err, result) => {
        if (err) return callback && callback(err);
        // Store first insertId for possible use in sub-table
        if (inserted === 0 && result && result.insertId) {
          firstInsertId = result.insertId;
        }
        inserted++;
        if (inserted === records.length) {
          return (
            callback &&
            callback(null, {
              message: "All records inserted successfully",
              count: inserted,
              insertId: firstInsertId,
            })
          );
        }
      }
    );
  });
};
//subt funnction
//credit account
exports.updatelaundrybillsubtable = function (
  c_number,
  c_id,
  dataArray,
  lastid,
  callback
) {
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return callback(new Error("Invalid dataArray"));
  }

  const data = dataArray[0];
  const creditRow = data.creditaddrowdts[0] || {};
  const creditLedger = creditRow.creditledger || {};

  const row = {
    lastinsert_id: lastid,
    account_type: "Credit Account",
    amount: creditRow.creditamount || 0,
    child: creditLedger.child || null,
    district_id: creditLedger.district_id || null,
    mandal_id: creditLedger.mandal_id || null,
    subchildtwo: creditLedger.subchildtwo || null,
    expensives: creditLedger.temple_name || null,
    village_id: creditLedger.village_id || null,
    staticname: creditLedger.staticname || null,
    mandal_name: creditLedger.mandal_name || null,
    subchildtwo_id: creditLedger.subchildtwo_id || null,
    vehicleNo: null,
    debit_amount: 0,
    credit_amount: creditRow.creditamount || 0,
    status: 0,
    d_in: 0,
    parent_subgroup_id: creditLedger.parent_subgroup_id,
    parent_subchild_id: creditLedger.parent_subchild_id,
    parent_grp_level: creditLedger.parent_grp_level,
    ledger_id: creditLedger.ledger_id,
    blanket_qty: 0,
    blanket_rate: 0,
    blanket_amount: 0,
    white_qty: 0,
    white_rate: 0,
    white_amount: 0,
    pillow_qty: 0,
    pillow_rate: 0,
    pillow_amount: 0,
    cover_qty: 0,
    cover_rate: 0,
    cover_amount: 0,
    curtain_qty: 0,
    curtain_rate: 0,
    curtain_amount: 0,
    total: 0,
    remarks: dataArray[0].remarks,
    // Audit fields
    // updated_by_roleid: data.updated_by_roleid || null,
    // updated_at: curDate,
    // updated_by_name: data.updated_by_name || null,
    i_ts: dataArray[0].date_of_selection,
    c_number: c_number,
    c_id: c_id,
    entry_by: dataArray[0].entry_by,
    user_id: dataArray[0].user_id,
    its_1: dataArray[0].its_1,
  };

  const insertQry = `INSERT INTO laundrybill_subt SET ?`;
  dbutil.sqlinjection(
    sqldb,
    insertQry,
    row,
    "in updatelaundrybillsubtable",
    (err, result) => {
      if (err) return callback(err);
      return callback(null, {
        message: "Credit Account inserted",
        count: 1,
        insertId: result && result.insertId,
      });
    }
  );
};

//debit account
exports.updatelaundrysubtableseconddata = function (
  c_number,
  c_id,
  dataArray,
  lastid,
  callback
) {
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return callback(new Error("Invalid or empty dataArray"));
  }

  const insertQry = `INSERT INTO laundrybill_subt SET ?`;
  let parentIndex = 0;
  let childIndex = 0;

  function insertNext() {
    if (parentIndex >= dataArray.length) {
      // Done with all parents
      return callback(null, {
        message: `Insertion complete`,
        count: parentIndex,
      });
    }

    const parentItem = dataArray[parentIndex];
    const patientsTests = Array.isArray(parentItem.patientsTstdts)
      ? parentItem.patientsTstdts
      : [];

    if (childIndex >= patientsTests.length) {
      parentIndex++;
      childIndex = 0;
      return insertNext();
    }

    const testItem = patientsTests[childIndex];
    if (!testItem || typeof testItem !== "object") {
      childIndex++;
      return insertNext();
    }

    const patientData = testItem.d_test_name || {};

    const row = {
      lastinsert_id: lastid,
      account_type: testItem.debitaccount || "Debit Account",
      amount: testItem.d_test_amount || 0,
      child: patientData.child || null,
      district_id: patientData.district_id || null,
      mandal_id: patientData.mandal_id || null,
      subchildtwo: patientData.subchildtwo || null,
      expensives: patientData.temple_name || null,
      village_id: patientData.village_id || null,
      staticname: patientData.staticname || null,
      mandal_name: patientData.mandal_name || null,
      subchildtwo_id: patientData.subchildtwo_id || null,
      parent_subgroup_id: patientData.parent_subgroup_id || null,
      parent_subchild_id: patientData.parent_subchild_id || null,
      parent_grp_level: patientData.parent_grp_level || null,
      ledger_id: patientData.ledger_id || null,
      vehicleNo: parentItem.vehicle_no || null,
      debit_amount: testItem.d_test_amount || 0,
      credit_amount: 0,
      status: 0,
      d_in: 0,
      blanket_qty: parentItem.blanket_qty || 0,
      blanket_rate: parentItem.blanket_rate || 0,
      blanket_amount: parentItem.blanket_amount || 0,
      white_qty: parentItem.white_qty || 0,
      white_rate: parentItem.white_rate || 0,
      white_amount: parentItem.white_amount || 0,
      pillow_qty: parentItem.pillow_qty || 0,
      pillow_rate: parentItem.pillow_rate || 0,
      pillow_amount: parentItem.pillow_amount || 0,
      cover_qty: parentItem.cover_qty || 0,
      cover_rate: parentItem.cover_rate || 0,
      cover_amount: parentItem.cover_amount || 0,
      curtain_qty: parentItem.curtain_qty || 0,
      curtain_rate: parentItem.curtain_rate || 0,
      curtain_amount: parentItem.curtain_amount || 0,
      total: testItem.d_test_amount || 0,
      remarks: parentItem.remarks || null,
      // Audit fields
      // updated_at: curDate,
      // updated_by_roleid: parentItem.updated_by_roleid || null,
      // updated_by_name: parentItem.updated_by_name || null,

      entry_by: dataArray[0].entry_by,
      user_id: dataArray[0].user_id,
      its_1: dataArray[0].its_1,
      c_number: c_number,
      c_id: c_id,
      i_ts: parentItem.date_of_selection || curDate,
    };

    dbutil.sqlinjection(
      sqldb,
      insertQry,
      row,
      "in updatelaundrysubtableseconddata",
      (err, result) => {
        if (err) {
          console.error("Insert error:", err);
          return callback(err);
        }
        childIndex++;
        insertNext();
      }
    );
  }

  insertNext();
};

exports.getfuelledgernameMdl = function (callback) {
  var cntxtDtls = "in getfuelledgernameMdl";
  const QRY_TO_EXEC = `
    select distinct(expensives) from  fuelentry_subt where d_in=0`;
  //console.log()QRY_TO_EXEC, 7675);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// exports.getsearchdataMdl = function (data, callback) {
//   var cntxtDtls = "in getsearchdataMdl";

//   // Base conditions
//   var expenseCondition = "d_in='0' AND admin_status='1'";
//   var voucherCondition = "d_in='0' AND status='1'";
//   var fuelCondition = "d_in='0' AND admin_status='1'";
//   var laundryCondition = "d_in='0' AND admin_status='1'";

//   if (data.fromdate && data.todate) {
//     const dateFilter = `DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}'`;
//     const beforeDateFilter = `DATE(i_ts) < '${data.fromdate}'`;

//     expenseCondition += ` AND ${dateFilter}`;
//     voucherCondition += ` AND ${dateFilter}`;
//     fuelCondition += ` AND ${dateFilter}`;
//     laundryCondition += ` AND ${dateFilter}`;

//     if (data.ledger_id) {
//       expenseCondition += ` AND ledger_id = "${data.ledger_id}"`;
//       voucherCondition += ` AND ledger_id = "${data.ledger_id}"`;
//       fuelCondition += ` AND ledger_id = "${data.ledger_id}"`;
//       laundryCondition += ` AND ledger_id = "${data.ledger_id}"`;
//     }

//     var openingExpenseCondition = `d_in='0' AND admin_status='1' AND ${beforeDateFilter}`;
//     var openingVoucherCondition = `d_in='0' AND status='1' AND ${beforeDateFilter}`;
//     var openingFuelCondition = `d_in='0' AND admin_status='1' AND ${beforeDateFilter}`;
//     var openingLaundryCondition = `d_in='0' AND admin_status='1' AND ${beforeDateFilter}`;

//     if (data.ledger_id) {
//       openingExpenseCondition += ` AND ledger_id = "${data.ledger_id}"`;
//       openingVoucherCondition += ` AND ledger_id = "${data.ledger_id}"`;
//       openingFuelCondition += ` AND ledger_id = "${data.ledger_id}"`;
//       openingLaundryCondition += ` AND ledger_id = "${data.ledger_id}"`;
//     }
//   }

//   const QRY_TO_EXEC = `
//         -- Opening balance calculation
//         ${data.fromdate && data.todate
//       ? `
//         SELECT 
//             'opening_balance' AS record_type,
//             SUM(CASE 
//                 WHEN amount_type = 'Credit Account' THEN amount
//                 WHEN amount_type = 'Debit Account' THEN -amount
//                 ELSE 0
//             END) AS balance
//         FROM expensive_details
//         WHERE ${openingExpenseCondition}

//         UNION ALL

//         SELECT 
//             'opening_balance' AS record_type,
//             SUM(CASE 
//                 WHEN account_type = 'Credit Account' THEN amount
//                 WHEN account_type = 'Debit Account' THEN -amount
//                 ELSE 0
//             END) AS balance
//         FROM mainvoucher_subt
//         WHERE ${openingVoucherCondition}

//         UNION ALL

//         SELECT 
//             'opening_balance' AS record_type,
//             SUM(CASE 
//                 WHEN account_type = 'Credit Account' THEN amount
//                 WHEN account_type = 'Debit Account' THEN -amount
//                 ELSE 0
//             END) AS balance
//         FROM fuelentry_subt
//         WHERE ${openingFuelCondition}

//         UNION ALL

//         SELECT 
//             'opening_balance' AS record_type,
//             SUM(CASE 
//                 WHEN account_type = 'Credit Account' THEN amount
//                 WHEN account_type = 'Debit Account' THEN -amount
//                 ELSE 0
//             END) AS balance
//         FROM laundrybill_subt
//         WHERE ${openingLaundryCondition};
//         `
//       : `
//         SELECT 'opening_balance' AS record_type, 0 AS balance 
//         UNION ALL SELECT 'opening_balance' AS record_type, 0 AS balance
//         UNION ALL SELECT 'opening_balance' AS record_type, 0 AS balance  
//         UNION ALL SELECT 'opening_balance' AS record_type, 0 AS balance;
//         `
//     }

//         -- Current transactions

//         -- Expensive details
//         SELECT ed.*, 'expensive_details' as source_table,
//                GROUP_CONCAT(DISTINCT mm2.temple_name) AS opp_ledgers
//         FROM expensive_details ed
//         LEFT JOIN expensive_details ed2 
//             ON ed.c_number = ed2.c_number 
//             AND ed2.d_in='0' AND ed2.admin_status='1'
//         LEFT JOIN mainmasterssubchildtwo mm2 
//             ON ed2.ledger_id = mm2.id
//         WHERE ed.d_in='0' AND ed.admin_status='1'
//         ${data.fromdate && data.todate
//       ? `AND DATE(ed.trip_date) BETWEEN '${data.fromdate}' AND '${data.todate}'`
//       : ""
//     }
//         ${data.ledger_id ? `AND ed.ledger_id = "${data.ledger_id}"` : ""}
//         GROUP BY ed.id, ed.c_number;

//         -- Main voucher
//         SELECT mv.*, 'mainvoucher_subt' as source_table,
//                GROUP_CONCAT(DISTINCT mm2.temple_name) AS opp_ledgers
//         FROM mainvoucher_subt mv
//         LEFT JOIN mainvoucher_subt mv2 
//             ON mv.c_number = mv2.c_number 
//             AND mv2.d_in='0' AND mv2.status='1'
//         LEFT JOIN mainmasterssubchildtwo mm2 
//             ON mv2.ledger_id = mm2.id
//         WHERE mv.d_in='0' AND mv.status='1'
//         ${data.fromdate && data.todate
//       ? `AND DATE(mv.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}'`
//       : ""
//     }
//         ${data.ledger_id ? `AND mv.ledger_id = "${data.ledger_id}"` : ""}
//         GROUP BY mv.id, mv.c_number;

//         -- Fuel entry
//         SELECT fe.*, 'fuelentry_subt' as source_table,
//                GROUP_CONCAT(DISTINCT mm2.temple_name) AS opp_ledgers
//         FROM fuelentry_subt fe
//         LEFT JOIN fuelentry_subt fe2 
//             ON fe.c_number = fe2.c_number 
//             AND fe2.d_in='0' AND fe2.admin_status='1'
//         LEFT JOIN mainmasterssubchildtwo mm2 
//             ON fe2.ledger_id = mm2.id
//         WHERE fe.d_in='0' AND fe.admin_status='1'
//         ${data.fromdate && data.todate
//       ? `AND DATE(fe.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}'`
//       : ""
//     }
//         ${data.ledger_id ? `AND fe.ledger_id = "${data.ledger_id}"` : ""}
//         GROUP BY fe.id, fe.c_number;

//         -- Laundry bill
//         SELECT lb.*, 'laundrybill_subt' as source_table,
//                GROUP_CONCAT(DISTINCT mm2.temple_name) AS opp_ledgers
//         FROM laundrybill_subt lb
//         LEFT JOIN laundrybill_subt lb2 
//             ON lb.c_number = lb2.c_number 
//             AND lb2.d_in='0' AND lb2.admin_status='1'
//         LEFT JOIN mainmasterssubchildtwo mm2 
//             ON lb2.ledger_id = mm2.id
//         WHERE lb.d_in='0' AND lb.admin_status='1'
//         ${data.fromdate && data.todate
//       ? `AND DATE(lb.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}'`
//       : ""
//     }
//         ${data.ledger_id ? `AND lb.ledger_id = "${data.ledger_id}"` : ""}
//         GROUP BY lb.id, lb.c_number;
//     `;

//   // console.log(QRY_TO_EXEC);

//   const handleResults = (err, results) => {
//     if (err) return callback(err);

//     let openingBalance = 0;
//     for (let i = 0; i < 4; i++) {
//       if (results[0][i] && results[0][i].balance !== null) {
//         openingBalance += parseFloat(results[0][i].balance);
//       }
//     }

//     const response = {
//       opening_balance: {
//         amount: Math.abs(openingBalance),
//         type: openingBalance >= 0 ? "Credit" : "Debit",
//       },
//       transactions: {
//         expensive_details: results[1],
//         mainvoucher_subt: results[2],
//         fuelentry_subt: results[3],
//         laundrybill_subt: results[4],
//       },
//     };

//     callback(null, response);
//   };

//   if (callback && typeof callback === "function") {
//     dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, handleResults);
//   } else {
//     return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
//   }
// };

exports.getsearchdataMdl = function (data, callback) {
  var cntxtDtls = "in getsearchdataMdl";

  // -------------------------------
  // DATE RANGE CONDITIONS
  // -------------------------------
  let openingExp = "";
  let openingVoucher = "";
  let openingFuel = "";
  let openingLaundry = "";
  let openingJob = "";

  let transExp = "";
  let transVoucher = "";
  let transFuel = "";
  let transLaundry = "";
  let transJob = "";

  if (data.fromdate && data.todate) {
    openingExp = ` AND DATE(ed.trip_date) < '${data.fromdate}' `;
    openingVoucher = ` AND DATE(mv.voucherdate) < '${data.fromdate}' `;
    openingFuel = ` AND DATE(fe.voucherdate) < '${data.fromdate}' `;
    openingLaundry = ` AND DATE(lb.i_ts) < '${data.fromdate}' `;

    transExp = ` AND DATE(ed.trip_date) BETWEEN '${data.fromdate}' AND '${data.todate}' `;
    transVoucher = ` AND DATE(mv.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}' `;
    transFuel = ` AND DATE(fe.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}' `;
    transLaundry = ` AND DATE(lb.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' `;
    openingJob = ` AND DATE(js.voucherdate) < '${data.fromdate}' `;
    transJob = ` AND DATE(js.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}' `;
  }

  // Value-date mode: only lines that carry a value date (vouchers, fuel fills)
  // are matched, on that date; trip and laundry rows have none and drop out.
  if (data.valuefrom && data.valueto) {
    const vf = String(data.valuefrom).replace(/[^0-9-]/g, '');
    const vt = String(data.valueto).replace(/[^0-9-]/g, '');
    const fuelIds = (cond) => ` AND EXISTS (SELECT 1 FROM fuel_entry fv WHERE fv.id = fe.lastinsert_id AND fv.value_date ${cond}) `;
    openingExp = transExp = openingLaundry = transLaundry = openingJob = transJob = ' AND 1=0 ';
    openingVoucher = ` AND DATE(mv.valueDate) < '${vf}' `;
    transVoucher = ` AND DATE(mv.valueDate) BETWEEN '${vf}' AND '${vt}' `;
    openingFuel = fuelIds(`< '${vf}'`);
    transFuel = fuelIds(`BETWEEN '${vf}' AND '${vt}'`);
  }

  // -------------------------------
  // LEDGER CONDITIONS
  // -------------------------------
  let ledgerExp = "";
  let ledgerVoucher = "";
  let ledgerFuel = "";
  let ledgerLaundry = "";
  let ledgerJob = "";

  if (data.ledger_id) {
    ledgerExp = ` AND ed.ledger_id = "${data.ledger_id}" `;
    ledgerVoucher = ` AND mv.ledger_id = "${data.ledger_id}" `;
    ledgerFuel = ` AND fe.ledger_id = "${data.ledger_id}" `;
    ledgerLaundry = ` AND lb.ledger_id = "${data.ledger_id}" `;
    ledgerJob = ` AND js.ledger_id = "${data.ledger_id}" `;
  }

  // -------------------------------
  // OPENING BALANCE QUERY
  // -------------------------------
  const openingBalanceQuery = `
    SELECT
      (
        COALESCE((SELECT SUM(ed.amount) FROM expensive_details ed
          WHERE ed.d_in='0' AND ed.admin_status='1' AND ${tripRowsWithoutVoucher('ed')}
          AND ed.amount_type='Credit Account'
          ${openingExp} ${ledgerExp}), 0)
        +
        COALESCE((SELECT SUM(mv.amount) FROM mainvoucher_subt mv
          WHERE mv.d_in='0' AND ${voucherHeaderApproved('mv')}
          AND mv.account_type='Credit Account'
          ${openingVoucher} ${ledgerVoucher}), 0)
        +
        COALESCE((SELECT SUM(fe.amount) FROM fuelentry_subt fe
          WHERE fe.d_in='0' AND fe.admin_status='1'
          AND fe.account_type='Credit Account'
          ${openingFuel} ${ledgerFuel}), 0)
        +
        COALESCE((SELECT SUM(lb.amount) FROM laundrybill_subt lb
          WHERE lb.d_in='0' AND lb.admin_status='1'
          AND lb.account_type='Credit Account'
          ${openingLaundry} ${ledgerLaundry}), 0)
        +
        COALESCE((SELECT SUM(js.amount) FROM jobsheet_subt js
          WHERE js.d_in='0' AND js.admin_status='1'
          AND js.account_type='Credit Account'
          ${openingJob} ${ledgerJob}), 0)
      ) AS total_credit,

      (
        COALESCE((SELECT SUM(ed.amount) FROM expensive_details ed
          WHERE ed.d_in='0' AND ed.admin_status='1' AND ${tripRowsWithoutVoucher('ed')}
          AND ed.amount_type='Debit Account'
          ${openingExp} ${ledgerExp}), 0)
        +
        COALESCE((SELECT SUM(mv.amount) FROM mainvoucher_subt mv
          WHERE mv.d_in='0' AND ${voucherHeaderApproved('mv')}
          AND mv.account_type='Debit Account'
          ${openingVoucher} ${ledgerVoucher}), 0)
        +
        COALESCE((SELECT SUM(fe.amount) FROM fuelentry_subt fe
          WHERE fe.d_in='0' AND fe.admin_status='1'
          AND fe.account_type='Debit Account'
          ${openingFuel} ${ledgerFuel}), 0)
        +
        COALESCE((SELECT SUM(lb.amount) FROM laundrybill_subt lb
          WHERE lb.d_in='0' AND lb.admin_status='1'
          AND lb.account_type='Debit Account'
          ${openingLaundry} ${ledgerLaundry}), 0)
        +
        COALESCE((SELECT SUM(js.amount) FROM jobsheet_subt js
          WHERE js.d_in='0' AND js.admin_status='1'
          AND js.account_type='Debit Account'
          ${openingJob} ${ledgerJob}), 0)
      ) AS total_debit;
  `;

  // -------------------------------
  // TRANSACTIONS QUERY
  // -------------------------------
  const transactionQuery = `
    -- EXPENSIVE DETAILS
    -- tc gives the trip's own run status; the trip date is already on ed.
    SELECT ed.*, 'expensive_details' AS source_table,
      GROUP_CONCAT(DISTINCT mm.temple_name) AS opp_ledgers,
      MAX(tc.trip_run_status) AS trip_status,
      MAX(tc.c_number) AS trip_c_number
    FROM expensive_details ed
    LEFT JOIN expensive_details ed2
      ON ed.c_number = ed2.c_number AND ed2.d_in='0' AND ed2.ledger_id != ed.ledger_id
    LEFT JOIN mainmasterssubchildtwo mm ON ed2.ledger_id = mm.id
    LEFT JOIN trip_created tc ON tc.c_number = ed.c_number AND tc.d_in = 0
    WHERE ed.d_in='0' AND ed.admin_status='1' AND ${tripRowsWithoutVoucher('ed')}
    ${transExp} ${ledgerExp}
    GROUP BY ed.id;

    -- MAIN VOUCHER
    -- A trip expense filed WITH a voucher is dropped from the block above and
    -- surfaces here as the voucher instead, which knows only its voucher date.
    -- trip_created.voucher_number points back at it, so the trip's date and run
    -- status ride along and the row still reads as the trip it came from.
    SELECT mv.*, 'mainvoucher_subt' AS source_table,
      GROUP_CONCAT(DISTINCT mm.temple_name) AS opp_ledgers,
      MAX(tc.trip_date) AS trip_date,
      MAX(tc.trip_run_status) AS trip_status,
      MAX(tc.c_number) AS trip_c_number
    FROM mainvoucher_subt mv
    LEFT JOIN mainvoucher_subt mv2
      ON mv.c_number = mv2.c_number AND mv2.d_in='0' AND mv2.ledger_id != mv.ledger_id
    LEFT JOIN mainmasterssubchildtwo mm ON mv2.ledger_id = mm.id
    LEFT JOIN trip_created tc ON tc.voucher_number = CONVERT(mv.c_number USING latin1) AND tc.d_in = 0
    -- Only approved vouchers reach the ledger report.
    WHERE mv.d_in='0' AND ${voucherHeaderApproved('mv')}
    ${transVoucher} ${ledgerVoucher}
    GROUP BY mv.id;

    -- FUEL ENTRY
    -- The fill behind the line (fuel_entry) lends its litres and price per
    -- litre, so the report can show the quantity and rate the amount came from.
    SELECT fe.*, 'fuelentry_subt' AS source_table,
      GROUP_CONCAT(DISTINCT mm.temple_name) AS opp_ledgers,
      MAX(fx.value_date) AS valueDate, MAX(fx.quantity_filled) AS quantity, MAX(fx.price_per_liter) AS rate, 'L' AS quantity_unit
    FROM fuelentry_subt fe
    LEFT JOIN fuelentry_subt fe2
      ON fe.c_number = fe2.c_number AND fe2.d_in='0' AND fe2.ledger_id != fe.ledger_id
    LEFT JOIN mainmasterssubchildtwo mm ON fe2.ledger_id = mm.id
    LEFT JOIN fuel_entry fx ON fx.id = fe.lastinsert_id
    WHERE fe.d_in='0' AND fe.admin_status='1'
    ${transFuel} ${ledgerFuel}
    GROUP BY fe.id;

    -- LAUNDRY BILL
    -- A bill has several products at their own rates, so only the pieces
    -- washed across the bill are a single figure; there is no one rate.
    SELECT lb.*, 'laundrybill_subt' AS source_table,
      GROUP_CONCAT(DISTINCT mm.temple_name) AS opp_ledgers,
      (SELECT SUM(COALESCE(m.blanket_qty, 0) + COALESCE(m.white_qty, 0) + COALESCE(m.pillow_qty, 0) + COALESCE(m.cover_qty, 0) + COALESCE(m.curtain_qty, 0))
         FROM laundrybill_maint m WHERE m.c_number = lb.c_number AND m.d_in = 0) AS quantity,
      NULL AS rate, 'pcs' AS quantity_unit
    FROM laundrybill_subt lb
    LEFT JOIN laundrybill_subt lb2
      ON lb.c_number = lb2.c_number AND lb2.d_in='0' AND lb2.ledger_id != lb.ledger_id
    LEFT JOIN mainmasterssubchildtwo mm ON lb2.ledger_id = mm.id
    WHERE lb.d_in='0' AND lb.admin_status='1'
    ${transLaundry} ${ledgerLaundry}
    GROUP BY lb.id;

    -- JOB SHEET
    -- A garage job's lines, booked when the job was approved; the job card
    -- (vehicle_jobs) is the reference.
    SELECT js.*, 'jobsheet_subt' AS source_table,
      GROUP_CONCAT(DISTINCT mm.temple_name) AS opp_ledgers,
      js.voucherdate AS valueDate
    FROM jobsheet_subt js
    LEFT JOIN jobsheet_subt js2
      ON js.c_number = js2.c_number AND js2.d_in='0' AND js2.ledger_id != js.ledger_id
    LEFT JOIN mainmasterssubchildtwo mm ON js2.ledger_id = mm.id
    WHERE js.d_in='0' AND js.admin_status='1'
    ${transJob} ${ledgerJob}
    GROUP BY js.id;
  `;

  // -------------------------------
  // COMBINE QUERIES
  // -------------------------------
  const QRY_TO_EXEC = openingBalanceQuery + transactionQuery;

  console.log(QRY_TO_EXEC)

  // -------------------------------
  // HANDLE RESULTS
  // -------------------------------
  const handleResults = (err, results) => {
    if (err) return callback(err);

    const opening = results[0][0];

    const totalCredit = parseFloat(opening.total_credit || 0);
    const totalDebit = parseFloat(opening.total_debit || 0);

    let type = "Balanced";
    let amount = 0;

    if (totalCredit > totalDebit) {
      type = "Credit";
      amount = totalCredit - totalDebit;
    } else if (totalDebit > totalCredit) {
      type = "Debit";
      amount = totalDebit - totalCredit;
    }

    const response = {
      opening_balance: { type, amount },
      transactions: {
        expensive_details: results[1],
        mainvoucher_subt: results[2],
        fuelentry_subt: results[3],
        laundrybill_subt: results[4],
        jobsheet_subt: results[5] || []
      }
    };

    // Which payment paid each line, for the Payables export: the voucher (or
    // the Already Paid mark) and its date, as paid_voucher_no / paid_voucher_date.
    const tx = response.transactions;
    const paidLines = [];
    Object.keys(tx).forEach((table) => (tx[table] || []).forEach((r) => { if (Number(r.payment) > 0 || Number(r.isedited) > 0) paidLines.push(r); }));
    const edIds = (tx.expensive_details || []).filter((r) => paidLines.indexOf(r) >= 0).map((r) => r.id);
    const done = () => callback(null, response);
    if (!paidLines.length) return done();
    sqldb.query(`SELECT source_id, c_number FROM payables_settled_links WHERE source_table = 'expensive_details' AND source_id IN (?);
      SELECT source_table, source_id, CONCAT('AP', LPAD(id, 5, '0')) AS no, DATE_FORMAT(marked_at, '%Y-%m-%d') AS d FROM payables_already_paid WHERE undone_at IS NULL AND ledger_id = ?`,
      [edIds.length ? edIds : [0], Number(data.ledger_id) || 0], function (lErr, res) {
        if (lErr) { console.log('[payables] paid voucher lookup:', lErr.message); return done(); }
        const link = {}, mark = {};
        res[0].forEach((l) => { link[l.source_id] = l.c_number; });
        res[1].forEach((m) => { mark[m.source_table + ':' + m.source_id] = m; });
        paidLines.forEach((r) => {
          const m = mark[r.source_table + ':' + r.id];
          if (m) { r.paid_voucher_no = m.no; r.paid_voucher_date = m.d; return; }
          r.paid_voucher_no = (r.source_table === 'expensive_details' ? link[r.id] : r.payables_settled_by) || '';
        });
        const nos = Array.from(new Set(paidLines.map((r) => r.paid_voucher_no).filter((n) => n && !/^AP/.test(n))));
        if (!nos.length) return done();
        sqldb.query('SELECT c_number, voucherdate FROM mainvoucher_t WHERE d_in = 0 AND c_number IN (?)', [nos], function (vErr, vs) {
          if (vErr) { console.log('[payables] paid voucher dates:', vErr.message); return done(); }
          const dateOf = {};
          vs.forEach((v) => { dateOf[v.c_number] = String(v.voucherdate || '').slice(0, 10); });
          paidLines.forEach((r) => { if (!r.paid_voucher_date && dateOf[r.paid_voucher_no]) r.paid_voucher_date = dateOf[r.paid_voucher_no]; });
          done();
        });
      });
  };

  dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, handleResults);
};


exports.checktargetMdl = function (data, callback) {
  var cntxtDtls = "in checktargetMdl";
  const QRY_TO_EXEC = `
    select * from fuel_target_t  where d_in=0 AND service_number='${data.serviceNumber}'`;
  //console.log()QRY_TO_EXEC, 7675);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submittargetMdl = function (data, callback) {
  //console.log()data, 7282);

  const cntxtDtls = "in submitvoucherentrymaindata";
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const dta = {
    service_number: data.serviceNumber,
    target: data.targetFuel,
    i_ts: curDate,
    d_in: 0,
  };
  const QRY_TO_EXEC = `INSERT INTO  fuel_target_t SET ?;`;
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.maindarshanticketMdl = function (callback) {
  var cntxtDtls = "in maindarshanticketMdl";
  var QRY_TO_EXEC = `SELECT c_id FROM mainvoucher_t  WHERE d_in='0' order by c_id desc limit 1 ;`;
  // console.log(QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.todayVoucherCountMdl = function (callback) {
  var cntxtDtls = "in todayVoucherCountMdl";
  var QRY_TO_EXEC = `SELECT COUNT(*) as cnt FROM mainvoucher_t WHERE c_number LIKE CONCAT('V', DATE_FORMAT(CURDATE(), '%y%m%d'), '%');`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
      return;
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.voucherCountByDateMdl = function (dateStr, callback) {
  var cntxtDtls = "in voucherCountByDateMdl";
  var formatted = moment(dateStr, 'YYYY-MM-DD').format('YYMMDD');
  var QRY_TO_EXEC = `SELECT COUNT(*) as cnt FROM mainvoucher_t WHERE c_number LIKE 'V${formatted}%';`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
      return;
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deletevouchertypebill = function (data, callback) {
  var cntxtDtls = "in deletevouchertypebill";
  var QRY_TO_EXEC = `
  
  update mainvoucher_t set d_in=2,updatedby_id='${data.updatedby_id}',updatedby_name='${data.updatedby_name}',updatedby_date='${data.updatedby_date}' where c_number='${data.c_number}';
  update mainvoucher_subt set d_in=2 where c_number = '${data.c_number}'
  
  `;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};


exports.deletevouchertypebill2 = function (data, callback) {
  var cntxtDtls = "in deletevouchertypebill";
  var QRY_TO_EXEC = `
  
  update mainvoucher_t set d_in=1,deleted_by_id='${data.updatedby_id}',deleted_by_name='${data.updatedby_name}',deleted_by_date='${data.updatedby_date}' where c_number='${data.c_number}';
  update mainvoucher_subt set d_in=1 where c_number = '${data.c_number}'
  
  `;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.submitvoucherentrymaindata = function (c_number, c_id, data, callback) {
  const cntxtDtls = "in submitvoucherentrymaindata";
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const dta = {
    description: data.expensedetails.description,
    name: data.expensedetails.name,
    valueDate: data.expensedetails.valueDate,
    vehicleNo: data.expensedetails.vehicleNo,
    creditanddebitamount: data.creditanddebitamount,
    i_ts: curDate,
    vouchertype: data.expensedetails.vouchertype.voucher_type,
    voucherdate: data.expensedetails.voucherdate,
    voucher_type_id: data.expensedetails.voucher_type_id,
    staff_type: data.expensedetails.staff_type,
    staff_type_id: data.expensedetails.staff_type_id,
    c_number: c_number,
    c_id: c_id,
    entry_by: data.named,
    user_id: data.user_id,
    d_in: 0,
    status: 0,
  };
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_t SET ?;`;
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.updatesubmitvoucherentrymaindata = function (
  c_number,
  c_id,
  data,
  callback
) {
  const cntxtDtls = "in submitvoucherentrymaindata";
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const dta = {
    description: data.expensedetails.description,
    name: data.expensedetails.name,
    valueDate: data.expensedetails.valueDate,
    vehicleNo: data.expensedetails.vehicleNo,
    creditanddebitamount: data.creditanddebitamount,
    i_ts: data.i_ts,
    vouchertype: data.expensedetails.vouchertype.voucher_type,
    voucherdate: data.expensedetails.voucherdate,
    voucher_type_id: data.expensedetails.voucher_type_id,
    staff_type: data.expensedetails.staff_type,
    staff_type_id: data.expensedetails.staff_type_id,
    c_number: data.c_number,
    c_id: data.c_id,
    entry_by: data.entry_by,
    user_id: data.user_id,
    updatedby_id: data.updatedby_id,
    updatedby_name: data.updatedby_name,
    updatedby_date: data.updatedby_date,
    d_in: 0,
    status: 0,
    // Preserves the voucher's Payable classification across an edit —
    // without this the re-inserted row always defaulted to a "normal"
    // (non-payable) voucher, even when editing a payables voucher.
    is_payable: data.is_payable || 0,
  };
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_t SET ?;`;
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.gettargetdataMdl = function (callback) {
  var cntxtDtls = "in gettargetdataMdl";
  var QRY_TO_EXEC = `select * from fuel_target_t where  d_in='0' `;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// Get Daywise Report
exports.getdaywisereportMdl = function (data, callback) {
  var cntxtDtls = "in getdaywisereportMdl";

  //console.log()data, 5242);

  // if(data.ledger_name){
  // var QRY_TO_EXEC = `
  //     SELECT
  //         fe.*,
  //         fs.*
  //     FROM fuel_entry fe
  //     JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
  //     WHERE
  //         fs.d_in = 0
  //         AND DATE(fs.i_ts) BETWEEN '${data.fromdate}' AND '${data.fromdate}'
  //         AND fs.expensives = '${data.ledger_name}'
  //         ${data.account_type ? `AND fs.account_type = '${data.account_type}'` : ''}
  //     ORDER BY fs.i_ts DESC
  // `;
  // }else{
  var QRY_TO_EXEC = `
    SELECT 
        fe.*,
        fs.*
    FROM fuel_entry fe
    JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
    WHERE 
        fs.d_in = 0 
        ${data.fromdate ? `AND DATE(fs.voucherdate) = '${data.fromdate}'` : ""}
    ORDER BY fs.voucherdate ASC
`;
  // }

  //console.log()QRY_TO_EXEC, 6529);
  // var params = [data.fromdate, data.todate, data.ledger_name];

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

// Get Station Wise
exports.getstationwisereportMdl = function (data, callback) {
  var cntxtDtls = "in getstationwisereportMdl";
  //console.log()data, 5242);

  if (data.ledger_name) {
    var QRY_TO_EXEC = `
   SELECT 
    fe.*,
    fs.*
FROM fuel_entry fe
JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
WHERE 
    fs.d_in = 0 
    AND DATE(fs.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}'
    AND fs.expensives = '${data.ledger_name}'
    AND fs.account_type = 'Credit Account'
ORDER BY fs.voucherdate ASC
`;
  }
  // else if(data.fromdate){

  // }
  else {
    var QRY_TO_EXEC = `
    SELECT 
        fe.*,
        fs.*
    FROM fuel_entry fe
    JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
    WHERE 
        fs.d_in = 0 
        AND DATE(fs.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}'
       
        ${data.account_type
        ? `AND fs.account_type = '${data.account_type}'`
        : ""
      }
    ORDER BY fs.voucherdate DESC
`;
  }
  //console.log()QRY_TO_EXEC, 6529);
  // var params = [data.fromdate, data.todate, data.ledger_name];

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

// Get Busnumber
exports.getbusnumberMdl = function (callback) {
  var cntxtDtls = "in getbusnumberMdl";
  const QRY_TO_EXEC = `
    select * from busses where d_in=0`;
  //console.log()QRY_TO_EXEC, 7675);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

// Bus wise
exports.getbuswisewisereportsMdl = function (data, callback) {
  var cntxtDtls = "in getbuswisewisereportsMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `
   SELECT 
    fe.*,
    fs.*
FROM fuel_entry fe
JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
WHERE 
    fs.d_in = 0 
    AND DATE(fs.voucherdate) BETWEEN '${data.fromdate}' AND '${data.todate}'
    AND fs.	vehicleNo = '${data.ledger_name}'
    AND fs.account_type = 'Credit Account'
ORDER BY fs.voucherdate ASC
`;

  //console.log()QRY_TO_EXEC, 6529);
  // var params = [data.fromdate, data.todate, data.ledger_name];

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};
exports.getbusperormancereportsMdl = function (data, callback) {
  var cntxtDtls = "in getbuswisewisereportsMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `
SELECT 
    vehicle_number AS bus_no,
    (present_odometer - previous_odometer) AS kms_run,
    quantity_filled AS qty,
    avg_kmpl,
    driver1,
    driver2,
    date,
    service_number,
    kilometers
FROM 
    fuel_entry 
WHERE 
    d_in = 0 
    AND vehicle_number='${data.ledger_name}' AND  DATE(date) BETWEEN '${data.fromdate}' AND '${data.todate}';

    `;
  //console.log()QRY_TO_EXEC, 6529);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

// july 25 get driver name
exports.getdrivernameMdl = function (callback) {
  var cntxtDtls = "in getdrivernameMdl";
  const QRY_TO_EXEC = `
    select * from fuel_entry where d_in=0`;
  //console.log()QRY_TO_EXEC, 7675);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getdriverperormancereportsMdl = function (data, callback) {
  var cntxtDtls = "in getdriverperormancereportsMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `


SELECT 
    vehicle_number AS bus_no,
    (present_odometer - previous_odometer) AS kms_run,
    quantity_filled AS qty,
    avg_kmpl,
    driver1,
    driver2,
    date,
    kilometers,
    service_number
FROM 
    fuel_entry 
WHERE 
    d_in = 0 
    AND (driver1='${data.ledger_name}' OR driver2='${data.ledger_name}') AND  DATE(date) BETWEEN '${data.fromdate}' AND '${data.todate}';

    `;
  //console.log()QRY_TO_EXEC, 6529);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

exports.gettargetreportsMdl = function (data, callback) {
  var cntxtDtls = "in getdriverperormancereportsMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `


SELECT 
   *
FROM 
    fuel_entry 
WHERE 
    d_in = 0 
    AND service_number='${data.ledger_name}' AND  DATE(date) BETWEEN '${data.fromdate}' AND '${data.todate}';
    `;
  console.log(QRY_TO_EXEC, 6529);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

exports.gettopperormancereportsMdl = function (data, callback) {
  var cntxtDtls = "in getdriverperormancereportsMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `


SELECT 
    vehicle_number AS bus_no,
    (present_odometer - previous_odometer) AS kms_run,
    quantity_filled AS qty,
    avg_kmpl,
    driver1,
    driver2,
    date,
    kilometers,
    service_number
FROM 
    fuel_entry 
WHERE 
    d_in = 0 
    AND  DATE(date) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY 
    avg_kmpl ASC;

    `;
  //console.log()QRY_TO_EXEC, 6529);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

exports.getfueltargetdatamdl = function (data, callback) {
  var cntxtDtls = "in getfueltargetdatamdl";

  var QRY_TO_EXEC = `select * from  fuel_target_t where d_in=0 ORDER By id DESC;`;
  //console.log()QRY_TO_EXEC, 50078);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getdaybookreportsMdl = function (data, callback) {
  const cntxtDtls = "in getdaybookreportsMdl";
  //console.log()data, 5242);

  // Each block also carries the optional Day Book columns: the trip a voucher
  // was filed for (trip_created points back at it), and the quantity and
  // rate behind a fuel fill or a laundry bill - the same three Ledger Wise
  // offers, see getsearchdataMdl.
  const query1 = `SELECT * FROM expensive_details WHERE d_in = 0 AND ${tripRowsWithoutVoucher('')} AND DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY i_ts DESC;`;
  const query2 = `SELECT mv.*,
      (SELECT MAX(tc.trip_date) FROM trip_created tc WHERE tc.voucher_number = CONVERT(mv.c_number USING latin1) AND tc.d_in = 0) AS trip_date
    FROM mainvoucher_subt mv WHERE mv.d_in = 0 AND mv.voucherdate BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY mv.i_ts DESC;`;
  const query3 = `SELECT fe.*, fx.quantity_filled AS quantity, fx.price_per_liter AS rate, 'L' AS quantity_unit
    FROM fuelentry_subt fe LEFT JOIN fuel_entry fx ON fx.id = fe.lastinsert_id
    WHERE fe.d_in = 0 AND DATE(fe.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY fe.i_ts DESC;`;
  const query4 = `SELECT lb.*,
      (SELECT SUM(COALESCE(m.blanket_qty, 0) + COALESCE(m.white_qty, 0) + COALESCE(m.pillow_qty, 0) + COALESCE(m.cover_qty, 0) + COALESCE(m.curtain_qty, 0))
         FROM laundrybill_maint m WHERE m.c_number = lb.c_number AND m.d_in = 0) AS quantity,
      NULL AS rate, 'pcs' AS quantity_unit
    FROM laundrybill_subt lb WHERE lb.d_in = 0 AND DATE(lb.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY lb.i_ts DESC;`;
  const query5 = `SELECT js.* FROM jobsheet_subt js WHERE js.d_in = 0 AND js.voucherdate BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY js.i_ts DESC;`;

  //console.log()'Query1:', query1);
  //console.log()'Query2:', query2);
  //console.log()'Query3:', query3);

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      query1,
      cntxtDtls,
      function (err1, result1) {
        if (err1) return callback(err1, null);

        dbutil.execQuery(
          sqldb,
          query2,
          cntxtDtls,
          function (err2, result2) {
            if (err2) return callback(err2, null);

            dbutil.execQuery(
              sqldb,
              query3,
              cntxtDtls,
              function (err3, result3) {
                if (err3) return callback(err3, null);
                dbutil.execQuery(
                  sqldb,
                  query4,
                  cntxtDtls,
                  function (err4, result4) {
                    if (err4) return callback(err4, null);
                    dbutil.execQuery(sqldb, query5, cntxtDtls, function (err5, result5) {
                      if (err5) return callback(err5, null);
                      return callback(null, {
                        expensiveDetails: result1,
                        mainVoucherDetails: result2,
                        fuelEntryDetails: result3,
                        laundryDetails: result4,
                        jobSheetDetails: result5,
                      });
                    });
                  }
                );
              }
            );
          }
        );
      }
    );
  }
};
exports.gettrialbalancereportsMdl = function (data, callback) {
  const cntxtDtls = "in gettrialbalancereportsMdl";
  //console.log()data, 5242);
  const query1 = `SELECT * FROM expensive_details WHERE d_in = 0 and admin_status='1' AND ${tripRowsWithoutVoucher('')} AND DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY id DESC;`;
  const query2 = `SELECT * FROM mainvoucher_subt WHERE d_in = 0 and status='1' AND ${voucherHeaderApproved('mainvoucher_subt')} AND DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY id DESC;`;
  const query3 = `SELECT * FROM fuelentry_subt WHERE d_in = 0 and admin_status='1' AND DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY id DESC;`;
  const query4 = `SELECT * FROM laundrybill_subt WHERE d_in = 0 and admin_status='1' AND DATE(i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}' ORDER BY id DESC ;`;

  if (callback && typeof callback === "function") {
    dbutil.execQuery(
      sqldb,
      query1,
      cntxtDtls,
      function (err1, result1) {
        if (err1) return callback(err1, null);

        dbutil.execQuery(
          sqldb,
          query2,
          cntxtDtls,
          function (err2, result2) {
            if (err2) return callback(err2, null);

            dbutil.execQuery(
              sqldb,
              query3,
              cntxtDtls,
              function (err3, result3) {
                if (err3) return callback(err3, null);
                dbutil.execQuery(
                  sqldb,
                  query4,
                  cntxtDtls,
                  function (err4, result4) {
                    if (err4) return callback(err4, null);
                    // Return all 3 result sets
                    const combinedResult = {
                      expensiveDetails: result1,
                      mainVoucherDetails: result2,
                      fuelEntryDetails: result3,
                      laundryDetails: result4,
                    };

                    return callback(null, combinedResult);
                  }
                );
              }
            );
          }
        );
      }
    );
  }
};

exports.getsalarypaymentwisereportMdl = function (data, callback) {
  var cntxtDtls = "in getsalarypaymentwisereportMdl";
  //console.log()data, 5242);

  // if(data.ledger_name){
  // var QRY_TO_EXEC = `
  //    SELECT
  //     fe.*,
  //     fs.*
  // FROM fuel_entry fe
  // JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
  // WHERE
  //     fs.d_in = 0
  //     AND DATE(fs.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}'
  //     AND fs.expensives = '${data.ledger_name}'
  //     AND fs.account_type = 'Credit Account'
  // ORDER BY fs.i_ts DESC
  // `;
  // }
  // else{
  //      var QRY_TO_EXEC = `
  //     SELECT
  //         fe.*,
  //         fs.*
  //     FROM fuel_entry fe
  //     JOIN fuelentry_subt fs ON fe.id = fs.lastinsert_id
  //     WHERE
  //         fs.d_in = 0
  //         AND DATE(fs.i_ts) BETWEEN '${data.fromdate}' AND '${data.todate}'

  //         ${data.account_type ? `AND fs.account_type = '${data.account_type}'` : ''}
  //     ORDER BY fs.i_ts DESC
  // `;
  // }

  // var QRY_TO_EXEC=`SELECT
  //     ROW_NUMBER() OVER (ORDER BY driver_name) AS 'SINo',
  //     driver_name AS 'Name',
  //     SUM(CASE WHEN role = 'Driver 1' THEN 1 ELSE 0 END) AS 'Driver_1',
  //     SUM(CASE WHEN role = 'Driver 2' THEN 1 ELSE 0 END) AS 'Driver_2',
  //     COUNT(*) AS 'Total_Duties',
  //     SUM(
  //         CASE
  //             WHEN role = 'Driver 1' THEN CAST(NULLIF(driveronesalary, '') AS DECIMAL(10,2))
  //             WHEN role = 'Driver 2' THEN CAST(NULLIF(drivertwosalary, '') AS DECIMAL(10,2))
  //             ELSE 0
  //         END
  //     ) AS 'Amount',
  //     GROUP_CONCAT(DISTINCT c_number SEPARATOR ', ') AS 'Challan_Numbers',
  //     GROUP_CONCAT(DISTINCT bus_no SEPARATOR ', ') AS 'Bus_Numbers',
  //     GROUP_CONCAT(DISTINCT service_no SEPARATOR ', ') AS 'Service_Numbers'
  // FROM (
  //     SELECT
  //         driver1_name AS driver_name,
  //         'Driver 1' AS role,
  //         driveronesalary,
  //         drivertwosalary,
  //         c_number,
  //         bus_no,
  //         service_no
  //     FROM tripexpenses_data
  //     WHERE driver1_name IS NOT NULL
  //       AND driver1_name != ''
  //       AND driveronebeta = 'Regular'

  //     UNION ALL

  //     SELECT
  //         driver2_name AS driver_name,
  //         'Driver 2' AS role,
  //         driveronesalary,
  //         drivertwosalary,
  //         c_number,
  //         bus_no,
  //         service_no
  //     FROM tripexpenses_data
  //     WHERE driver2_name IS NOT NULL
  //       AND driver2_name != ''
  //       AND drivertwobeta = 'Regular'
  // ) AS driver_data
  // GROUP BY driver_name
  // ORDER BY Total_Duties DESC;`;

  if (data.ledger_name == "driver") {
    var QRY_TO_EXEC = `SELECT 
        ROW_NUMBER() OVER (ORDER BY driver_name) AS 'SINo',
        driver_name AS 'Name',
        SUM(CASE WHEN role = 'Driver 1' THEN 1 ELSE 0 END) AS 'Driver_1',
        SUM(CASE WHEN role = 'Driver 2' THEN 1 ELSE 0 END) AS 'Driver_2',
        COUNT(*) AS 'Total_Duties',
        SUM(
            CASE
                WHEN role = 'Driver 1' THEN CAST(NULLIF(driveronesalary, '') AS DECIMAL(10,2))
                WHEN role = 'Driver 2' THEN CAST(NULLIF(drivertwosalary, '') AS DECIMAL(10,2))
                ELSE 0
            END
        ) AS 'Amount',
        GROUP_CONCAT(DISTINCT c_number SEPARATOR ', ') AS 'Challan_Numbers',
        GROUP_CONCAT(DISTINCT bus_no SEPARATOR ', ') AS 'Bus_Numbers',
        GROUP_CONCAT(DISTINCT service_no SEPARATOR ', ') AS 'Service_Numbers',
        GROUP_CONCAT(DISTINCT trip_date SEPARATOR ', ') AS 'Trip_Dates',
        GROUP_CONCAT(DISTINCT trip_for SEPARATOR ', ') AS 'Trip_Purposes'
    FROM (
        SELECT
            driver1_name AS driver_name,
            'Driver 1' AS role,
            driveronesalary,
            drivertwosalary,
            c_number,
            bus_no,
            service_no,
            trip_date,
            trip_for
        FROM tripexpenses_data
        WHERE driver1_name IS NOT NULL
          AND driver1_name != ''
          AND driveronebeta = 'Regular'
    
        UNION ALL
    
        SELECT
            driver2_name AS driver_name,
            'Driver 2' AS role,
            driveronesalary,
            drivertwosalary,
            c_number,
            bus_no,
            service_no,
            trip_date,
            trip_for
        FROM tripexpenses_data
        WHERE driver2_name IS NOT NULL
          AND driver2_name != ''
          AND drivertwobeta = 'Regular'
    ) AS driver_data
    GROUP BY driver_name
    ORDER BY Total_Duties DESC;`;
  } else if (data.ledger_name == "helper") {
    var QRY_TO_EXEC = `SELECT 
        ROW_NUMBER() OVER (ORDER BY helper_name) AS 'SINo',
        helper_name AS 'Name',
        SUM(CASE WHEN role = 'Helper' THEN 1 ELSE 0 END) AS 'Helper_Duties',
        COUNT(*) AS 'Total_Duties',
        SUM(CAST(NULLIF(helpersalary, '') AS DECIMAL(10,2))) AS 'Amount',
        GROUP_CONCAT(DISTINCT c_number SEPARATOR ', ') AS 'Challan_Numbers',
        GROUP_CONCAT(DISTINCT bus_no SEPARATOR ', ') AS 'Bus_Numbers',
        GROUP_CONCAT(DISTINCT service_no SEPARATOR ', ') AS 'Service_Numbers',
        GROUP_CONCAT(DISTINCT trip_date SEPARATOR ', ') AS 'Trip_Dates',
        GROUP_CONCAT(DISTINCT trip_for SEPARATOR ', ') AS 'Trip_Purposes'
    FROM (
        SELECT
            helper_name,
            'Helper' AS role,
            helpersalary,
            c_number,
            bus_no,
            service_no,
            trip_date,
            trip_for
        FROM tripexpenses_data
        WHERE helper_name IS NOT NULL
          AND helper_name != ''
          AND helperbeta = 'Regular'
    ) AS helper_data
    GROUP BY helper_name
    ORDER BY Total_Duties DESC;`;
  }
  // else{

  // }
  //console.log()QRY_TO_EXEC, 6529);
  // var params = [data.fromdate, data.todate, data.ledger_name];

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

exports.mainsalaryuniquenoMdl = function (callback) {
  var cntxtDtls = "in maintripexpenseuniquenoMdl";
  var QRY_TO_EXEC = `SELECT c_id FROM  payment_t  WHERE d_in='0' order by id desc limit 1 ;`;
  //console.log()QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addsalarypaymentmdl = function (c_id, c_number, data, callback) {
  var cntxtDtls = "in addsalarypaymentmdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  try {
    // Check if data.payments exists and is an array
    if (!data.payments) {
      throw new Error("Payments data is missing");
    }

    var paymentsArray = Array.isArray(data.payments)
      ? data.payments
      : [data.payments];

    // Validate required fields
    paymentsArray.forEach((payment) => {
      if (!payment.name || !payment.amount) {
        throw new Error("Required payment fields are missing");
      }
    });

    // Build parameterized query
    var placeholders = [];
    var values = [];

    paymentsArray.forEach((payment) => {
      placeholders.push(
        "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?)"
      );
      values.push(
        payment.name || null,
        payment.driver1_count || 0,
        payment.driver2_count || 0,
        payment.total_duties || 0,
        payment.amount || 0,
        payment.old_balance || 0,
        payment.incentive || 0,
        payment.total || 0,
        payment.advance || 0,
        payment.balance || 0,
        payment.payment || 0,
        payment.balance2 || 0,
        payment.pay || null,
        payment.check || null,
        payment.remarks || null,
        c_id,
        c_number,
        payment.c_number || null,
        0,
        payment.balance2 || 0,
        date
      );
    });

    var QRY_TO_EXEC = `INSERT INTO payment_t (
            name, driver1_count, driver2_count, totalduties, amount,
            oldbalance, incentive, total, advance, balance1,
            payment, balance2, check_payment, pay, remarks,
            c_id, c_number, old_c_number,d_in,balance_update,i_ts	
        ) VALUES ${placeholders.join(",")}`;

    //console.log()'Executing query:', QRY_TO_EXEC);
    //console.log()'With values:', values);

    if (callback && typeof callback === "function") {
      dbutil.execQuery(
        sqldb,
        {
          sql: QRY_TO_EXEC,
          values: values,
        },
        cntxtDtls,
        function (err, results) {
          if (err) {
            console.error("Database error:", err);
            return callback(err, null);
          }
          callback(null, results);
        }
      );
    } else {
      return dbutil.execQuery(
        sqldb,
        {
          sql: QRY_TO_EXEC,
          values: values,
        },
        cntxtDtls
      );
    }
  } catch (error) {
    console.error("Error in addsalarypaymentmdl:", error);
    if (callback && typeof callback === "function") {
      return callback(error, null);
    }
    throw error;
  }
};

exports.addsalarydebitmdl = function (c_id, c_number, lastid, data, callback) {
  var cntxtDtls = "in adddiagnoptntTstdtsmmdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  // Prepare individual INSERT statements
  var queries = [];
  var creditAmount = data.credit[0]?.credit_amount || 0;

  data.patientsTstdts.forEach((patient) => {
    var singleQuery = {
      sql: `INSERT INTO payment_sub_t(
                serial_no,expensives,amount,bus_no,service_no,child,district_id,
                mandal_id,subchildtwo,temple_name,village_id,i_ts,staticname,
                mandal_name,subchildtwo_id,account_type,c_id,c_number,trip_date
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      values: [
        lastid,
        patient.d_test_name.temple_name,
        patient.d_test_amount || creditAmount,
        data.payments[0].bus_no, // Assuming single payment
        data.payments[0].service_no, // Assuming single payment
        patient.d_test_name.child,
        patient.d_test_name.district_id,
        patient.d_test_name.mandal_id,
        patient.d_test_name.subchildtwo,
        patient.d_test_name.temple_name,
        patient.d_test_name.village_id,
        date,
        patient.d_test_name.staticname,
        patient.d_test_name.mandal_name,
        patient.d_test_name.subchildtwo_id,
        patient.account_name,
        c_id,
        c_number,
        data.payments[0].trip_date || date, // Assuming single payment
      ],
    };
    queries.push(singleQuery);
  });

  if (queries.length === 0) {
    if (callback) return callback(new Error("No data to insert"), null);
    return;
  }

  // Execute all queries in a transaction
  sqldb.getConnection((err, connection) => {
    if (err) return callback(err);

    connection.beginTransaction((err) => {
      if (err) {
        connection.release();
        return callback(err);
      }

      const executeQueries = queries.map((query) => {
        return new Promise((resolve, reject) => {
          connection.query(query.sql, query.values, (err, results) => {
            if (err) reject(err);
            else resolve(results);
          });
        });
      });

      Promise.all(executeQueries)
        .then((results) => {
          connection.commit((err) => {
            connection.release();
            if (err) return callback(err);
            callback(null, results);
          });
        })
        .catch((err) => {
          connection.rollback(() => {
            connection.release();
            callback(err);
          });
        });
    });
  });
};

exports.updatepaymentadvanceMdl = function (
  c_id,
  c_number,
  lastid,
  data,
  callback
) {
  var cvrclrViewDtls = "in updatepaymentadvanceMdl";
  //console.log()data, 10903);

  var payments = data.payments;

  if (!Array.isArray(payments) || payments.length === 0) {
    if (callback && typeof callback === "function")
      return callback(null, "No payments to update");
    return;
  }

  // Build dynamic update queries using advance value
  let updateQueries = [];
  payments.forEach((payment) => {
    if (payment.pay === true) {
      const name = payment.name.replace(/'/g, ""); // Sanitize name
      const advanceAmount = payment.advance || 0; // default to 0 if undefined
      updateQueries.push(
        `UPDATE mainvoucher_subt SET advanceamount_update = '${advanceAmount}' WHERE name = '${name}'`
      );
    }
  });

  if (updateQueries.length === 0) {
    if (callback && typeof callback === "function")
      return callback(null, "No qualifying payments to update");
    return;
  }

  const QRY_TO_EXEC = updateQueries.join("; ");
  //console.log()QRY_TO_EXEC, 10856);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cvrclrViewDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cvrclrViewDtls);
  }
};

exports.updatepaymentadvanceMdl = function (
  c_id,
  c_number,
  lastid,
  data,
  callback
) {
  var cvrclrViewDtls = "in updatepaymentadvanceMdl";
  // var lyear = (data.year * 1 + 1)
  // var fromdate = data.year + "-04-01";
  // var todate = lyear + "-03-31";
  var QRY_TO_EXEC = `update  mainvoucher_subt set amount='0' where name='${data.advancemainid}';`;
  //console.log()QRY_TO_EXEC, 10856);

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cvrclrViewDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cvrclrViewDtls);
};
exports.adddsalarycreditmdl = function (
  c_id,
  c_number,
  lastid,
  data,
  callback
) {
  var cntxtDtls = "in adddsalarycreditmdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  // Prepare individual INSERT statements
  var queries = [];

  data.credit.forEach((creditObj) => {
    var testAmount = data.patientsTstdts[0]?.d_test_amount;

    var singleQuery = {
      sql: `INSERT INTO payment_sub_t(
                serial_no,expensives,amount,account_type,credit_amount,bus_no,
                service_no,child,district_id,mandal_id,subchildtwo,temple_name,
                village_id,i_ts,staticname,mandal_name,subchildtwo_id,c_id,c_number,trip_date
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      values: [
        lastid,
        creditObj.credit_name.temple_name,
        testAmount || creditObj.credit_amount,
        creditObj.account_name,
        creditObj.credit_amount,
        data.payments[0].bus_no, // Assuming single payment
        data.payments[0].service_no, // Assuming single payment
        creditObj.credit_name.child,
        creditObj.credit_name.district_id,
        creditObj.credit_name.mandal_id,
        creditObj.credit_name.subchildtwo,
        creditObj.credit_name.temple_name,
        creditObj.credit_name.village_id,
        date,
        creditObj.credit_name.staticname,
        creditObj.credit_name.mandal_name,
        creditObj.credit_name.subchildtwo_id,
        c_id,
        c_number,
        data.payments[0].trip_date || date, // Assuming single payment
      ],
    };
    queries.push(singleQuery);
  });

  if (queries.length === 0) {
    if (callback) return callback(new Error("No data to insert"), null);
    return;
  }

  // Execute all queries in a transaction
  sqldb.getConnection((err, connection) => {
    if (err) return callback(err);

    connection.beginTransaction((err) => {
      if (err) {
        connection.release();
        return callback(err);
      }
      const executeQueries = queries.map((query) => {
        return new Promise((resolve, reject) => {
          connection.query(query.sql, query.values, (err, results) => {
            if (err) reject(err);
            else resolve(results);
          });
        });
      });
      Promise.all(executeQueries)
        .then((results) => {
          connection.commit((err) => {
            connection.release();
            if (err) return callback(err);
            callback(null, results);
          });
        })
        .catch((err) => {
          connection.rollback(() => {
            connection.release();
            callback(err);
          });
        });
    });
  });
};

// exports.getadvanceMdl = function (data, callback) {
//     var cntxtDtls = "in getoldBalanceMdl";
//     //console.log()data, 5242);

// var QRY_TO_EXEC=`select amount from  mainvoucher_subt where name='${data.name}' AND expensives="Salary" AND account_type="Debit Account" order by id desc limit 1`;

//     //console.log()QRY_TO_EXEC, 6529);

//     if (callback && typeof callback == "function") {
//         dbutil.execQuery(
//             sqldb,
//             QRY_TO_EXEC,

//             cntxtDtls,
//             function (err, results) {
//                 callback(err, results);
//                 return;
//             }
//         );
//     } else {
//         return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
//     }
// };

exports.getadvanceMdl = function (data, callback) {
  var cntxtDtls = "in getadvanceMdl";
  //console.log()data, 11207);
  // var QRY_TO_EXEC = `select SUM(amount) AS amount,id,account_type,amount,child,staticname,district_id,mandal_name,mandal_id,subchildtwo,subchildtwo_id,expensives,village_id,i_ts,d_in,lastinsert_id,status,c_number,c_id,entry_by,user_id,description,name,valueDate,vehicleNo,creditanddebitamount,vouchertype,voucherdate from  mainvoucher_subt where name='${data.name}' AND expensives="Salary Advances" AND account_type="Debit Account" order by id desc limit 1`;
  // var QRY_TO_EXEC = `SELECT SUM(amount) AS amount,advanceamount_update,id,account_type,child,staticname,district_id,mandal_name,mandal_id,subchildtwo,subchildtwo_id,expensives,village_id,i_ts,d_in,lastinsert_id,status,c_number,c_id,entry_by,user_id,description,name,valueDate,vehicleNo,creditanddebitamount,vouchertype,voucherdate from  mainvoucher_subt where name='${data.name}' and expensives="Salary Advances" AND account_type="Debit Account"  order by id desc limit 1`;
  var QRY_TO_EXEC = `SELECT 
  SUM(amount) AS advanceamounttotal,
  advanceamount_update,
  (SUM(amount) - advanceamount_update) AS amount,
  id,
  account_type,
  child,
  staticname,
  district_id,
  mandal_name,
  mandal_id,
  subchildtwo,
  subchildtwo_id,
  expensives,
  village_id,
  i_ts,
  d_in,
  lastinsert_id,
  status,
  c_number,
  c_id,
  entry_by,
  user_id,
  description,
  name,
  valueDate,
  vehicleNo,
  creditanddebitamount,
  vouchertype,
  voucherdate
FROM mainvoucher_subt 
WHERE 
  name = '${data.name}' 
  AND expensives = "Salary Advances" 
  AND account_type = "Debit Account" and  status='1'
ORDER BY id DESC 
LIMIT 1;
`;
  //console.log()QRY_TO_EXEC, 11210);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};
exports.sudMdl = function (data, callback) {
  var cntxtDtls = "in getoldBalanceMdl";
  //console.log()data, 5242);

  var QRY_TO_EXEC = `select * from  payment_t where name='${data.name}' order by id desc limit 1`;

  //console.log()QRY_TO_EXEC, 6529);

  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,

      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, params, cntxtDtls);
  }
};

exports.getfuelentrydataMdl = function (callback) {
  var cntxtDtls = "in getvouchgetfuelentrydataMdlerentrydataMdl";
//   var QRY_TO_EXEC = `SELECT *
// FROM fuel_entry
// WHERE d_in = 0 and admin_status = 0
// ORDER BY CAST(SUBSTRING(c_number, 7) AS UNSIGNED) DESC;
// `;
  var QRY_TO_EXEC = `
  SELECT 
    fe.*,
    fs.credit_ledger_id,
    fs.debit_ledger_id,
    fs.amount
FROM fuel_entry fe
LEFT JOIN (
    SELECT 
        c_number,
        MAX(CASE WHEN account_type = 'Credit Account' THEN expensives END) AS credit_ledger_id,
        MAX(CASE WHEN account_type = 'Debit Account' THEN expensives END) AS debit_ledger_id,
        MAX(amount) AS amount
    FROM fuelentry_subt
    where fuelentry_subt.d_in = 0
    GROUP BY c_number
) fs
    ON fe.c_number = fs.c_number
WHERE fe.d_in = 0
  AND fe.admin_status = 0
ORDER BY CAST(SUBSTRING(fe.c_number, 7) AS UNSIGNED) DESC;

`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getfuelentryapproveddataMdl = function (callback) {
  var cntxtDtls = "in getfuelentryapproveddataMdl";
  var QRY_TO_EXEC = `select * from  fuel_entry  where  d_in=0 and admin_status=1 ORDER BY fuel_entry.date DESC;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getfuelentrysearchdataMdl = function (data, callback) {
  var cntxtDtls = "in getfuelentrysearchdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  let check2 = "";

  if (data.fromdate != "" && data.todate != "") {
    check2 = `  AND date BETWEEN '${data.fromdate}' AND '${data.todate}' `;
  }

  let check = "";
  if (data.type == "1") {
    check = " and admin_status=1";
  } else {
    check = " and admin_status=2";
  }

  var QRY_TO_EXEC = `SELECT * FROM fuel_entry WHERE d_in = 0  ${check2}  ${check} ORDER BY fuel_entry.date DESC `;
  console.log(QRY_TO_EXEC, 'QRY_TO_EXEC');

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getfuelaccountsdataMdl = function (data, callback) {
  var cntxtDtls = "in getbetaMdl";
  console.log(data, 10658);

  var QRY_TO_EXEC = "";

  if (data.type == "view") {
    QRY_TO_EXEC = `SELECT * from fuelentry_subt where d_in=0 and c_number='${data.c_number}'`;
  } else {
    QRY_TO_EXEC = `SELECT *,id as main_id from fuel_entry where d_in=0 and c_number='${data.c_number}';
     SELECT *,id as sub_id FROM fuelentry_subt where d_in=0 and c_number='${data.c_number}';
     `;
  }

  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getlaundrybilldataMdl = function (callback) {
  var cntxtDtls = "in getlaundrybilldataMdl";
  var QRY_TO_EXEC = `SELECT c_number,name,date,admin_status,SUM(totalamount) AS totalamount FROM laundrybill_maint WHERE d_in = 0 and admin_status = 0 GROUP BY c_number,name,date,admin_status;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getlaundrybillsubdataMdl = function (data, callback) {
  var cntxtDtls = "in getlaundrybillsubdataMdl";
  //console.log()data, 10437);

  var QRY_TO_EXEC = `
        SELECT * from laundrybill_maint where d_in=0 and c_number='${data.c_number}';
    SELECT * from laundrybill_subt where d_in=0 and c_number='${data.c_number}'`;

  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

var BUS_FIELD_LABELS = {
  bus_no: 'Bus No', ownername: 'Owner', chassis_no: 'Chassis No', vehicle_type: 'Vehicle Type',
  company: 'Company', insurance_validity: 'Insurance Validity', odometer: 'Odometer', engine_no: 'Engine No',
  pollution_validity: 'PUCC Validity', base_point_validity: 'Permit Validity', date_of_purchase: 'Purchase Date',
  atp_validity: 'AITP Validity', fc_validity: 'Fitness Validity', atp_authentication_validity: 'Authorization Validity',
  home_tax_validity: 'Home Tax Validity', service_out_date: 'Service Out Date', remarks: 'Remarks',
  bus_category: 'Category', owner_ledger_id: 'Owner Ledger', luxury_type: 'Luxury Type', seating_capacity: 'Seating Capacity',
  chassis_make: 'Chassis Make', body_made: 'Body Made', chassis_model: 'Chassis Model',
  mfg_year: 'Mfg Year', reg_date: 'Registration Date',
};

exports.updatebusnumber = function (data, callback) {
  console.log(data, 6245);
  var cntxtDtls = "in updatebusnumber";
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };

  // Column -> the payload key that carries it. A key the payload does not carry
  // is left alone rather than written blank: the Hire and Spare forms hold four
  // fields between them, so writing every column on their save wiped the
  // vehicle's seating capacity, engine and chassis numbers and validity dates -
  // an edit of the owner quietly emptied the rest of the record.
  var FIELD_KEYS = {
    bus_no: 'busnumber', ownername: 'ownername', chassis_no: 'chassisno',
    vehicle_type: 'vehicletype', company: 'company',
    insurance_validity: 'insurancevalidity', odometer: 'odometer', engine_no: 'engineno',
    pollution_validity: 'pollutionvalidity', base_point_validity: 'basepointvalidity',
    date_of_purchase: 'dateofpurchase', atp_validity: 'atpvalidity', fc_validity: 'fcvalidity',
    atp_authentication_validity: 'atpauthenticationvalidity', home_tax_validity: 'hometaxvalidity',
    service_out_date: 'serviceoutdate', remarks: 'remarks',
    bus_category: 'buscategory', owner_ledger_id: 'owner_ledger_id',
    luxury_type: 'luxurytype', seating_capacity: 'seatingcapacity',
    chassis_make: 'chassismake', body_made: 'bodymade', chassis_model: 'chassismodel',
    mfg_year: 'mfgyear', reg_date: 'regdate',
  };
  // reg_date and seating_capacity are this table's only native DATE/INT columns -
  // every other field diffed below is varchar. MySQL refuses an empty string for
  // a DATE or an INT, so saving a vehicle whose Reg Date or Seating Capacity the
  // form left blank came back as a bare 500. Write NULL for a blank typed column
  // and '' for a blank text one, which is what an untouched field should store.
  var TYPED_COLUMNS = { reg_date: 1, seating_capacity: 1 };
  var fieldValues = {};
  Object.keys(FIELD_KEYS).forEach(function (col) {
    var v = data[FIELD_KEYS[col]];
    if (v === undefined) return;
    if (TYPED_COLUMNS[col]) { fieldValues[col] = v === null || v === '' ? null : v; return; }
    fieldValues[col] = v === null ? '' : v;
  });
  if (fieldValues.bus_category === '') fieldValues.bus_category = 'normal';
  if (!Object.keys(fieldValues).length) return callback(null, { affectedRows: 0 });

  // reg_date is a native DATE column (every other field diffed below is varchar); re-select it
  // as a plain 'YYYY-MM-DD' string so it compares equal to fieldValues.reg_date when unchanged —
  // otherwise this comes back as a Date object and every save falsely logs it as edited.
  sqldb.query(`SELECT *, DATE_FORMAT(reg_date, '%Y-%m-%d') as reg_date FROM busses WHERE id = ?`, [data.id], function (selErr, rows) {
    var before = (!selErr && rows && rows[0]) ? rows[0] : {};

    var setClauses = Object.keys(fieldValues).map(function (k) {
      var v = fieldValues[k];
      return k + '=' + (v === null ? 'NULL' : "'" + esc(v) + "'");
    }).join(',');
    var QRY_TO_EXEC = `update busses set ${setClauses},user_id='${esc(data.user_id)}',usr_nm='${esc(data.usrnm)}',updated_by='${esc(data.usrnm)}',updated_userid='${esc(data.userid)}' WHERE id = '${data.id}'`;

    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      if (err) { callback(err, results); return; }

      var changes = [];
      Object.keys(fieldValues).forEach(function (k) {
        var oldV = before[k] == null ? '' : String(before[k]);
        var newV = fieldValues[k] == null ? '' : String(fieldValues[k]);
        if (oldV !== newV) changes.push(`${BUS_FIELD_LABELS[k] || k}: '${oldV || '—'}' -> '${newV || '—'}'`);
      });

      if (changes.length === 0) { callback(null, results); return; }

      var histQ = `INSERT INTO bus_edit_history (bus_id, bus_no, changes_note, changed_by_id, changed_by_name) VALUES ('${data.id}', '${esc(fieldValues.bus_no)}', '${esc(changes.join('\n'))}', '${esc(data.userid)}', '${esc(data.usrnm)}')`;
      sqldb.query(histQ, function (histErr) {
        if (histErr) console.log('[updatebusnumber] history log error:', histErr.message);
        callback(null, results);
      });
    });
  });
};

exports.getBusHistoryMdl = function (data, callback) {
  var cntxtDtls = "getBusHistoryMdl";
  var busId = parseInt(data.bus_id) || 0;
  var QRY_TO_EXEC = `SELECT * FROM bus_edit_history WHERE bus_id = ${busId} ORDER BY changed_at ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.getTripHistoryMdl = function (data, callback) {
  var cntxtDtls = "getTripHistoryMdl";
  var tripId = parseInt(data.trip_id) || 0;
  var QRY_TO_EXEC = `SELECT * FROM trip_edit_history WHERE trip_id = ${tripId} ORDER BY changed_at ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.getDriverHistoryMdl = function (data, callback) {
  var cntxtDtls = "getDriverHistoryMdl";
  var driverId = parseInt(data.driver_id) || 0;
  var QRY_TO_EXEC = `SELECT * FROM driver_edit_history WHERE driver_id = ${driverId} ORDER BY changed_at ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

// Fields editable from the Vehicle Validations screen — whitelisted so the
// column name (which comes from the client) can never reach raw SQL unchecked.
var VALIDATION_FIELD_LABELS = {
  fc_validity: 'Fitness Validity', home_tax_validity: 'Home Tax Validity',
  insurance_validity: 'Insurance Validity', pollution_validity: 'PUCC Validity',
  base_point_validity: 'Permit Validity', atp_validity: 'AITP Validity',
  atp_authentication_validity: 'Authorization Validity',
};

// Validations > Drivers: the document dates edited inline, each change logged
// to driver_edit_history like an edit from the driver form.
var DRIVER_VALIDATION_FIELD_LABELS = {
  dl_expiry_date: 'DL Expiry Date', transportvalidityto: 'Transport (Badge) Validity To',
  medical_validity: 'Medical Fitness Validity',
};

exports.updateDriverValidityDateMdl = function (data, callback) {
  var cntxtDtls = "updateDriverValidityDateMdl";
  var field = data.field;
  var driverId = parseInt(data.driver_id) || 0;
  if (!DRIVER_VALIDATION_FIELD_LABELS[field] || !driverId) {
    callback(new Error('Invalid field or driver_id'), null);
    return;
  }
  if (field === 'medical_validity' && !driverMedicalValidity.present) {
    // Answer the specific reason rather than letting the SELECT below fail with
    // "Unknown column", which read as a server error on the page.
    callback(new Error('The medical_validity column is not available on this database yet'
      + (driverMedicalValidity.error ? ' (' + driverMedicalValidity.error + ')' : '')), null);
    return;
  }
  sqldb.query('SELECT driver_id_number, ' + field + ' FROM driver_register WHERE id = ?', [driverId], function (selErr, rows) {
    if (selErr) { callback(selErr, null); return; }
    var before = (rows && rows[0]) || {};
    var oldV = before[field] == null ? '' : String(before[field]);
    var newV = data.value == null ? '' : String(data.value);
    sqldb.query('UPDATE driver_register SET ' + field + ' = ?, updatedby = ?, updateduser_id = ? WHERE id = ?',
      [newV || null, data.usrnm || null, parseInt(data.userid) || null, driverId], function (err, results) {
        if (err) { console.log(cntxtDtls, err.message); callback(err, results); return; }
        if (oldV === newV) { callback(null, results); return; }
        var note = DRIVER_VALIDATION_FIELD_LABELS[field] + ": '" + (oldV || '—') + "' -> '" + (newV || '—') + "'";
        sqldb.query('INSERT INTO driver_edit_history (driver_id, driver_id_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)',
          [driverId, before.driver_id_number || '', note, data.userid || '', data.usrnm || ''], function (histErr) {
            if (histErr) console.log('[updateDriverValidityDateMdl] history log error:', histErr.message);
            callback(null, results);
          });
      });
  });
};

exports.updateBusValidityDateMdl = function (data, callback) {
  var cntxtDtls = "updateBusValidityDateMdl";
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };
  var field = data.field;
  var busId = parseInt(data.bus_id) || 0;

  if (!VALIDATION_FIELD_LABELS[field] || !busId) {
    callback(new Error('Invalid field or bus_id'), null);
    return;
  }

  sqldb.query(`SELECT bus_no, ${field} FROM busses WHERE id = ?`, [busId], function (selErr, rows) {
    if (selErr) { callback(selErr, null); return; }
    var before = (rows && rows[0]) || {};
    var oldV = before[field] == null ? '' : String(before[field]);
    var newV = data.value == null ? '' : String(data.value);

    var QRY_TO_EXEC = `UPDATE busses SET ${field}='${esc(newV)}', updated_by='${esc(data.usrnm)}', updated_userid='${esc(data.userid)}' WHERE id = '${busId}'`;
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      if (err) { callback(err, results); return; }
      if (oldV === newV) { callback(null, results); return; }

      var note = `${VALIDATION_FIELD_LABELS[field]}: '${oldV || '—'}' -> '${newV || '—'}'`;
      var histQ = `INSERT INTO bus_edit_history (bus_id, bus_no, changes_note, changed_by_id, changed_by_name) VALUES ('${busId}', '${esc(before.bus_no)}', '${esc(note)}', '${esc(data.userid)}', '${esc(data.usrnm)}')`;
      sqldb.query(histQ, function (histErr) {
        if (histErr) console.log('[updateBusValidityDateMdl] history log error:', histErr.message);
        callback(null, results);
      });
    });
  });
};

exports.updateservicenumber = function (data, callback) {
  console.log(data, 6260);
  var cntxtDtls = "in updateservicenumber";
  var id = parseInt(data.id) || 0;
  if (!id || !String(data.serviceno || '').trim()) {
    callback(new Error('A service number id and name are both required'), null);
    return;
  }
  // Was built by splicing the values into the SQL: an apostrophe in the name was a
  // syntax error, and a missing id matched nothing while the caller still showed
  // a success toast. Bound parameters, and 0 rows affected is now an error.
  dbutil.execupdateQuery(
    sqldb,
    `update service_number set name = ?, updated_by = ?, updated_userid = ? where id = ?`,
    [String(data.serviceno).trim(), data.usrnm || '', String(data.userid || ''), id],
    cntxtDtls,
    function (err, results) {
      if (err) { callback(err, results); return; }
      if (results && results.affectedRows === 0) {
        callback(new Error('No service number with id ' + id), results);
        return;
      }
      callback(null, results);
    }
  );
};

exports.updateservicenoMdl = function (data, callback) {
  // console.log(data)
  var cntxtDtls = "in updateservicenoMdl";
  var id = parseInt(data.id) || 0;
  if (!id) { callback(new Error('A route id is required'), null); return; }
  // Two defects here. service_for_id was interpolated UNQUOTED, so a route saved
  // with no service-for produced `service_for_id = , line_code=...` - a syntax
  // error, i.e. an unexplained server error over a field the form never marks
  // required. And every other value was spliced in too, so an apostrophe anywhere
  // in the route broke the statement. Bound parameters fix both.
  var m = [
    data.distance || '', data.driverOneBeta || '', data.driverTwoBeta || '',
    data.fromCity || '', data.helperBeta || '', data.optDriver || '', data.optHelper || '',
    data.optDriverSalary || '', data.optHelperSalary || '', data.parkingAmount || '',
    data.remarks || '', data.serviceFor || '', data.serviceNo || '', data.toCity || '',
    data.viaPlaces || '', data.conductorBeta || '', data.usrnm || '', data.userid || '',
    parseInt(data.service_for_id) || null, data.line_code || '', data.route_id || '',
    data.start_boarding_point || '', data.start_boarding_time || '',
    data.end_boarding_point || '', data.end_boarding_time || '',
    data.vehicle_type || 'bus', data.bus_operator_id || '', data.bus_operator_name || '',
    data.trip_type || '', data.up_down || '', id,
  ];
  var QRY_TO_EXEC = `update driverone set
    distance = ?, driverOneBeta = ?, driverTwoBeta = ?, fromCity = ?, helperBeta = ?,
    optDriver = ?, optHelper = ?, optDriverSalary = ?, optHelperSalary = ?,
    parkingAmount = ?, remarks = ?, serviceFor = ?, serviceNo = ?, toCity = ?,
    viaPlaces = ?, conductorBeta = ?, updated_by = ?, updated_userid = ?,
    service_for_id = ?, line_code = ?, route_id = ?,
    start_boarding_point = ?, start_boarding_time = ?,
    end_boarding_point = ?, end_boarding_time = ?,
    vehicle_type = ?, bus_operator_id = ?, bus_operator_name = ?,
    trip_type = ?, up_down = ?
    where id = ?`;
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, results) {
      if (err) { callback(err, results); return; }
      if (results && results.affectedRows === 0) {
        callback(new Error('No route with id ' + id), results);
        return;
      }
      callback(null, results);
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

var DRIVER_FIELD_LABELS = {
  driver_name: 'DL Name', mobile_number: 'Mobile Number', alternate_number: 'Alternate Mobile',
  aadhar_number: 'Aadhar Number', reference: 'Referred By', account_holder_name: 'Account Holder Name',
  account_number: 'Account Number', bank_name: 'Bank Name', branch_name: 'Branch Name', ifsc_code: 'IFSC Code',
  upi_id: 'UPI ID', date_of_joining: 'Date of Joining', remarks: 'Remarks', nickname: 'Aadhar Name',
  emergency_mobile_number: 'Emergency Number', dl_number: 'DL Number', dl_expiry_date: 'DL Expiry Date',
  address: 'Address', dldateofbirth: 'Date of Birth', drivinglicense_joining_date: 'DL Issue Date',
  transportoneissuedate: 'Transport Issue Date', transportvalidityfrom: 'Transport Valid From',
  transportvalidityto: 'Transport Valid To', dl_issued_by: 'DL Issued By', dl_dob: 'DL Date of Birth',
  dl_linked_mobile: 'DL Linked Mobile Number',
};

exports.adddrivereditMdl = function (
  data,
  adharFront,
  adharBack,
  dlFront,
  dlBack,
  upiimage,
  callback
) {
  const cntxtDtls = "in adddrivereditMdl";
  const date = moment().utcOffset("+05:30").format("YYYY-MM-DD");

  const dta = {
    driver_id_number: data.driver_id_number,
    driver_name: data.driver_name,
    mobile_number: data.mobile_number,
    alternate_number: data.alternate_number || "",
    aadhar_number: data.aadhar_number,
    reference: data.reference || "",
    account_holder_name: data.account_holder_name,
    account_number: data.account_number,
    bank_name: data.bank_name,
    branch_name: data.branch_name || "",
    ifsc_code: data.ifsc_code,
    upi_id: data.upi_id || "",
    date_of_joining: data.date_of_joining,
    date_of_leaving: data.date_of_leaving || null,
    remarks: data.remarks || "",
    aadhar_card_front: adharFront,
    aadhar_card_back: adharBack,
    dl_front: dlFront,
    dl_back: dlBack,
    upi_scanner: upiimage,
    nickname: data.nickname || "",
    emergency_mobile_number: data.emergency_mobile_number || "",
    dl_number: data.dl_number,
    dl_expiry_date: data.dl_expiry_date,
    address: data.address || "",
    // i_ts is when the driver was REGISTERED. Writing today's date here turned it
    // into the last-edited date, so the original registration date was lost the
    // first time anyone corrected a spelling. The edit's own timestamp belongs in
    // driver_edit_history, which this function already writes.
    user_id: data.entryby,
    usr_nm: data.usrnm,
    dldateofbirth: data.dldateofbirth || "",
    drivinglicense_joining_date: data.drivinglicense_joining_date || "",
    transportoneissuedate: data.transportoneissuedate || "",
    transportvalidityfrom: data.transportvalidityfrom || "",
    transportvalidityto: data.transportvalidityto || "",
    dl_issued_by: data.dl_issued_by || "",
    // dl_dob is a native DATE column (app.js adds it), unlike dldateofbirth and the
    // transport dates around it, which are all varchar. An empty string is not a
    // valid DATE, so a driver saved without a DL Date of Birth - a field the form
    // does not mark required - failed the INSERT and the controller answered a
    // bare 500. NULL is what "not filled in" has to be here.
    dl_dob: data.dl_dob || null,
    dl_linked_mobile: data.dl_linked_mobile || "",
    updatedby: data.usrnm,
    updateduser_id: data.entryby,
  };
  // Only when the form sends it: other callers (Excel import) leave it as is.
  if (data.trips_per_day !== undefined) dta.trips_per_day = tripsPerDay(data.trips_per_day);
  if (data.monthly_target_trips !== undefined) dta.monthly_target_trips = monthlyTargetTrips(data.monthly_target_trips);

  // const dta = {
  //     driver_id_number: data.driveridnumber,
  //     driver_name: data.fullname,
  //     mobile_number: data.mobile_number,
  //     alternate_number: data.alternate_mobile_number || '',
  //     aadhar_number: data.aadhar_number,
  //     reference: data.ref_name || '',
  //     account_holder_name: data.account_holder_name,
  //     account_number: data.account_number,
  //     bank_name: data.bank_name,
  //     branch_name: data.branch_name || '',
  //     ifsc_code: data.ifsc_code,
  //     upi_id: data.upi_id || '',
  //     date_of_joining: data.dl_joining_date,
  //     date_of_leaving: data.date_of_leaving || null,
  //     remarks: data.remarks || '',
  //     aadhar_card_front: adharFront,
  //     aadhar_card_back: adharBack,
  //     dl_front: dlFront,
  //     dl_back: dlBack,
  //     upi_scanner: upiimage,
  //     nickname: data.nickname || '',
  //     emergency_mobile_number: data.emergencynumber || '',
  //     dl_number: data.dl_number,
  //     dl_expiry_date: data.dl_expiry_date,
  //     i_ts: date,
  //     user_id: data.entryby,
  //     usr_nm: data.usr_nm,
  //     dldateofbirth: data.dldateofbirth || '',
  //     drivinglicense_joining_date: data.drivinglicense_joining_date || '',
  //     transportoneissuedate: data.transportoneissuedate || '',
  //     transportvalidityfrom: data.transportvalidityfrom || '',
  //     transportvalidityto: data.transportvalidityto || '',
  //     updatedby: data.usr_nm || '',
  //     updateduser_id: data.entryby || '',
  //     // Don't update 'id' field itself in SET
  // };

  // Note: remove 'id' from data to update, as it is the WHERE condition
  // If you want, delete dta.id before update, or just don't include in the object above

  const QRY_TO_EXEC = `
    UPDATE driver_register SET ?
    WHERE id = ?
  `;

  function syncDriverLedgerAfterUpdate(err, results) {
    if (err) { callback(err, results); return; }
    dbutil.execupdateQuery(sqldb, `SELECT ledger_id FROM driver_register WHERE id = ?`, [data.id], cntxtDtls, function (selErr, selRows) {
      var existingLedgerId = (!selErr && selRows && selRows[0]) ? selRows[0].ledger_id : null;
      if (existingLedgerId) {
        module.exports.renamePersonLedger(existingLedgerId, data.nickname || data.driver_name, data.driver_id_number, function (renameErr) {
          if (renameErr) console.error("[renamePersonLedger] failed for driver " + data.driver_id_number + ":", renameErr.message);
          callback(err, results);
        });
      } else {
        module.exports.ensurePersonLedger("Drivers", data.nickname || data.driver_name, data.driver_id_number, data.entryby, function (ledgerErr, ledgerId) {
          if (ledgerErr) {
            console.error("[ensurePersonLedger] backfill failed for driver " + data.driver_id_number + ":", ledgerErr.message);
            callback(err, results);
            return;
          }
          dbutil.execupdateQuery(sqldb, `UPDATE driver_register SET ledger_id = ? WHERE id = ?`, [ledgerId, data.id], cntxtDtls, function () {
            callback(err, results);
          });
        });
      }
    });
  }

  // select-before → update → diff tracked fields → log driver_edit_history
  // row if anything changed, then continue into the existing ledger sync —
  // mirrors updatebusnumber's history-logging pattern.
  // dl_dob is a native DATE column (every other tracked field here is varchar);
  // re-select it as a plain 'YYYY-MM-DD' string so it compares equal to
  // dta.dl_dob when unchanged — otherwise mysql2 returns a Date object and
  // every save falsely logs it as edited (same gotcha as updatebusnumber's reg_date).
  var trackedKeys = Object.keys(DRIVER_FIELD_LABELS);
  var selectCols = trackedKeys.map(function (k) { return k === 'dl_dob' ? `DATE_FORMAT(dl_dob, '%Y-%m-%d') as dl_dob` : k; }).join(', ');
  dbutil.execupdateQuery(sqldb, `SELECT ${selectCols} FROM driver_register WHERE id = ?`, [data.id], cntxtDtls, function (selErr, selRows) {
    var before = (!selErr && selRows && selRows[0]) ? selRows[0] : {};

    dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [dta, data.id], cntxtDtls, function (err, results) {
      if (err) { callback(err, results); return; }

      var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };
      var changes = [];
      trackedKeys.forEach(function (k) {
        var oldV = before[k] == null ? '' : String(before[k]);
        var newV = dta[k] == null ? '' : String(dta[k]);
        if (oldV !== newV) changes.push(`${DRIVER_FIELD_LABELS[k] || k}: '${oldV || '—'}' -> '${newV || '—'}'`);
      });

      if (changes.length === 0) { syncDriverLedgerAfterUpdate(err, results); return; }

      var histQ = `INSERT INTO driver_edit_history (driver_id, driver_id_number, changes_note, changed_by_id, changed_by_name) VALUES ('${data.id}', '${esc(data.driver_id_number)}', '${esc(changes.join('\n'))}', '${esc(data.entryby)}', '${esc(data.usrnm)}')`;
      sqldb.query(histQ, function (histErr) {
        if (histErr) console.log('[adddrivereditMdl] history log error:', histErr.message);
        syncDriverLedgerAfterUpdate(err, results);
      });
    });
  });
};
// exports.edithelperregisterMdl = function (data, adharFront, adharBack, upiScanner, callback) {
//     const cntxtDtls = "in edithelperregisterMdl";
//     const date = moment().utcOffset("+05:30").format("YYYY-MM-DD");

//     const dta = {
//         helper_id_number: data.helper_id_number,
//         helper_name: data.helper_name,
//         mobile_number: data.mobile_number,
//         alternate_number: data.alternate_number || '',
//         adhar_number: data.adhar_number,
//         reference: data.reference || '',
//         account_holder_name: data.account_holder_name,
//         account_number: data.account_number,
//         bank_name: data.bank_name,
//         branch_name: data.branch_name || '',
//         ifsc_code: data.ifsc_code,
//         upi_id: data.upi_id || '',
//         date_of_joining: data.date_of_joining,
//         date_of_leaving: data.date_of_leaving || null,
//         remarks: data.remarks || '',
//         adhar_card_front: adharFront,
//         adhar_card_back: adharBack,
//         upi_scanner: upiScanner,
//         nickname: data.nickname || '',
//         emergencymobilenumber: data.emergencymobilenumber || '',
//         i_ts: date,
//         user_id: data.entryby,
//         usr_nm: data.usr_nm
//     };

//     const QRY_TO_EXEC = `INSERT INTO helper_register SET ?;`;
//  //console.log()QRY_TO_EXEC, 550);
//     if (callback && typeof callback === "function") {
//         dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, dta, cntxtDtls, function (err, results) {
//             callback(err, results);
//             return;
//         });
//     } else {
//         return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
//     }
// };

// exports.edithelperregisterMdl = function (data, adharFront, adharBack, upiScanner, callback) {
//   const cntxtDtls = "in edithelperregisterMdl";
//   const date = moment().utcOffset("+05:30").format("YYYY-MM-DD");

//   const dta = {
//     helper_id_number: data.helper_id_number,
//     helper_name: data.helper_name,
//     mobile_number: data.mobile_number,
//     alternate_number: data.alternate_number || '',
//     adhar_number: data.adhar_number,
//     reference: data.reference || '',
//     account_holder_name: data.account_holder_name,
//     account_number: data.account_number,
//     bank_name: data.bank_name,
//     branch_name: data.branch_name || '',
//     ifsc_code: data.ifsc_code,
//     upi_id: data.upi_id || '',
//     date_of_joining: data.date_of_joining,
//     date_of_leaving: data.date_of_leaving || null,
//     remarks: data.remarks || '',
//     adhar_card_front: adharFront,
//     adhar_card_back: adharBack,
//     upi_scanner: upiScanner,
//     nickname: data.nickname || '',
//     emergencymobilenumber: data.emergencymobilenumber || '',
//     i_ts: date,
//     user_id: data.entryby,
//     usr_nm: data.usr_nm
//   };

//   const QRY_TO_EXEC = `UPDATE helper_register SET ? WHERE id = ?`;

//   if (callback && typeof callback === "function") {
//     dbutil.execupdateQuery(
//       sqldb,
//       QRY_TO_EXEC,
//       [dta, data.id],
//       cntxtDtls,
//       (err, results) => {
//         callback(err, results);
//         return;
//       }
//     );
//   } else {
//     return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
//   }
// };
exports.edithelperregisterMdl = function (
  data,
  adharFront,
  adharBack,
  upiScanner,
  callback
) {
  const cntxtDtls = "in edithelperregisterMdl";

  const dta = {
    helper_name: data.helper_name,
    mobile_number: data.mobile_number,
    alternate_number: data.alternate_number || "",
    adhar_number: data.adhar_number,
    reference: data.reference || "",
    account_holder_name: data.account_holder_name,
    account_number: data.account_number,
    bank_name: data.bank_name,
    branch_name: data.branch_name || "",
    ifsc_code: data.ifsc_code,
    upi_id: data.upi_id || "",
    date_of_joining: data.date_of_joining,
    date_of_leaving: data.date_of_leaving || null,
    remarks: data.remarks || "",
    emergencymobilenumber: data.emergency_mobile_number || "",
    dob: data.dob || null,
    address: data.address || "",
    user_id: data.entryby,
    usr_nm: data.usrnm,
  };

  // Only write columns the caller actually supplied. `UPDATE ... SET ?` touches
  // exactly the keys in this object, so an omitted key keeps its stored value.
  //
  // i_ts is deliberately absent: it's when the helper was REGISTERED, and writing
  // today's date here turned it into the last-edited date. (Same bug the driver and
  // staff edit models had.)
  //
  // helper_id_number is NOT NULL, auto-assigned as H#### on insert and shown in the
  // register but not editable in the form, so it has to come back in on every edit.
  if (data.helper_id_number) dta.helper_id_number = data.helper_id_number;

  // The helper form has no nickname input, so this column can only ever arrive empty
  // from the UI. Writing data.nickname || "" unconditionally blanked every helper's
  // stored nickname the first time anybody edited their phone number.
  if (data.nickname) dta.nickname = data.nickname;

  // These three used to be written unconditionally, so the controller's "no new
  // image" case (processImage returns null) silently blanked the helper's stored
  // Aadhaar and UPI scans every time anybody corrected a phone number.
  if (adharFront) dta.adhar_card_front = adharFront;
  if (adharBack) dta.adhar_card_back = adharBack;
  if (upiScanner) dta.upi_scanner = upiScanner;

  const updateQuery = `UPDATE helper_register SET ? WHERE id = ?`;

  function syncHelperLedgerAfterUpdate(err, results) {
    if (err) { callback(err, results); return; }
    dbutil.execupdateQuery(sqldb, `SELECT ledger_id FROM helper_register WHERE id = ?`, [data.id], cntxtDtls, function (selErr, selRows) {
      var existingLedgerId = (!selErr && selRows && selRows[0]) ? selRows[0].ledger_id : null;
      if (existingLedgerId) {
        module.exports.renamePersonLedger(existingLedgerId, data.helper_name, data.helper_id_number, function (renameErr) {
          if (renameErr) console.error("[renamePersonLedger] failed for helper " + data.helper_id_number + ":", renameErr.message);
          callback(err, results);
        });
      } else {
        module.exports.ensurePersonLedger("Helpers", data.helper_name, data.helper_id_number, data.entryby, function (ledgerErr, ledgerId) {
          if (ledgerErr) {
            console.error("[ensurePersonLedger] backfill failed for helper " + data.helper_id_number + ":", ledgerErr.message);
            callback(err, results);
            return;
          }
          dbutil.execupdateQuery(sqldb, `UPDATE helper_register SET ledger_id = ? WHERE id = ?`, [ledgerId, data.id], cntxtDtls, function () {
            callback(err, results);
          });
        });
      }
    });
  }

  if (callback && typeof callback === "function") {
    dbutil.execupdateQuery(
      sqldb,
      updateQuery,
      [dta, data.id],
      cntxtDtls,
      syncHelperLedgerAfterUpdate
    );
  } else {
    return dbutil.execQuery(sqldb, updateQuery, cntxtDtls);
  }
};
exports.addstaffeditMdl = function (
  data,
  imageuploadlao,
  imageuploadlaotwo,
  imageuploadlaothree,
  callback
) {
  var cntxtDtls = "in addstaffeditMdl";

  var dta = {
    designation: data.designation,
    fullName: data.fullName,
    mobile: data.mobile,
    emergencyContact: data.emergencyContact,
    aadhaar: data.aadhaar,
    accountHolderName: data.accountHolderName,
    accountNumber: data.accountNumber,
    bankName: data.bankName,
    ifscCode: data.ifscCode,
    upiId: data.upiId,
    dateOfJoining: data.dateOfJoining,
    dateOfLeaving: data.dateOfLeaving || null,
    remarks: data.remarks || "",
    alternativemobilenumber: data.alternativemobilenumber || "",
    referencename: data.referencename || "",
    branchname: data.branchname || "",
    user_id: data.entryby,
    usr_nm: data.usrnm,
    dob: data.dob || null,
    address: data.address || "",
    updatedby: data.usrnm,
    updateduser_id: data.entryby,
  };

  // Only write the columns the form can't supply or the user didn't re-upload.
  // `UPDATE ... SET ?` touches exactly the keys present in this object, so leaving a
  // key out keeps the stored value instead of blanking it.
  //
  // i_ts is deliberately absent: it's when the staff member was REGISTERED, and
  // writing today's date here turned it into the last-edited date. (Same bug the
  // driver and helper edit models had.) Who did the edit is already recorded by
  // updatedby / updateduser_id above.
  //
  // idNumber is NOT NULL in the schema and the staff form has no field for it, so
  // writing data.idNumber || "" on every edit erased the staff member's ID number
  // as soon as anyone corrected a spelling.
  if (data.idNumber) dta.idNumber = data.idNumber;

  if (imageuploadlao) dta.aadhaarCardFront = imageuploadlao;
  if (imageuploadlaotwo) dta.aadhaarCardBack = imageuploadlaotwo;
  if (imageuploadlaothree) dta.upiScanner = imageuploadlaothree;

  const QRY_TO_EXEC = `UPDATE staff_register SET ? WHERE id = ?`;

  function syncStaffLedgerAfterUpdate(err, results) {
    if (err) { callback(err, results); return; }
    dbutil.execupdateQuery(sqldb, `SELECT ledger_id FROM staff_register WHERE id = ?`, [data.id], cntxtDtls, function (selErr, selRows) {
      var existingLedgerId = (!selErr && selRows && selRows[0]) ? selRows[0].ledger_id : null;
      var disambiguator = data.idNumber || ("#" + data.id);
      if (existingLedgerId) {
        module.exports.renamePersonLedger(existingLedgerId, data.fullName, disambiguator, function (renameErr) {
          if (renameErr) console.error("[renamePersonLedger] failed for staff " + data.id + ":", renameErr.message);
          callback(err, results);
        });
      } else {
        module.exports.ensurePersonLedger("Staff", data.fullName, disambiguator, data.entryby, function (ledgerErr, ledgerId) {
          if (ledgerErr) {
            console.error("[ensurePersonLedger] backfill failed for staff " + data.id + ":", ledgerErr.message);
            callback(err, results);
            return;
          }
          dbutil.execupdateQuery(sqldb, `UPDATE staff_register SET ledger_id = ? WHERE id = ?`, [ledgerId, data.id], cntxtDtls, function () {
            callback(err, results);
          });
        });
      }
    });
  }

  if (callback && typeof callback === "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      [dta, data.id],
      cntxtDtls,
      syncStaffLedgerAfterUpdate
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.Duplicatechecksubchildtwomainmastermdlbalancesheet = function (
  data,
  callback
) {
  var cntxtDtls = "in Duplicatechecksubchildtwomainmastermdlbalancesheet";
  //console.log()data, 10438);
  var QRY_TO_EXEC = `select * from mainmasterssubchildtwo where d_in=0 and temple_name='${data.name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.AddledgersingleinbalancesheetMdl = function (data, callback) {
  var cntxtDtls = "in AddledgersingleinbalancesheetMdl";
  //console.log()data, 10451);

  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  const ledger = data.firstLedgerEntry; // Extract from firstLedgerEntry
  var dta = {
    temple_name: data.name,
    district_id: ledger.district_id,
    staticname: ledger.staticname || data.key, // If `staticname` is missing, fallback to `key`
    mandal_id: ledger.mandal_id,
    mandal_name: ledger.mandal_name,
    entry_by: ledger.entry_by,
    child: ledger.child,
    village_id: ledger.village_id,
    i_ts: date,
    subchildtwo: ledger.subchildtwo,
    //  subchildtwo: ledger.subchildtwo,
    subchildtwo_id: ledger.subchildtwo_id,
  };

  var QRY_TO_EXEC = `INSERT INTO mainmasterssubchildtwo SET ?`;
  // executeSQL(QRY_TO_EXEC, dta, callback);
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.Duplicatechecksubchildtwomainmastermdlequlilties = function (
  data,
  callback
) {
  var cntxtDtls = "in Duplicatechecksubchildtwomainmastermdlequlilties";
  //console.log()data, 10438);
  var QRY_TO_EXEC = `select * from mainmasterssubchildtwo where d_in=0 and temple_name='${data.name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.equilitiessingleinbalancesheetMdl = function (data, callback) {
  var cntxtDtls = "in equilitiessingleinbalancesheetMdl";
  //console.log()data, 10451);

  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  const ledger = data.firstLedgerEntry; // Extract from firstLedgerEntry
  var dta = {
    temple_name: data.name,
    district_id: ledger.district_id,
    staticname: ledger.staticname || data.key, // If `staticname` is missing, fallback to `key`
    mandal_id: ledger.mandal_id,
    mandal_name: ledger.mandal_name,
    entry_by: ledger.entry_by,
    child: ledger.child,
    village_id: ledger.village_id,
    i_ts: date,
    subchildtwo: ledger.subchildtwo,
    //  subchildtwo: ledger.subchildtwo,
    subchildtwo_id: ledger.subchildtwo_id,
  };

  var QRY_TO_EXEC = `INSERT INTO mainmasterssubchildtwo SET ?`;
  // executeSQL(QRY_TO_EXEC, dta, callback);
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

///profit and loss code starts
exports.Duplicatechecksubchildtwomainmastermdlprofitandloss = function (
  data,
  callback
) {
  var cntxtDtls = "in Duplicatechecksubchildtwomainmastermdlprofitandloss";
  //console.log()data, 10438);
  var QRY_TO_EXEC = `select * from mainmasterssubchildtwo where d_in=0 and temple_name='${data.name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.AddledgersingleinprofitandlossMdl = function (data, callback) {
  var cntxtDtls = "in AddledgersingleinprofitandlossMdl";
  //console.log()data, 10451);

  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  const ledger = data.firstLedgerEntry; // Extract from firstLedgerEntry
  var dta = {
    temple_name: data.name,
    district_id: ledger.district_id,
    staticname: ledger.staticname || data.key, // If `staticname` is missing, fallback to `key`
    mandal_id: ledger.mandal_id,
    mandal_name: ledger.mandal_name,
    entry_by: ledger.entry_by,
    child: ledger.child,
    village_id: ledger.village_id,
    i_ts: date,
    subchildtwo: ledger.subchildtwo,
    //  subchildtwo: ledger.subchildtwo,
    subchildtwo_id: ledger.subchildtwo_id,
  };

  var QRY_TO_EXEC = `INSERT INTO mainmasterssubchildtwo SET ?`;
  // executeSQL(QRY_TO_EXEC, dta, callback);
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.Duplicatechecksubchildtwomainmastermdlexpenses = function (
  data,
  callback
) {
  var cntxtDtls = "in Duplicatechecksubchildtwomainmastermdlexpenses";
  var QRY_TO_EXEC = `select * from mainmasterssubchildtwo where d_in=0 and temple_name='${data.name}'`;
  if (callback && typeof callback == "function") {
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.incomesingleinprofitandlossMdl = function (data, callback) {
  var cntxtDtls = "in incomesingleinprofitandlossMdl";
  //console.log()data, 10451);

  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  const ledger = data.firstLedgerEntry; // Extract from firstLedgerEntry
  var dta = {
    temple_name: data.name,
    district_id: ledger.district_id,
    staticname: ledger.staticname || data.key, // If `staticname` is missing, fallback to `key`
    mandal_id: ledger.mandal_id,
    mandal_name: ledger.mandal_name,
    entry_by: ledger.entry_by,
    child: ledger.child,
    village_id: ledger.village_id,
    i_ts: date,
    subchildtwo: ledger.subchildtwo,
    //  subchildtwo: ledger.subchildtwo,
    subchildtwo_id: ledger.subchildtwo_id,
  };

  var QRY_TO_EXEC = `INSERT INTO mainmasterssubchildtwo SET ?`;
  // executeSQL(QRY_TO_EXEC, dta, callback);
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.editfueltargetMdl = function (data, callback) {
  var cntxtDtls = "in editfueltargetMdl";
  var QRY_TO_EXEC = `update  fuel_target_t set service_number='${data.serviceNumber}',target='${data.targetFuel}' where id='${data.id}';`;
  //console.log()QRY_TO_EXEC);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      data,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, data);
};

exports.addmastergroupdataMdl = function (data, callback) {
  var cntxtDtls = "in addmastergroupdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  var dta = {
    district_id: data.district_id,
    staticentry: data.staticentry,
    mandal_name: data.mandal_name,
    i_ts: date,
  };

  // Step 1: Check if mandal_name already exists for the given district_id
  var CHECK_QUERY = `SELECT COUNT(*) AS count FROM mainmastersgroup WHERE mandal_name = '${data.mandal_name}'`;

  dbutil.sqlinjection(
    sqldb,
    CHECK_QUERY,
    [data.mandal_name, data.district_id],
    cntxtDtls,
    function (err, results) {
      if (err) {
        return callback(err, null);
      }

      if (results && results[0].count > 0) {
        // ? Mandal already exists ï¿½ throw as error
        const existsError = new Error("Village already exists");
        existsError.code = "Group Already Exists";
        return callback(existsError, null);
      } else {
        // ? Mandal doesn't exist ï¿½ proceed with insert
        var QRY_TO_EXEC = `INSERT INTO mainmastersgroup SET ?`;

        dbutil.sqlinjection(
          sqldb,
          QRY_TO_EXEC,
          dta,
          cntxtDtls,
          function (err2, insertResults) {
            if (err2) {
              return callback(err2, null);
            }
            return callback(null, {
              message: "Inserted successfully",
              inserted: true,
              result: insertResults,
            });
          }
        );
      }
    }
  );
};

exports.addsubgroupdataMdl = function (data, callback) {
  const cntxtDtls = "in addsubgroupdataMdl";
  const date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  const insertData = {
    created_at: date,
    district_id: data.district_id,
    mandal_id: data.mandal_id,
    staticentry: data.staticentry,
    village_name: data.village_name,
    i_ts: date,
  };

  // Step 1: Query to check if village already exists
  const CHECK_QUERY = `
        SELECT COUNT(*) AS count 
        FROM mainmasterssubgroup 
        WHERE village_name = '${data.village_name}'
    `;

  const checkParams = [data.village_name, data.mandal_id, data.district_id];

  dbutil.sqlinjection(
    sqldb,
    CHECK_QUERY,
    checkParams,
    cntxtDtls,
    function (err, results) {
      if (err) {
        return callback(
          {
            code: "Group Already Exists",
            message: "Database error during village check",
            error: err,
          },
          null
        );
      }

      if (results && results[0].count > 0) {
        // ? Mandal already exists ï¿½ throw as error
        const existsError = new Error("Village already exists");
        existsError.code = "Group Already Exists";
        return callback(existsError, null);
      }

      // Step 2: Village doesn't exist, proceed to insert
      const INSERT_QUERY = `INSERT INTO mainmasterssubgroup SET ?`;

      dbutil.sqlinjection(
        sqldb,
        INSERT_QUERY,
        insertData,
        cntxtDtls,
        function (insertErr, insertResult) {
          if (insertErr) {
            return callback(
              {
                code: "DB_ERROR",
                message: "Error inserting village",
                error: insertErr,
              },
              null
            );
          }

          return callback(null, {
            code: "SUCCESS",
            message: "Village inserted successfully",
            result: insertResult,
          });
        }
      );
    }
  );
};

exports.addchilddataMdl = function (data, callback) {
  var cntxtDtls = "in addchilddataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  var dta = {
    parent_subgroup_id: data.parent_subgroup_id,
    self_parent_id: data.self_parent_id,
    temple_name: data.temple_name,
    level_depth: data.level_depth,
    has_ledgers: data.has_ledgers,
    can_add_subgroups: data.can_add_subgroups,
    created_at: date,
    district_id: data.district_id,
    mandal_id: data.mandal_id,
    staticentry: data.staticentry,
    i_ts: date,
    entry_by: data.user_id,
    mandal_name: data.mandal_name,
    child: data.village_name,
    village_id: data.village_id,
  };

  // Step 1: Check if village_name (child) already exists in this mandal/district
  var CHECK_QUERY = `
        SELECT COUNT(*) AS count 
        FROM mainmasterssubchild 
        WHERE temple_name = '${data.temple_name}' 
    `;
  console.log(CHECK_QUERY);
  dbutil.sqlinjection(
    sqldb,
    CHECK_QUERY,
    [data.village_name, data.district_id, data.mandal_id],
    cntxtDtls,
    function (err, results) {
      if (err) {
        return callback(err, null);
      }
      if (results && results[0].count > 0) {
        // ? Village already exists ï¿½ throw error
        const existsError = new Error(
          "Village already exists under this mandal/district"
        );
        existsError.code = "Already Group Exists";
        return callback(existsError, null);
      } else {
        // ? Insert the new child (village)
        var QRY_TO_EXEC = `INSERT INTO mainmasterssubchild SET ?`;

        if (callback && typeof callback == "function") {
          dbutil.sqlinjection(
            sqldb,
            QRY_TO_EXEC,
            dta,
            cntxtDtls,
            function (err, results) {
              callback(err, results);
              return;
            }
          );
        } else {
          return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
        }
      }
    }
  );
};

exports.addInfiniteGroupMdl = function (data, callback) {
  var cntxtDtls = "in addInfiniteGroupMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    parent_subgroup_id: data.parent_subgroup_id,
    self_parent_id: data.self_parent_id,
    temple_name: data.temple_name,
    level_depth: data.level_depth,
    has_ledgers: data.has_ledgers,
    can_add_subgroups: data.can_add_subgroups,
    created_at: date,
    district_id: data.district_id,
    mandal_id: data.mandal_id,
    staticentry: data.staticentry,
    i_ts: date,
    entry_by: data.user_id,
    mandal_name: data.mandal_name,
    child: data.village_name,
    village_id: data.village_id,
  };

  var QRY_TO_EXEC = `INSERT INTO mainmasterssubchild SET ?`;
  // executeSQL(QRY_TO_EXEC, dta, callback);
  if (callback && typeof callback == "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  } else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addledgerdataMdl = function (data, callback) {
  var cntxtDtls = "in addledgerdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");

  var dta = {
    parent_subgroup_id: data.parent_subgroup_id,
    parent_subchild_id: data.parent_subchild_id,
    ledger_type: "inherited",
    created_at: date,
    district_id: data.district_id,
    staticname: data.staticname,
    mandal_id: data.mandal_id,
    mandal_name: data.mandal_name,
    village_id: data.village_id,
    temple_name: data.temple_name,
    entry_by: data.user_id,
    child: data.child,
    i_ts: date,
    subchildtwo: data.subchildtwo,
    subchildtwo_id: data.parent_subchild_id,
    parent_grp_level: data.parent_level,
  };

  // Check if temple_name exists
  var CHECK_EXISTS_QRY = `SELECT 1 FROM mainmasterssubchildtwo WHERE temple_name = ? and d_in=0 LIMIT 1 `;

  dbutil.sqlinjection(
    sqldb,
    CHECK_EXISTS_QRY,
    [data.temple_name],
    cntxtDtls,
    function (checkErr, checkRes) {
      if (checkErr) {
        callback(checkErr, null);
        return;
      }

      if (checkRes && checkRes.length > 0) {
        // Temple already exists ï¿½ throw error
        const existsError = new Error(
          "Temple name already exists. Cannot insert duplicate."
        );
        existsError.code = "DUPLICATE_TEMPLE";
        callback(existsError, null);
        return;
      }

      // Proceed with insert
      var INSERT_QRY = `INSERT INTO mainmasterssubchildtwo SET ?`;

      dbutil.sqlinjection(
        sqldb,
        INSERT_QRY,
        dta,
        cntxtDtls,
        function (insertErr, insertRes) {
          callback(insertErr, insertRes);
        }
      );
    }
  );
};

// ── Auto-ledger creation for Staff / Driver / Helper registration ────────────
// Keeps the balance sheet in sync with the Staff Register module: every person
// added there gets a matching ledger under EQUITIES AND LIABILITIES > 3) CURRENT
// LIABILITIES > Payables > <personLabel>, so nobody has to add it by hand on the
// Ledger master page afterward. personLabel is one of 'Staff' | 'Drivers' |
// 'Helpers' — subchild containers living under the fixed "Payables" subgroup
// (id=5). Drivers are never split by how they are paid: there is one "Drivers"
// container, one "Helpers", one "Staff".
//
// groupConfig lets ensurePersonLedger also target other groups (e.g. Receivables,
// id=3, for Van hirers via ensureHirerLedger below) — defaults to Payables so
// every existing caller (Staff/Driver/Helper) is unaffected.
var PAYABLES_GROUP_CONFIG = {
  parentSubgroupId: 5, districtId: "2", staticname: "EQUITIES AND LIABILITIES",
  mandalId: "5", mandalName: "3) CURRENT LIABILITIES", childLabel: "Payables",
};

function insertPersonLedgerRow(parentSubchildId, personLabel, name, userId, groupConfig, cntxtDtls, callback) {
  var g = groupConfig || PAYABLES_GROUP_CONFIG;
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  var dta = {
    parent_subgroup_id: g.parentSubgroupId,
    parent_subchild_id: parentSubchildId,
    ledger_type: "inherited",
    created_at: date,
    district_id: g.districtId,
    staticname: g.staticname,
    mandal_id: g.mandalId,
    mandal_name: g.mandalName,
    village_id: g.parentSubgroupId,
    temple_name: name,
    entry_by: userId,
    child: g.childLabel,
    i_ts: date,
    subchildtwo: personLabel,
    subchildtwo_id: parentSubchildId,
    parent_grp_level: 4,
  };
  dbutil.execupdateQuery(sqldb, `INSERT INTO mainmasterssubchildtwo SET ?`, dta, cntxtDtls, function (err, result) {
    if (err) return callback(err, null);
    callback(null, result.insertId);
  });
}

exports.ensurePersonLedger = function (personLabel, fullName, disambiguator, userId, callback, groupConfig) {
  var cntxtDtls = "in ensurePersonLedger";
  var g = groupConfig || PAYABLES_GROUP_CONFIG;
  var name = String(fullName || "").trim();
  if (!name) return callback(null, null);

  dbutil.execupdateQuery(
    sqldb,
    `SELECT id FROM mainmasterssubchild WHERE temple_name = ? AND parent_subgroup_id = ? AND d_in = 0 LIMIT 1`,
    [personLabel, g.parentSubgroupId],
    cntxtDtls,
    function (err, rows) {
      if (err) return callback(err, null);
      if (!rows || !rows.length) {
        return callback(new Error(`No "${personLabel}" ledger container found under ${g.childLabel}`), null);
      }
      var parentSubchildId = rows[0].id;

      dbutil.execupdateQuery(
        sqldb,
        `SELECT 1 FROM mainmasterssubchildtwo WHERE temple_name = ? AND d_in = 0 LIMIT 1`,
        [name],
        cntxtDtls,
        function (dupErr, dupRows) {
          if (dupErr) return callback(dupErr, null);
          if (!dupRows || !dupRows.length) {
            return insertPersonLedgerRow(parentSubchildId, personLabel, name, userId, g, cntxtDtls, callback);
          }
          // Name collision — disambiguate once using the person's own id number
          // (e.g. "D0008") rather than silently failing to create the ledger.
          var altName = disambiguator ? `${name} (${disambiguator})` : null;
          if (!altName) return callback(new Error("DUPLICATE_LEDGER_NAME"), null);
          dbutil.execupdateQuery(
            sqldb,
            `SELECT 1 FROM mainmasterssubchildtwo WHERE temple_name = ? AND d_in = 0 LIMIT 1`,
            [altName],
            cntxtDtls,
            function (dupErr2, dupRows2) {
              if (dupErr2) return callback(dupErr2, null);
              if (dupRows2 && dupRows2.length) {
                return callback(new Error("DUPLICATE_LEDGER_NAME"), null);
              }
              return insertPersonLedgerRow(parentSubchildId, personLabel, altName, userId, g, cntxtDtls, callback);
            }
          );
        }
      );
    }
  );
};

// Van hirer ledger — same idea as ensurePersonLedger, but lives under Receivables
// (Assets > Current Assets > Receivables > Hirers, subgroup id=3) since the money
// is owed TO the company rather than the other way round, and dedupes by phone
// number (not name) so a repeat customer whose name is typed slightly differently
// on a later booking still reuses their existing ledger instead of forking a new one.
var RECEIVABLES_HIRERS_CONFIG = {
  parentSubgroupId: 3, districtId: "1", staticname: "ASSETS",
  mandalId: "2", mandalName: "2) CURRENT ASSETS", childLabel: "b) Receivables",
};

exports.ensureHirerLedger = function (fullName, phone, userId, callback) {
  var cntxtDtls = "in ensureHirerLedger";
  var name = String(fullName || "").trim();
  var phoneNum = String(phone || "").trim();
  if (!name) return callback(null, null);

  dbutil.execupdateQuery(
    sqldb,
    `SELECT id FROM mainmasterssubchild WHERE temple_name = 'Hirers' AND parent_subgroup_id = 3 AND d_in = 0 LIMIT 1`,
    [],
    cntxtDtls,
    function (err, rows) {
      if (err) return callback(err, null);
      if (!rows || !rows.length) {
        return callback(new Error('No "Hirers" ledger container found under Receivables'), null);
      }
      var parentSubchildId = rows[0].id;

      var lookupByPhone = function (next) {
        if (!phoneNum) return next(null, null);
        dbutil.execupdateQuery(
          sqldb,
          `SELECT id FROM mainmasterssubchildtwo WHERE phone_number = ? AND parent_subgroup_id = 3 AND d_in = 0 LIMIT 1`,
          [phoneNum],
          cntxtDtls,
          function (err, rows) {
            if (err) return next(err, null);
            next(null, rows && rows.length ? rows[0].id : null);
          }
        );
      };

      lookupByPhone(function (err, existingId) {
        if (err) return callback(err, null);
        if (existingId) return callback(null, existingId);

        // No existing ledger for this phone — insert a new one, disambiguating the
        // display name on a rare temple_name collision (e.g. two different hirers
        // who happen to share a name but not a phone number).
        dbutil.execupdateQuery(
          sqldb,
          `SELECT 1 FROM mainmasterssubchildtwo WHERE temple_name = ? AND d_in = 0 LIMIT 1`,
          [name],
          cntxtDtls,
          function (dupErr, dupRows) {
            if (dupErr) return callback(dupErr, null);
            var finalName = (dupRows && dupRows.length && phoneNum) ? `${name} (${phoneNum})` : name;
            var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
            var g = RECEIVABLES_HIRERS_CONFIG;
            var dta = {
              parent_subgroup_id: g.parentSubgroupId,
              parent_subchild_id: parentSubchildId,
              ledger_type: "inherited",
              created_at: date,
              district_id: g.districtId,
              staticname: g.staticname,
              mandal_id: g.mandalId,
              mandal_name: g.mandalName,
              village_id: g.parentSubgroupId,
              temple_name: finalName,
              entry_by: userId,
              child: g.childLabel,
              i_ts: date,
              subchildtwo: "Hirers",
              subchildtwo_id: parentSubchildId,
              parent_grp_level: 4,
              phone_number: phoneNum || null,
            };
            dbutil.execupdateQuery(sqldb, `INSERT INTO mainmasterssubchildtwo SET ?`, dta, cntxtDtls, function (err, result) {
              if (err) return callback(err, null);
              callback(null, result.insertId);
            });
          }
        );
      });
    }
  );
};

exports.renamePersonLedger = function (ledgerId, newFullName, disambiguator, callback) {
  var cntxtDtls = "in renamePersonLedger";
  var name = String(newFullName || "").trim();
  if (!ledgerId || !name) return callback(null, null);

  dbutil.execupdateQuery(
    sqldb,
    `SELECT 1 FROM mainmasterssubchildtwo WHERE temple_name = ? AND d_in = 0 AND id != ? LIMIT 1`,
    [name, ledgerId],
    cntxtDtls,
    function (dupErr, dupRows) {
      if (dupErr) return callback(dupErr, null);
      var finalize = function (finalName) {
        dbutil.execupdateQuery(
          sqldb,
          `UPDATE mainmasterssubchildtwo SET temple_name = ? WHERE id = ?`,
          [finalName, ledgerId],
          cntxtDtls,
          function (err, result) {
            callback(err, err ? null : result);
          }
        );
      };
      if (!dupRows || !dupRows.length) return finalize(name);

      var altName = disambiguator ? `${name} (${disambiguator})` : null;
      if (!altName) return callback(new Error("DUPLICATE_LEDGER_NAME"), null);
      dbutil.execupdateQuery(
        sqldb,
        `SELECT 1 FROM mainmasterssubchildtwo WHERE temple_name = ? AND d_in = 0 AND id != ? LIMIT 1`,
        [altName, ledgerId],
        cntxtDtls,
        function (dupErr2, dupRows2) {
          if (dupErr2) return callback(dupErr2, null);
          if (dupRows2 && dupRows2.length) return callback(new Error("DUPLICATE_LEDGER_NAME"), null);
          finalize(altName);
        }
      );
    }
  );
};

exports.updateledgerflagMdl = function (data, callback) {
  var cntxtDtls = "in updateledgerflagMdl";
  var QRY_TO_EXEC = ``;
  if (data.updateledgerflagMdl == null) {
    QRY_TO_EXEC = `UPDATE mainmasterssubgroup SET has_direct_ledgers = 1, can_add_subgroups = 0  WHERE village_name='${data.village_name}';
        UPDATE mainmasterssubchild SET can_add_subgroups = '0' WHERE mainmasterssubchild.parent_subgroup_id = '${data.parent_subgroup_id}';
        `;
  }
  var m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        console.log(err);
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updateledgerflagMdl1 = function (data, callback) {
  var cntxtDtls = "in updateledgerflagMdl1";
  // var QRY_TO_EXEC = `select * from mainmasterssubchild where parent_subgroup_id = '${data.parent_subgroup_id}' and level_depth > '${data.parent_level}' `;

  var QRY_TO_EXEC = `update mainmasterssubchild set can_add_subgroups = '0' where parent_subgroup_id = '${data.parent_subgroup_id}' and level_depth > '${data.parent_level}' `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updateledgerflagMdl2 = function (data, callback) {
  var cntxtDtls = "in updateledgerflagMdl1";

  var QRY_TO_EXEC = ``;

  if (data.parent_level == 1) {
    console.log("Level 2 ledger Adding ");
    QRY_TO_EXEC = `
        update mainmastersadd set can_add_subgroups = '0', has_direct_ledgers ='1' where id = '${data.district_id}';
        update mainmastersgroup set can_add_subgroups = '0' where district_id = '${data.district_id}';
        update mainmasterssubgroup set can_add_subgroups = '0' where district_id = '${data.district_id}';
        update mainmasterssubchild set can_add_subgroups = '0' where district_id = '${data.district_id}';
        `;
  } else if (data.parent_level == 2) {
    console.log("Level 2 ledger Adding ");
    QRY_TO_EXEC = `
        update mainmastersgroup set can_add_subgroups = '0', has_direct_ledgers ='1' where district_id = '${data.district_id}' and id = '${data.mandal_id}';
        update mainmasterssubgroup set can_add_subgroups = '0' where district_id = '${data.district_id}' and mandal_id = '${data.mandal_id}';
        update mainmasterssubchild set can_add_subgroups = '0' where district_id = '${data.district_id}' and mandal_id = '${data.mandal_id}';
        `;
  }

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        // console.log(err)
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updateGroupNameMdl = function (data, callback) {
  var cntxtDtls = "in updateGroupNameMdl";
  var QRY_TO_EXEC = ``;

  if (data.level == 1) {
    QRY_TO_EXEC = `update mainmastersadd set districtnm='${data.editname}' where id = '${data.district_id}'`;
  } else if (data.level == 2) {
    QRY_TO_EXEC = `update mainmastersgroup set mandal_name='${data.editname}' where id = '${data.mandal_id}' and district_id = '${data.district_id}'`;
  } else if (data.level == 3) {
    QRY_TO_EXEC = `update mainmasterssubgroup set village_name='${data.editname}' where id = '${data.village_id}' and district_id = '${data.district_id}' and mandal_id = '${data.mandal_id}'`;
  } else if (data.level >= 4) {
    QRY_TO_EXEC = `update mainmasterssubchild set temple_name='${data.editname}' where village_id = '${data.village_id}' and district_id = '${data.district_id}' and mandal_id = '${data.mandal_id}' and id='${data.id}'`;
  }

  var m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        console.log(err);
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deleteGroupMdl = function (data, callback) {
  var cntxtDtls = "in deleteGroupMdl";
  var queries = [];

  // Cascade soft-delete: children → subgroups → group (deepest first)
  if (data.level == 2) {
    // Delete all ledgers, children, and subgroups under this group, then the group itself
    queries = [
      `UPDATE mainmasterssubchildtwo SET d_in=1 WHERE mandal_id='${data.id}'`,
      `UPDATE mainmasterssubchild SET d_in=1 WHERE mandal_id='${data.id}'`,
      `UPDATE mainmasterssubgroup SET d_in=1 WHERE mandal_id='${data.id}'`,
      `UPDATE mainmastersgroup SET d_in=1 WHERE id='${data.id}'`
    ];
  } else if (data.level == 3) {
    // Delete all ledgers and children under this subgroup, then the subgroup itself
    queries = [
      `UPDATE mainmasterssubchildtwo SET d_in=1 WHERE parent_subgroup_id='${data.id}'`,
      `UPDATE mainmasterssubchild SET d_in=1 WHERE parent_subgroup_id='${data.id}'`,
      `UPDATE mainmasterssubgroup SET d_in=1 WHERE id='${data.id}'`
    ];
  } else if (data.level >= 4) {
    // Delete all ledgers under this child, then the child itself
    queries = [
      `UPDATE mainmasterssubchildtwo SET d_in=1 WHERE parent_subchild_id='${data.id}'`,
      `UPDATE mainmasterssubchild SET d_in=1 WHERE id='${data.id}'`
    ];
  } else if (data.level == 1) {
    queries = [
      `UPDATE mainmastersadd SET d_in=1 WHERE id='${data.district_id}'`
    ];
  }

  if (queries.length === 0) {
    if (callback && typeof callback === 'function') callback(null, { affectedRows: 0 });
    return;
  }

  function runNext(index) {
    if (index >= queries.length) {
      if (callback && typeof callback === 'function') callback(null, { affectedRows: 1 });
      return;
    }
    dbutil.execupdateQuery(sqldb, queries[index], [], cntxtDtls, function (err, results) {
      if (err) {
        console.log(err);
        if (callback && typeof callback === 'function') callback(err, null);
        return;
      }
      runNext(index + 1);
    });
  }

  runNext(0);
};

exports.updateLedgerNameMdl = function (data, callback) {
  var cntxtDtls = "in updateLedgerNameMdl";
  var QRY_TO_EXEC = `update mainmasterssubchildtwo set temple_name="${data.temple_name}" where id='${data.id}'`;

  // console.log(QRY_TO_EXEC,7373)
  var m = [];
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        console.log(err);
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.moveLedgerMdl = function (data, callback) {
  var cntxtDtls = "in moveLedgerMdl";
  const nullOrVal = (v) => (v !== null && v !== undefined && v !== '') ? `'${v}'` : 'NULL';
  var QRY_TO_EXEC = `UPDATE mainmasterssubchildtwo SET
    district_id='${data.district_id}',
    staticname='${data.staticname ?? ''}',
    mandal_id=${nullOrVal(data.mandal_id)},
    mandal_name='${data.mandal_name ?? ''}',
    village_id=${nullOrVal(data.village_id)},
    parent_subgroup_id=${nullOrVal(data.parent_subgroup_id)},
    child='${data.child ?? ''}',
    parent_subchild_id=${nullOrVal(data.parent_subchild_id)},
    subchildtwo_id=${nullOrVal(data.parent_subchild_id)},
    subchildtwo='${data.subchildtwo ?? ''}',
    parent_grp_level=${data.parent_grp_level}
    WHERE id='${data.id}'`;
  var m = [];
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, results) {
      callback(err, results);
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.deleteLedgerMdl = function (data, callback) {
  var cntxtDtls = "in deleteLedgerMdl";
  var QRY_TO_EXEC = `update mainmasterssubchildtwo set d_in='1' where id='${data.id}'`;
  var m = [];
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        console.log(err);
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.updateGroupFlagsMdl = function (data, callback) {
  var cntxtDtls = "in updateGroupFlagsMdl";
  // Updates has_ledgers and can_add_subgroups on a group node (mainmasterssubchild)
  var QRY_TO_EXEC = `UPDATE mainmasterssubchild SET has_ledgers=${data.has_ledgers ?? 1}, can_add_subgroups=${data.can_add_subgroups ?? 0} WHERE id='${data.parent_id}'`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, function (err, results) {
    callback(err, results);
  });
};

exports.getRefDetailsMdl = function (data, callback) {
  var cntxtDtls = "in getRefDetailsMdl";

  // console.log(data, "Data received for fetching reference details");

  // Dynamic table name and conditions based on source_table
  let tableName = data.source_table;
  let statusCondition = "";
  let parentJoin = "";
  let parentFields = "";

  console.log(tableName);

  switch (tableName) {
    case "expensive_details":
      statusCondition = `d_in='0' AND admin_status='1'`;
      // No parent join needed for expensive_details
      parentJoin = "";
      parentFields = "";
      break;
    case "mainvoucher_subt":
      statusCondition = "d_in='0' AND t.status='1'";
      parentJoin = "LEFT JOIN mainvoucher_t p ON t.c_number = p.c_number AND p.d_in = 0";
      parentFields = `, p.id as parent_id,
                           p.voucherdate as parent_date,
                           p.vouchertype as parent_vouchertype,
                           p.description as parent_description,
                           p.valueDate as parent_valueDate,
                           p.vehicleNo as parent_vehicleNo,
                           p.name as parent_name`;
      break;
    case "fuelentry_subt":
      statusCondition = `d_in='0' AND t.admin_status='1'`;
      parentJoin = "LEFT JOIN fuel_entry p ON  t.c_number = p.c_number";
      parentFields = `, p.id as parent_id,
                           p.date as parent_date,
                           p.vehicle_number as parent_vehicle,
                           p.quantity_filled as parent_quantity,
                           p.price_per_liter as parent_price_per_liter,
                           p.driver1 as parent_driver1,
                           p.driver2 as parent_driver2,
                           p.service_number as parent_service,
                           p.avg_kmpl as parent_kmpl,
                           p.total_bill as parent_total_bill`;
      break;
    case "laundrybill_subt":
      statusCondition = "d_in='0' AND t.admin_status='1'";
      parentJoin = "LEFT JOIN laundrybill_maint p ON  t.c_number = p.c_number";
      parentFields = `, p.id as parent_id,
                           p.voucherdate as parent_date,
                           p.totalamount as parent_total_amount`;
      break;
    case "jobsheet_subt":
      statusCondition = "d_in='0' AND t.admin_status='1'";
      parentJoin = "LEFT JOIN vehicle_jobs p ON t.c_number = p.job_card_number AND COALESCE(p.d_in, 0) = 0";
      parentFields = `, p.id as parent_id,
                           t.voucherdate as parent_date,
                           'Job Sheet' as parent_vouchertype,
                           p.vehicle_number as parent_vehicleNo,
                           p.approval_remarks as parent_description`;
      break;
    default:
      return callback(new Error("Invalid source table"));
  }

  const QRY_TO_EXEC = `
        -- Get all entries for this c_number from ONLY the specific source table with ledger and parent details
        SELECT t.*, 
               '${tableName}' as source_table,
               m.id as master_id,
               m.temple_name as ledger_name,
               m.staticname as ledger_static_name,
               m.mandal_name as ledger_mandal_name,
               m.subchildtwo as ledger_subchild_name${parentFields}
        FROM ${tableName} t
        LEFT JOIN mainmasterssubchildtwo m ON t.ledger_id = m.id AND m.d_in = '0'
        ${parentJoin}
        WHERE t.c_number = '${data.c_number}' AND t.${statusCondition} and t.d_in=0
        ORDER BY t.i_ts;
    `;

  console.log(QRY_TO_EXEC); //
  const handleResults = (err, results) => {
    if (err) return callback(err);

    // Deduplicate by sub-row id (parent JOIN can multiply rows if mainvoucher_t
    // has more than one row per c_number)
    const seen = new Set();
    const allEntries = (results || []).filter(row => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });

    // Primary data is the first entry
    const primaryData = allEntries[0] || null;

    // console.log(`Found ${allEntries.length} entries from table: ${tableName} for c_number: ${data.c_number}`);

    callback(null, {
      success: true,
      source_table: tableName,
      primary_data: primaryData,
      all_entries: allEntries,
      c_number: data.c_number,
      entry_count: allEntries.length,
    });
  };

  if (callback && typeof callback === "function") {
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, handleResults);
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

//     var cntxtDtls = "in getRefDetailsMdl";

//     console.log(data, "Data received for fetching reference details");

//     // Dynamic table name and conditions based on source_table
//     let tableName = data.source_table;
//     let statusCondition = '';

//     switch (tableName) {
//         case 'expensive_details':
//             statusCondition = "d_in='0' AND admin_status='1'";
//             break;
//         case 'mainvoucher_subt':
//             statusCondition = "d_in='0' AND status='1'";
//             break;
//         case 'fuelentry_subt':
//             statusCondition = "d_in='0' AND admin_status='1'";
//             break;
//         case 'laundrybill_subt':
//             statusCondition = "d_in='0' AND admin_status='1'";
//             break;
//         default:
//             return callback(new Error('Invalid source table'));
//     }

//     const QRY_TO_EXEC = `
//         -- Get all entries for this c_number from ONLY the specific source table
//         SELECT *, '${tableName}' as source_table
//         FROM ${tableName}
//         WHERE c_number = '${data.c_number}' AND ${statusCondition}
//         ORDER BY i_ts;
//     `;

//     console.log(QRY_TO_EXEC);

//     const handleResults = (err, results) => {
//         if (err) return callback(err);

//         // All entries from the specific table only
//         const allEntries = results || [];

//         // Primary data is the first entry
//         const primaryData = allEntries[0] || null;

//         console.log(`Found ${allEntries.length} entries from table: ${tableName} for c_number: ${data.c_number}`);

//         callback(null, {
//             success: true,
//             source_table: tableName,
//             primary_data: primaryData,
//             all_entries: allEntries,
//             c_number: data.c_number,
//             entry_count: allEntries.length
//         });
//     };

//     if (callback && typeof callback === "function") {
//         dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, handleResults);
//     } else {
//         return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
//     }
// };

exports.getalldrivers = function (callback) {
  const cntxtDtls = "in getalldrivers model";

  // SELECT * so every captured field (bank/DL/transport details, document
  // image URLs, etc.) reaches the frontend, matching gethelperMdl's Staff
  // and Helper queries — this used to be a hand-picked 9-column list that
  // silently dropped everything else, including all document images.
  //
  // dl_dob is the one native DATE column on this table (everything else
  // date-shaped is varchar); re-select it as plain 'YYYY-MM-DD' so it never
  // comes back as a JS Date object — mysql2 builds that Date at local
  // midnight, and JSON-serializing it to send over the API shifts it to UTC,
  // landing on the previous day once the frontend reads the date part back
  // out. The duplicate `dl_dob` alias overrides SELECT *'s raw column,
  // same trick as updatebusnumber's reg_date re-select above.
  const QRY_TO_EXEC = `SELECT *, DATE_FORMAT(dl_dob, '%Y-%m-%d') as dl_dob FROM driver_register WHERE d_in = '0' ORDER BY id DESC`;

  if (callback && typeof callback === "function") {
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
    });
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.gettriplogscountMdl = function (data, callback) {
  var cntxtDtls = "gettriplogscountMdl";
  var QRY_TO_EXEC = `SELECT d_in, COUNT(*) AS d_in_count FROM tripexpenses_data WHERE d_in IN (1, 2) GROUP BY d_in; `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.gettripupdatedmodaldataMdl = async function (data, callback) {
  const cntxtDtls = "gettripupdatedmodaldataMdl";

  // 1?? Query main table (only where d_in = 2)
  const mainQuery = `SELECT * FROM tripexpenses_data WHERE (d_in = 2  or d_in=0)  and c_number ='${data.serviceNo}' order by id asc`;

  try {
    // Fetch main table records
    const mainResults = await dbutil.execQuery(
      sqldb,
      mainQuery,
      cntxtDtls
    );

    // If no main records, return early
    if (!mainResults || mainResults.length === 0) {
      if (callback && typeof callback === "function") {
        return callback(null, []);
      } else {
        return [];
      }
    }

    // Extract all IDs to fetch only matching details
    const ids = mainResults.map((r) => r.id);
    const idList = ids.join(","); // e.g., "1,5,9"

    // 2?? Query sub table (expensive_details) ï¿½ only matching IDs
    const subQuery = `SELECT * FROM expensive_details WHERE serial_no IN (${idList})`;
    const subResults = await dbutil.execQuery(
      sqldb,
      subQuery,
      cntxtDtls
    );

    // 3?? Group sub table by serial_no
    const detailMap = {};
    subResults.forEach((row) => {
      if (!detailMap[row.serial_no]) detailMap[row.serial_no] = [];
      detailMap[row.serial_no].push(row);
    });

    // 4?? Attach sub rows to main rows
    const finalResult = mainResults.map((main) => ({
      ...main,
      details: detailMap[main.id] || [],
    }));

    // 5?? Return via callback or promise
    if (callback && typeof callback === "function") {
      callback(null, finalResult);
    } else {
      return finalResult;
    }
  } catch (err) {
    if (callback && typeof callback === "function") {
      callback(err, null);
    } else {
      throw err;
    }
  }
};

exports.gettripupdatedlogsMdl = function (data, callback) {
  var cntxtDtls = "gettripupdatedlogsMdl";
  var QRY_TO_EXEC = `SELECT 
  te.*, 
  te.id AS inid,
  d1.nickname AS driver1_name,
  d2.nickname AS driver2_name,
  h.helper_name AS helper_name,
  s.fullName AS conductor_name,
  CASE 
    WHEN te.paid_to_type = 'driver' THEN d3.nickname
    WHEN te.paid_to_type = 'helper' THEN h2.helper_name
    WHEN te.paid_to_type = 'staff' THEN s2.fullName
    ELSE NULL
  END AS paid_to_name
FROM 
  tripexpenses_data te
LEFT JOIN driver_register d1 ON te.driver1_id = d1.id
LEFT JOIN driver_register d2 ON te.driver2_id = d2.id
LEFT JOIN helper_register h ON te.helper_id = h.id
LEFT JOIN staff_register s ON te.conductor_id = s.id
LEFT JOIN driver_register d3 ON te.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON te.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON te.paid_to_id = s2.id
WHERE 
  te.d_in = 2
GROUP BY 
  te.c_number
ORDER BY 
  te.id;
`;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.gettripdeletedlogsMdl = function (data, callback) {
  var cntxtDtls = "gettripdeletedlogsMdl";
  var QRY_TO_EXEC = `
SELECT 
  te.*,
  d1.nickname AS driver1_name,
  d2.nickname AS driver2_name,
  h.helper_name AS helper_name,
  s.fullName AS conductor_name,
  CASE 
    WHEN te.paid_to_type = 'driver' THEN d3.nickname
    WHEN te.paid_to_type = 'helper' THEN h2.helper_name
    WHEN te.paid_to_type = 'staff' THEN s2.fullName
    ELSE NULL
  END AS paid_to_name
FROM 
  tripexpenses_data te
LEFT JOIN driver_register d1 ON te.driver1_id = d1.id
LEFT JOIN driver_register d2 ON te.driver2_id = d2.id
LEFT JOIN helper_register h ON te.helper_id = h.id
LEFT JOIN staff_register s ON te.conductor_id = s.id
LEFT JOIN driver_register d3 ON te.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON te.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON te.paid_to_id = s2.id
WHERE 
  te.id IN (
    SELECT MAX(id)
    FROM tripexpenses_data
    WHERE d_in = 1
    GROUP BY c_number
  );

   `;
  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

//admin approval
exports.getadminstatuscountMdl = function (data, callback) {
  var cntxtDtls = "gettriplogscountMdl";
  var QRY_TO_EXEC = `
  SELECT 
    admin_status, 
    COUNT(*) AS status_count
  FROM tripexpenses_data
  WHERE admin_status IN (1, 2)
  GROUP BY admin_status;
`;
  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getadminapprovedMdl = function (data, callback) {
  var cntxtDtls = "getadminapprovedMdl";
  var QRY_TO_EXEC = `SELECT * FROM tripexpenses_data WHERE admin_status = 1; `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getadminrejectedMdl = function (data, callback) {
  var cntxtDtls = "getadminrejectedMdl";
  var QRY_TO_EXEC = `SELECT * FROM tripexpenses_data WHERE admin_status = 2; `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};


// The most recent trip a bus ran, so Trip Creation can prefill that bus's usual
// crew when it is picked. Deleted trips are excluded - d_in=1 is a bookkeeping
// correction (wrong date, duplicate), not a run to copy a crew from.
// Ordered by trip_date rather than id because trips can be entered for a past
// date, so the newest row is not always the last one to run; id breaks ties
// within a day. Only the crew columns are selected - this feeds a form, and
// SELECT * would drag the whole trip row across the wire for nothing.
exports.getBusLastTripMdl = function (data, callback) {
  var cntxtDtls = "getBusLastTripMdl";
  var QRY_TO_EXEC = `SELECT
  driver1_id, driver1_name, opt_driver1_id, opt_driver1_name,
  driver2_id, driver2_name, opt_driver2_id, opt_driver2_name,
  helper_id, helper_name, opt_helper_id, opt_helper_name,
  conductor_id, conductor_name
FROM
  trip_created
WHERE
  d_in = 0 AND bus_no = ?
ORDER BY
  trip_date DESC, id DESC
LIMIT 1;`;

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      [String(data.bus_no ?? '')],
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getpdfpatchdata1Mdl = function (data, callback) {
  var cntxtDtls = "getpdfpatchdata1Mdl";
  var QRY_TO_EXEC = `SELECT
  t.*,
  (SELECT GROUP_CONCAT(ms.service_no_id ORDER BY ms.id) FROM trip_merged_services ms WHERE ms.trip_id = t.id) AS merged_service_ids,
  (SELECT GROUP_CONCAT(CONCAT(sa.service_no_id, ':', COALESCE(sa.amount, '')) SEPARATOR '|') FROM trip_service_amounts sa WHERE sa.trip_id = t.id) AS service_amounts,
  (SELECT te_r.remarks FROM tripexpenses_data te_r WHERE te_r.c_number = t.c_number AND te_r.d_in = 0 ORDER BY te_r.id DESC LIMIT 1) AS expense_remarks,
  COALESCE(NULLIF(d1.nickname, ''), d1.driver_name, t.driver1_name) AS driver1_name,
  COALESCE(NULLIF(d2.nickname, ''), d2.driver_name, t.driver2_name) AS driver2_name,
  COALESCE(h.helper_name, t.helper_name) AS helper_name,
  COALESCE(s.fullName, t.conductor_name) AS conductor_name,
  CASE
    WHEN t.paid_to_type = 'driver' THEN COALESCE(NULLIF(d3.nickname, ''), d3.driver_name, t.paid_to_name)
    WHEN t.paid_to_type = 'helper' THEN COALESCE(h2.helper_name, t.paid_to_name)
    WHEN t.paid_to_type = 'staff' THEN COALESCE(s2.fullName, t.paid_to_name)
    ELSE t.paid_to_name
  END AS paid_to_name
FROM
  trip_created t
LEFT JOIN 
  driver_register d1 ON t.driver1_id = d1.id
LEFT JOIN 
  driver_register d2 ON t.driver2_id = d2.id
LEFT JOIN 
  helper_register h ON t.helper_id = h.id
LEFT JOIN 
  staff_register s ON t.conductor_id = s.id
LEFT JOIN driver_register d3 ON t.paid_to_id = d3.id
LEFT JOIN helper_register h2 ON t.paid_to_id = h2.id
LEFT JOIN staff_register s2 ON t.paid_to_id = s2.id
WHERE 
  t.bus_no = '${data.bus_no}'
  AND t.trip_date = '${data.trip_date}'
  AND t.d_in = 0;
`;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getbetadataMdl = function (data, callback) {
  var cntxtDtls = "getbetadataMdl";
  var QRY_TO_EXEC = `SELECT * FROM driverone WHERE serviceNo='${data.service_no}' `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

//payables mdls-------------------------------
exports.payablesmaindarshanticketMdl = function (callback) {
  var cntxtDtls = "in maindarshanticketMdl";
  var QRY_TO_EXEC = `SELECT c_id FROM mainvoucher_t  WHERE d_in='0' order by c_id desc limit 1 ;`;
  // console.log(QRY_TO_EXEC, 22582);
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.payablessubmitvoucherentrymaindata = function (c_number, c_id, data, callback) {
  const cntxtDtls = "in submitvoucherentrymaindata";
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const dta = {
    description: data.expensedetails.description,
    name: data.expensedetails.name,
    valueDate: data.expensedetails.valueDate,
    vehicleNo: data.expensedetails.vehicleNo,
    creditanddebitamount: data.creditanddebitamount,
    i_ts: curDate,
    vouchertype: data.expensedetails.vouchertype.voucher_type,
    voucherdate: data.expensedetails.voucherdate,
    voucher_type_id: data.expensedetails.voucher_type_id,
    staff_type: data.expensedetails.staff_type,
    staff_type_id: data.expensedetails.staff_type_id,
    c_number: c_number,
    c_id: c_id,
    entry_by: data.named,
    user_id: data.user_id,
    is_payable: 1
  };
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_t SET ?;`;
  console.log(2222222222222222)
  if (callback && typeof callback === "function") {
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      callback
    );
  } else {
    return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
  }
};

exports.payablessubmitvoucherentrysubtable = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitvoucherentrysubtable";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.creditaddrowdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};
    const row = {
      lastinsert_id: lastid,
      account_type: credit.creditaccount || null,
      amount: credit.creditamount || 0,
      child: credit.creditledger?.child || null,
      district_id: credit.creditledger?.district_id || null,
      mandal_id: credit.creditledger?.mandal_id || null,
      subchildtwo: credit.creditledger?.subchildtwo || null,
      expensives: credit.creditledger?.temple_name || null,
      village_id: credit.creditledger?.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      user_id: data.user_id,
      staticname: credit.creditledger?.staticname || null,
      mandal_name: credit.creditledger?.mandal_name || null,
      subchildtwo_id: credit.creditledger?.subchildtwo_id || null,
      description: data.expensedetails.description,
      name: data.expensedetails.name,
      staff_type: data.expensedetails.staff_type,
      staff_type_id: data.expensedetails.staff_type_id,
      valueDate: data.expensedetails.valueDate,
      vehicleNo: data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.vouchertype.voucher_type,
      voucher_type_id: data.expensedetails.voucher_type_id,
      voucherdate: data.expensedetails.voucherdate,
      parent_subgroup_id: credit.creditledger?.parent_subgroup_id,
      parent_subchild_id: credit.creditledger?.parent_subchild_id,
      parent_grp_level: credit.creditledger?.parent_grp_level,
      ledger_id: credit.creditledger?.ledger_id
    };
    // console.log(row,2948)
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);
  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_subt SET ?`;
  console.log(3333333333333333333);

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          // console.error(? Insert error at index ${i}:, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};
exports.payablessubmitvoucherentrysubtableseconddata = function (
  c_number,
  c_id,
  data,
  lastid,
  callback
) {
  const cntxtDtls = "in submitvoucherentrysubtableseconddata";
  const moment = require("moment");
  const curDate = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
  const insertRows = [];

  // 1. Validate required arrays
  if (!Array.isArray(data.patientsTstdts)) {
    console.error("? patientsTstdts is not an array");
    return callback(new Error("Invalid or missing patientsTstdts array"));
  }

  if (!Array.isArray(data.creditaddrowdts)) {
    console.error("? creditaddrowdts is not an array");
    return callback(new Error("Invalid or missing creditaddrowdts array"));
  }

  //console.log()"? patientsTstdts length:", data.patientsTstdts.length);
  //console.log()"? creditaddrowdts length:", data.creditaddrowdts.length);

  // 2. Build insertRows
  data.patientsTstdts.forEach((patient, index) => {
    const credit = data.creditaddrowdts[index] || {};
    console.log(patient, 'patient-----------------------------------------------')
    const row = {
      lastinsert_id: lastid,
      account_type: patient.debitaccount || null,
      amount: patient.d_test_amount || 0,
      child: patient.d_test_name?.child || null,
      district_id: patient.d_test_name?.district_id || null,
      mandal_id: patient.d_test_name?.mandal_id || null,
      subchildtwo: patient.d_test_name?.subchildtwo || null,
      expensives: patient.d_test_name?.temple_name || null,
      village_id: patient.d_test_name?.village_id || null,
      i_ts: curDate,
      c_number: c_number,
      c_id: c_id,
      entry_by: data.named,
      user_id: data.user_id,
      staticname: patient.d_test_name?.staticname || null,
      mandal_name: patient.d_test_name?.mandal_name || null,
      subchildtwo_id: patient.d_test_name?.subchildtwo_id || null,
      description: data.expensedetails.description,
      name: data.expensedetails.name,
      valueDate: data.expensedetails.valueDate,
      vehicleNo: data.expensedetails.vehicleNo,
      creditanddebitamount: data.creditanddebitamount,
      vouchertype: data.expensedetails.vouchertype.voucher_type,
      voucher_type_id: data.expensedetails.voucher_type_id,
      staff_type: data.expensedetails.staff_type,
      staff_type_id: data.expensedetails.staff_type_id,
      voucherdate: data.expensedetails.voucherdate,
      parent_subgroup_id: patient.d_test_name?.parent_subgroup_id,
      parent_subchild_id: patient.d_test_name?.parent_subchild_id,
      parent_grp_level: patient.d_test_name?.parent_grp_level,
      ledger_id: patient.d_test_name?.ledger_id
    };
    // console.log(row,3033)
    insertRows.push(row);
  });

  if (insertRows.length === 0) {
    console.warn("?? No rows to insert into mainvoucher_subt.");
    return callback(null, { message: "No data to insert", count: 0 });
  }

  //console.log()"?? Prepared rows for insert:", insertRows);

  // 3. Insert each row sequentially
  const QRY_TO_EXEC = `INSERT INTO mainvoucher_subt SET ?`;
  console.log(444444444444);

  const insertNext = (i = 0) => {
    if (i >= insertRows.length) {
      //console.log()"? All rows inserted successfully.");
      return callback(null, {
        message: "Insert completed",
        count: insertRows.length,
      });
    }

    const rowData = insertRows[i];
    dbutil.sqlinjection(
      sqldb,
      QRY_TO_EXEC,
      rowData,
      cntxtDtls,
      (err, result) => {
        if (err) {
          // console.error(? Insert error at index ${i}:, err);
          return callback(err);
        }
        insertNext(i + 1);
      }
    );
  };

  insertNext(); // Start insert loop
};

// exports.payablesledgerupdate = function (data,callback) {
//   console.log(data,'data   --------------------------------------------10150')
//  console.log(data.selectedledgerdata[0].source_table,'data.selectedledgerdata[0].source_table');

//   var cntxtDtls = "in payablesledgerupdate";
//   let idx = 0;
//   let results = [];
//   // function next() {
//     if (idx >= data.selectedledgerdata.length) {
//       return callback && callback(null, results);
//     }

//     const row = data.selectedledgerdata[idx];
//    const tableName = data.selectedledgerdata[0].source_table;
//   var QRY_TO_EXEC = `
//     UPDATE ${tableName}
//     SET payment = '${data.selectedledgerdata[0].payment}', balance = '${data.selectedledgerdata[0].balanc}', payablesremarks = '${data.selectedledgerdata[0].payablesremarks}'
//     WHERE c_id = '${data.selectedledgerdata[0].c_id}' and c_number='${data.selectedledgerdata[0].c_number}'
//   `;
//   console.log(QRY_TO_EXEC, 22582);
//   if (callback && typeof callback == "function")
//     dbutil.execQuery(
//       sqldb,
//       QRY_TO_EXEC,
//       cntxtDtls,
//       function (err, results) {
//         callback(err, results);
//         return;
//       }
//     );
//   else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
// };

exports.payablesledgerupdate = function (data, settledByCNumber, callback) {
  var cntxtDtls = "in payablesledgerupdate";

  const TABLE_MAP = {
    expensive_details: 'expensive_details',
    mainvoucher_subt: 'mainvoucher_subt',
    fuelentry_subt: 'fuelentry_subt',
    laundrybill_subt: 'laundrybill_subt',
    jobsheet_subt: 'jobsheet_subt'
  };
  // expensive_details is already at MariaDB's max inline row size and can't
  // take this column — payment/balance still get recorded there, it just
  // can't be auto-relinked back to the settling voucher for editing later.
  const SUPPORTS_SETTLED_BY = {
    expensive_details: false,
    mainvoucher_subt: true,
    fuelentry_subt: true,
    laundrybill_subt: true,
    jobsheet_subt: true
  };

  let idx = 0;
  let results = [];

  function next() {
    if (idx >= data.selectedledgerdata.length) {
      return callback && callback(null, results);
    }

    const row = data.selectedledgerdata[idx];
    const tableName = TABLE_MAP[row.source_table];
    if (!tableName) {
      return callback && callback(new Error('Invalid source_table: ' + row.source_table));
    }

    // `row.payment` from the frontend is only ever THIS settle action's own
    // contribution (capped at whatever was outstanding when it was typed) —
    // never a running total across every voucher that's ever touched this
    // row. Writing it straight to the payment column silently overwrote
    // (instead of adding to) any other still-valid voucher's earlier share.
    // `row.balance` is the one value that's always reliable here (always
    // freshly derived from the row's actual current remaining balance), so
    // payment is derived from it instead: payment = amount - balance, using
    // the row's own (immutable) amount column rather than trusting a second
    // independently-computed number from the client.
    const QRY_TO_EXEC = SUPPORTS_SETTLED_BY[row.source_table]
      ? `UPDATE ${tableName}
         SET payment = (amount - ?), balance = ?, payablesremarks = ?, isedited=?, payables_settled_by = ?
         WHERE id = ? AND c_id = ? AND c_number = ? AND d_in='0'`
      : `UPDATE ${tableName}
         SET payment = (amount - ?), balance = ?, payablesremarks = ?, isedited=?
         WHERE id = ? AND c_id = ? AND c_number = ? AND d_in='0'`;

    const params = SUPPORTS_SETTLED_BY[row.source_table]
      ? [
          row.balance || 0,
          row.balance || 0,
          row.payablesremarks || null,
          row.isedited || 0,
          settledByCNumber || null,
          row.id,
          row.c_id,
          row.c_number
        ]
      : [
          row.balance || 0,
          row.balance || 0,
          row.payablesremarks || null,
          row.isedited || 0,
          row.id,
          row.c_id,
          row.c_number
        ];
    console.log(5555555555555555, QRY_TO_EXEC);

    dbutil.execQuery(
      sqldb,
      { sql: QRY_TO_EXEC, values: params },
      cntxtDtls,
      function (err, result) {
        if (err) return callback && callback(err);
        results.push(result);

        // expensive_details has no inline payables_settled_by column (row-size
        // limit) — record the settling voucher in the side table instead, so
        // unsettlePayablesRowsMdl/getpayablessettledrowsMdl can still find it.
        if (row.source_table === 'expensive_details' && settledByCNumber) {
          const linkQry = `INSERT INTO payables_settled_links (source_table, source_id, c_number)
            VALUES ('expensive_details', ?, ?)
            ON DUPLICATE KEY UPDATE c_number = VALUES(c_number)`;
          dbutil.execQuery(sqldb, { sql: linkQry, values: [row.id, settledByCNumber] }, cntxtDtls, function (linkErr) {
            if (linkErr) console.error('[payablesledgerupdate] settled-link upsert failed:', linkErr.message);
            idx++;
            next();
          });
          return;
        }

        idx++;
        next();
      }
    );
  }

  next();
};

// Read-only version of the history walk in unsettlePayablesRowsMdl below —
// figures out what a row's balance/settled-by WOULD become if voucher
// c_number's own settlement of it were undone, without actually undoing
// anything. Shared by unsettlePayablesRowsMdl (which performs the reset) and
// getpayablessettledrowsMdl (which needs it to show the edit screen the
// amount actually available to THIS voucher — not the row's full original
// amount, which may include other still-valid vouchers' shares).
//
// The row's balance is rebuilt from the shares of every voucher that still
// holds a settlement on it, not from "the event just before this voucher".
// Each 'settled' event's share is the drop in balance it caused (previous
// balance_after, or the row amount for the first event, minus its own
// balance_after). A voucher stops counting once it has a later 'reversed'
// event, or once it is deleted (no live mainvoucher_t row left). That way
// deleting an OLDER voucher of a chain (A pays 1600, B pays the last 450,
// A is deleted) gives back A's 1600 even though B is the row's latest
// settler — the old walk only ever found rows through their latest settler,
// so A's share was silently kept (T261125009, Dec 2026).
//
// `amount` is the row's own amount; `vActive` says whether c_number still
// holds a share on the row (used to find rows a non-latest voucher settled).
function computeRestoreState(sourceTable, sourceId, c_number, amount, cb) {
  const none = { restoreBalance: null, restoreSettledBy: null, vActive: false };
  const histQry = `SELECT id, c_number, balance_after, action FROM payables_payment_history
    WHERE source_table = ? AND source_id = ? ORDER BY id ASC`;
  dbutil.execQuery(sqldb, { sql: histQry, values: [sourceTable, sourceId] }, 'computeRestoreState', function (histErr, hist) {
    if (histErr || !Array.isArray(hist) || !hist.length) return cb(null, none);
    const total = Number(amount) || 0;
    const shares = {}, active = {}, lastIdx = {};
    let bal = total;
    hist.forEach(function (e, i) {
      const after = Number(e.balance_after) || 0;
      if (e.action === 'settled') { shares[e.c_number] = bal - after; active[e.c_number] = true; lastIdx[e.c_number] = i; }
      else if (e.action === 'reversed') { active[e.c_number] = false; }
      bal = after;
    });
    const vActive = !!active[c_number];
    const others = Object.keys(active).filter(function (c) { return active[c] && c !== c_number; });
    if (!others.length) return cb(null, { restoreBalance: null, restoreSettledBy: null, vActive: vActive });
    // Vouchers deleted without their settlement being undone (before this
    // fix) must not keep a share either.
    const liveQry = `SELECT DISTINCT c_number FROM mainvoucher_t WHERE d_in = 0 AND c_number IN (?)`;
    dbutil.execQuery(sqldb, { sql: liveQry, values: [others] }, 'computeRestoreState', function (lErr, liveRows) {
      const live = {};
      // An Already Paid mark has no voucher; it holds its share until undone.
      others.filter(require('../utils/alreadyPaid').isMark).forEach(function (c) { live[c] = true; });
      if (lErr || !Array.isArray(liveRows)) others.forEach(function (c) { live[c] = true; });
      else liveRows.forEach(function (r) { live[r.c_number] = true; });
      const kept = others.filter(function (c) { return live[c]; });
      if (!kept.length) return cb(null, { restoreBalance: null, restoreSettledBy: null, vActive: vActive });
      const paid = kept.reduce(function (s, c) { return s + (Number(shares[c]) || 0); }, 0);
      const restoreBalance = Math.min(total, Math.max(0, Math.round((total - paid) * 100) / 100));
      const latest = kept.reduce(function (a, c) { return lastIdx[c] > lastIdx[a] ? c : a; }, kept[0]);
      cb(null, { restoreBalance: restoreBalance, restoreSettledBy: latest, vActive: vActive });
    });
  });
}

// Every source row voucher c_number currently holds a settlement on: the rows
// whose settled-by pointer names it (legacy path), plus the rows its payment
// history shows it settled and never reversed — a row partly paid by several
// vouchers only points at the latest one. `selectCols` is the column list
// (with an `ed`/table alias-free form); returns rows with `source_table` set.
function findSettledRowsForVoucher(c_number, selectCols, cb) {
  const cols = selectCols || 'id, payment, balance, amount';
  const pointerQry = `
    SELECT ${cols}, 'mainvoucher_subt' AS source_table FROM mainvoucher_subt WHERE payables_settled_by = ? AND d_in='0';
    SELECT ${cols}, 'fuelentry_subt' AS source_table FROM fuelentry_subt WHERE payables_settled_by = ? AND d_in='0';
    SELECT ${cols}, 'laundrybill_subt' AS source_table FROM laundrybill_subt WHERE payables_settled_by = ? AND d_in='0';
    SELECT ${cols}, 'jobsheet_subt' AS source_table FROM jobsheet_subt WHERE payables_settled_by = ? AND d_in='0';
    SELECT ${cols}, 'expensive_details' AS source_table FROM expensive_details
      WHERE id IN (SELECT source_id FROM payables_settled_links WHERE source_table='expensive_details' AND c_number = ?) AND d_in='0';
    SELECT DISTINCT source_table, source_id FROM payables_payment_history WHERE c_number = ?;
  `;
  const p = [c_number, c_number, c_number, c_number, c_number, c_number];
  dbutil.execQuery(sqldb, { sql: pointerQry, values: p }, 'findSettledRowsForVoucher', function (err, results) {
    if (err || !results) return cb(err || null, []);
    const rows = [].concat(results[0] || [], results[1] || [], results[2] || [], results[3] || [], results[4] || []);
    const seen = {};
    rows.forEach(function (r) { seen[r.source_table + ':' + r.id] = true; });
    const ALLOWED = { mainvoucher_subt: 1, fuelentry_subt: 1, laundrybill_subt: 1, jobsheet_subt: 1, expensive_details: 1 };
    const extra = (results[5] || []).filter(function (h) { return ALLOWED[h.source_table] && !seen[h.source_table + ':' + h.source_id]; });
    let i = 0;
    function nextExtra() {
      if (i >= extra.length) return cb(null, rows);
      const h = extra[i++];
      dbutil.execQuery(sqldb, { sql: `SELECT ${cols}, '${h.source_table}' AS source_table FROM ${h.source_table} WHERE id = ? AND d_in='0'`, values: [h.source_id] }, 'findSettledRowsForVoucher', function (e2, r2) {
        const row = !e2 && Array.isArray(r2) && r2[0];
        if (!row) return nextExtra();
        computeRestoreState(h.source_table, row.id, c_number, row.amount, function (_e, st) {
          if (st && st.vActive) rows.push(row);
          nextExtra();
        });
      });
    }
    nextExtra();
  });
}

// Returns the original transaction rows a given payables voucher settled —
// used to re-select/pre-fill them when editing that voucher from Voucher
// Approvals. expensive_details rows are looked up via payables_settled_links
// — see note in payablesledgerupdate. Each row also gets `available_balance`
// attached: the amount actually available to THIS voucher (its own share +
// whatever's still unpaid), not the row's full original amount.
exports.getpayablessettledrowsMdl = function (data, callback) {
  var cntxtDtls = "in getpayablessettledrowsMdl";
  const c_number = data.c_number;
  if (!(callback && typeof callback === "function")) callback = function () {};

  findSettledRowsForVoucher(c_number, '*', function (err, combined) {
    if (err) return callback(err, null);
    if (combined.length === 0) return callback(null, combined);

    let idx = 0;
    function next() {
      if (idx >= combined.length) return callback(null, combined);
      const row = combined[idx];
      computeRestoreState(row.source_table, row.id, c_number, row.amount, function (_e, state) {
        row.available_balance = state.restoreBalance === null ? (Number(row.amount) || 0) : state.restoreBalance;
        idx++; next();
      });
    }
    next();
  });
};

// Bulk-inserts one payment-history row per entry — 'settled' rows after a
// voucher settles transactions, 'reversed' rows when that settlement is
// undone (edit re-selection or rejection). This is the only place the full
// settle/reverse timeline for a row is recorded — payables_settled_by only
// ever holds the single most recent voucher.
exports.insertPayablesPaymentHistoryMdl = function (entries, callback) {
  var cntxtDtls = "in insertPayablesPaymentHistoryMdl";
  if (!Array.isArray(entries) || entries.length === 0) {
    return callback && callback(null, { inserted: 0 });
  }
  const QRY_TO_EXEC = `INSERT INTO payables_payment_history
    (source_table, source_id, c_number, payment, balance_after, action, created_by_id, created_by_name) VALUES ?`;
  const values = entries.map(e => [
    e.source_table, e.source_id, e.c_number,
    e.payment || 0, e.balance_after || 0, e.action || 'settled',
    e.actor_id || '', e.actor_name || ''
  ]);
  dbutil.execQuery(sqldb, { sql: QRY_TO_EXEC, values: [values] }, cntxtDtls, callback);
};

// Full settle/reverse history for one source transaction row, newest last.
exports.getPayablesPaymentHistoryMdl = function (sourceTable, sourceId, callback) {
  var cntxtDtls = "in getPayablesPaymentHistoryMdl";
  const QRY_TO_EXEC = `SELECT * FROM payables_payment_history WHERE source_table = ? AND source_id = ? ORDER BY created_at ASC, id ASC`;
  dbutil.execQuery(sqldb, { sql: QRY_TO_EXEC, values: [sourceTable, sourceId] }, cntxtDtls, callback);
};

// Undoes this payables voucher's settlement of every row it currently holds
// (payables_settled_by/payables_settled_links pointing at it), restoring each
// row to whatever it looked like immediately *before* this voucher touched
// it — NOT a flat wipe to payment=0/balance=amount. A row can be partially
// paid by more than one voucher over time (payables_settled_by only ever
// points at the latest one); resetting to the pristine original amount on
// reject would silently erase an earlier voucher's still-approved payment
// too. The per-row payables_payment_history trail (every settle/reverse
// event, in order) is what lets us find that "state right before this
// voucher" instead — see payablesledgerupdate/getPayablesPaymentHistoryMdl.
exports.unsettlePayablesRowsMdl = function (c_number, actorId, actorName, callback) {
  var cntxtDtls = "in unsettlePayablesRowsMdl";
  const SUPPORTS_SETTLED_BY = { mainvoucher_subt: true, fuelentry_subt: true, laundrybill_subt: true, jobsheet_subt: true, expensive_details: false };

  findSettledRowsForVoucher(c_number, 'id, payment, balance, amount', function (err, rows) {
    if (err) return callback && callback(err);
    if (rows.length === 0) return callback && callback(null, { affected: 0 });

    let idx = 0;
    function next() {
      if (idx >= rows.length) return callback && callback(null, { affected: rows.length });
      const row = rows[idx];

      computeRestoreState(row.source_table, row.id, c_number, row.amount, function (_e, state) {
        const restoreBalance = state.restoreBalance;
        const restoreSettledBy = state.restoreSettledBy;

        const restoredBalance = restoreBalance !== null ? restoreBalance : (Number(row.amount) || 0);
        exports.insertPayablesPaymentHistoryMdl([{
          source_table: row.source_table, source_id: row.id, c_number,
          payment: row.payment || 0, balance_after: restoredBalance,
          action: 'reversed', actor_id: actorId, actor_name: actorName,
        }], function (logErr) {
          if (logErr) console.error('[unsettlePayablesRowsMdl] history log failed for', c_number, row.source_table, row.id);

          const tableName = row.source_table;
          // Falling all the way back to unpaid uses `balance=amount` (a
          // column reference, not a bound value) — kept as its own branch
          // rather than trying to parameterize a column name.
          const fellBackToZero = restoreBalance === null;
          // isedited is a tri-state the frontend reads to decide what to show:
          // 0 = untouched (displays the full original amount, ignoring
          // balance!), 1 = partially paid, 2 = fully paid/closed. Restoring
          // payment/balance to a still-partial state but leaving isedited=0
          // was the actual bug — the row's balance column was correct, but
          // the frontend ignored it and showed the full amount anyway.
          const restoredIsEdited = fellBackToZero ? 0 : (restoreBalance > 0 ? 1 : 2);
          // payment is derived as amount - balance (not written from
          // restorePayment directly) — same reasoning as payablesledgerupdate:
          // balance_after in the history trail is reliably cumulative, but a
          // payment value logged before this fix could itself be stale, so
          // the row's own amount column is the trustworthy anchor.
          const finalQry = fellBackToZero
            ? (SUPPORTS_SETTLED_BY[tableName]
                ? `UPDATE ${tableName} SET payment=0, balance=amount, payablesremarks=NULL, isedited=0, payables_settled_by=NULL WHERE id=? AND d_in='0'`
                : `UPDATE ${tableName} SET payment=0, balance=amount, payablesremarks=NULL, isedited=0 WHERE id=? AND d_in='0'`)
            : (SUPPORTS_SETTLED_BY[tableName]
                ? `UPDATE ${tableName} SET payment=(amount - ?), balance=?, payablesremarks=NULL, isedited=?, payables_settled_by=? WHERE id=? AND d_in='0'`
                : `UPDATE ${tableName} SET payment=(amount - ?), balance=?, payablesremarks=NULL, isedited=? WHERE id=? AND d_in='0'`);
          const finalVals = fellBackToZero
            ? [row.id]
            : (SUPPORTS_SETTLED_BY[tableName]
                ? [restoreBalance, restoreBalance, restoredIsEdited, restoreSettledBy, row.id]
                : [restoreBalance, restoreBalance, restoredIsEdited, row.id]);

          dbutil.execQuery(sqldb, { sql: finalQry, values: finalVals }, cntxtDtls, function (updErr) {
            if (updErr) console.error('[unsettlePayablesRowsMdl] row update failed for', c_number, tableName, row.id, updErr.message);

            if (tableName !== 'expensive_details') { idx++; return next(); }

            if (!fellBackToZero && restoreSettledBy) {
              const linkQry = `INSERT INTO payables_settled_links (source_table, source_id, c_number)
                VALUES ('expensive_details', ?, ?) ON DUPLICATE KEY UPDATE c_number = VALUES(c_number)`;
              dbutil.execQuery(sqldb, { sql: linkQry, values: [row.id, restoreSettledBy] }, cntxtDtls, function () { idx++; next() });
            } else {
              dbutil.execQuery(sqldb, { sql: `DELETE FROM payables_settled_links WHERE source_table='expensive_details' AND source_id=?`, values: [row.id] }, cntxtDtls, function () { idx++; next() });
            }
          });
        });
      });
    }
    next();
  });
};

exports.getvoucherapproveddataMdl = function (callback) {
  var cntxtDtls = "in getvoucherapproveddataMdl";
  var QRY_TO_EXEC = `SELECT mv.*,
    GROUP_CONCAT(CASE WHEN sub.account_type='Debit Account'  THEN sub.expensives END SEPARATOR '|') AS debit_ledger_name,
    GROUP_CONCAT(CASE WHEN sub.account_type='Credit Account' THEN sub.expensives END SEPARATOR '|') AS credit_ledger_name,
    SUM(CASE WHEN sub.account_type='Debit Account' THEN sub.amount ELSE 0 END) AS debit_total
    FROM mainvoucher_t mv
    LEFT JOIN mainvoucher_subt sub ON mv.c_number = sub.c_number AND sub.d_in = 0
    WHERE mv.d_in = 0 AND mv.status = 1
    GROUP BY mv.c_number
    ORDER BY mv.id DESC;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};
exports.getvouchersearchdataMdl = function (data, callback) {
  var cntxtDtls = "in getvouchersearchdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  let check2 = "";

  if (data.fromdate != "" && data.todate != "") {
    check2 = ` AND mv.voucherdate BETWEEN '${data.fromdate}' AND '${data.todate}' `;
  }

  let check = "";
  let check3 = "mv.d_in = 0";

  if (data.type == "1") {
    check = " and mv.status=1";
  } else if (data.type == "2") {
    check = " and mv.status=2";
  } else if (data.type == "3") {
    check3 = "mv.d_in = 1";
  } else if (data.type == "4") {
    check3 = "mv.d_in = 2";
  }

  var QRY_TO_EXEC = `SELECT mv.*,
    GROUP_CONCAT(CASE WHEN sub.account_type='Debit Account'  THEN sub.expensives END SEPARATOR '|') AS debit_ledger_name,
    GROUP_CONCAT(CASE WHEN sub.account_type='Credit Account' THEN sub.expensives END SEPARATOR '|') AS credit_ledger_name,
    SUM(CASE WHEN sub.account_type='Debit Account' THEN sub.amount ELSE 0 END) AS debit_total
    FROM mainvoucher_t mv
    LEFT JOIN mainvoucher_subt sub ON mv.c_number = sub.c_number AND sub.d_in = 0
    WHERE ${check3} ${check2} ${check}
    GROUP BY mv.c_number
    ORDER BY mv.id DESC;`;
  console.log(QRY_TO_EXEC, 'QRY_TO_EXEC');

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};


// Garage Module Models ---------------------------------------------------------------------------------------------------------------------


exports.getrepairentryMdl = function (data, callback) {
  var cntxtDtls = "getrepairentryMdl";
  var QRY_TO_EXEC = `
  SELECT vj.*,
    COALESCE(NULLIF(dr.nickname, ''), dr.driver_name, '') AS driver_name,
    sr.fullName AS staff_name,
    rc.name AS repair_category_name,
    (SELECT GROUP_CONCAT(rc2.name ORDER BY jc2.id SEPARATOR ', ')
     FROM job_categories jc2
     JOIN repair_category rc2 ON rc2.id = jc2.category_id
     WHERE jc2.job_card_id = vj.id AND jc2.d_in = 0) AS all_categories,
    (SELECT GROUP_CONCAT(NULLIF(TRIM(jc3.description), '') ORDER BY jc3.id SEPARATOR ' | ')
     FROM job_categories jc3 WHERE jc3.job_card_id = vj.id AND jc3.d_in = 0) AS all_descriptions,
    (SELECT COUNT(*) FROM job_categories WHERE job_card_id = vj.id AND d_in = 0) AS category_count,
    COALESCE((SELECT SUM(jp.amount) FROM job_parts_used jp WHERE jp.job_card_id = vj.id AND jp.d_in = 0), 0) AS parts_cost,
    GREATEST(COALESCE(vj.amount, 0) - COALESCE((SELECT SUM(jp.amount) FROM job_parts_used jp WHERE jp.job_card_id = vj.id AND jp.d_in = 0), 0), 0) AS labour_cost,
    COALESCE(vj.amount, (SELECT SUM(jp.amount) FROM job_parts_used jp WHERE jp.job_card_id = vj.id AND jp.d_in = 0), 0) AS total_amount,
    (SELECT s.action_at FROM job_approval_stages s WHERE s.job_card_id = vj.id AND s.action IN ('completed','quick_completed') AND s.d_in = 0 ORDER BY s.action_at DESC LIMIT 1) AS completed_date,
    (SELECT GROUP_CONCAT(CONCAT(COALESCE(ms.temple_name, 'Ledger'), ':', jle.amount) ORDER BY jle.id SEPARATOR '|')
     FROM job_ledger_entries jle LEFT JOIN mainmasterssubchildtwo ms ON ms.id = jle.ledger_id
     WHERE jle.job_card_id = vj.id AND jle.entry_type = 'debit') AS debit_ledgers,
    (SELECT GROUP_CONCAT(CONCAT(COALESCE(ms.temple_name, 'Ledger'), ':', jle.amount) ORDER BY jle.id SEPARATOR '|')
     FROM job_ledger_entries jle LEFT JOIN mainmasterssubchildtwo ms ON ms.id = jle.ledger_id
     WHERE jle.job_card_id = vj.id AND jle.entry_type = 'credit') AS credit_ledgers
  FROM vehicle_jobs vj
  LEFT JOIN driver_register dr ON dr.id = vj.reported_driver_id
  LEFT JOIN repair_category rc ON rc.id = vj.repair_category_id
  LEFT JOIN staff_register sr ON sr.id = vj.assigned_to
  WHERE vj.d_in = 0
  ORDER BY vj.id DESC;
  `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.postrepairentryMdl = function (data, callback) {
  var cntxtDtls = "postrepairentryMdl";
  var QRY_TO_EXEC = `SELECT * FROM driverone WHERE serviceNo='${data.service_no}' `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getstaffdataMdl = function (data, callback) {
  var cntxtDtls = "getstaffdataMdl";
  var QRY_TO_EXEC = `SELECT * FROM staff_register where d_in=0`;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getallrepairCategoryMdl = function (data, callback) {
  var cntxtDtls = "getallrepairCategoryMdl";
  var QRY_TO_EXEC = `SELECT * FROM repair_category where d_in=0`;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addrepaircategoryMdl = function (data, callback) {
  var cntxtDtls = "addrepaircategoryMdl";
  var QRY_TO_EXEC = `insert into repair_category(name,parent_id) values (?,?)`;
  var m = [data.name, data.parent_id || null];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.editrepaircategoryMdl = function (data, callback) {
  var cntxtDtls = "editrepaircategoryMdl";
  var QRY_TO_EXEC = `update repair_category set name=? where id = ?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.name, data.id], cntxtDtls, callback);
};

exports.deleterepaircategoryMdl = function (data, callback) {
  var cntxtDtls = "deleterepaircategoryMdl";
  var QRY_TO_EXEC = `update repair_category set d_in=1 where id = ?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

exports.getallrepairpartsMdl = function (data, callback) {
  var cntxtDtls = "getallrepairpartsMdl";
  var QRY_TO_EXEC = `
    SELECT p.*, rc.name AS category_name
    FROM parts_master p
    LEFT JOIN repair_category rc ON rc.id = p.category_id AND rc.d_in = 0
    WHERE p.d_in = 0
  `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addrepairpaMdl = function (data, callback) {
  var cntxtDtls = "addrepairpaMdl";
  var QRY_TO_EXEC = `insert into parts_master(part_number,part_name,category_id,price) values(?,?,?,?)`;
  var m = [data.part_number || '', data.part_name, data.category_id || null, data.price];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.editrepairpartsMdl = function (data, callback) {
  var cntxtDtls = "editrepairpartsMdl";
  var QRY_TO_EXEC = `update parts_master set part_number=?, part_name=?, category_id=?, price=? where part_id=?`;
  var m = [data.part_number || '', data.part_name, data.category_id || null, data.price, data.id];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.deleterepairpartsMdl = function (data, callback) {
  var cntxtDtls = "deleterepairpartsMdl";
  var QRY_TO_EXEC = `update parts_master set d_in=1 where part_id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

exports.editPartPriceMdl = function (data, callback) {
  var cntxtDtls = "editPartPriceMdl";
  var pid   = parseInt(data.id)   || 0;
  var price = parseFloat(data.price) || 0;
  var QRY_TO_EXEC = `
    INSERT INTO parts_price_history(part_id, old_price, new_price)
    SELECT part_id, price, ${price} FROM parts_master WHERE part_id = ${pid};
    UPDATE parts_master SET price = ${price} WHERE part_id = ${pid};
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.getPartPriceHistoryMdl = function (data, callback) {
  var cntxtDtls = "getPartPriceHistoryMdl";
  var pid = parseInt(data.part_id) || 0;
  var QRY_TO_EXEC = `SELECT * FROM parts_price_history WHERE part_id = ${pid} AND d_in = 0 ORDER BY changed_at DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};




exports.JobCarduniquenoMdl = function (callback) {
  var cntxtDtls = "in JobCarduniquenoMdl";
  var QRY_TO_EXEC = `SELECT c_id FROM vehicle_jobs WHERE d_in='0' order by c_id desc limit 1;`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
      return;
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.todayJobCountMdl = function (callback) {
  var cntxtDtls = "in todayJobCountMdl";
  var QRY_TO_EXEC = `SELECT COUNT(*) as cnt FROM vehicle_jobs WHERE job_card_number LIKE CONCAT('J', DATE_FORMAT(CURDATE(), '%y%m%d'), '%');`;
  if (callback && typeof callback == "function")
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) {
      callback(err, results);
      return;
    });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};


exports.addJobCategoriesMdl = function (jobId, jobCardNumber, jobRows, callback) {
  var cntxtDtls = "addJobCategoriesMdl";
  var values = jobRows.map(function(r) {
    var desc = (r.description || '').replace(/'/g, "''");
    return `('${jobId}', '${jobCardNumber}', '${r.category}', '${r.priority || 'Medium'}', '${r.technician || 0}', '${desc}')`;
  }).join(', ');
  var QRY_TO_EXEC = `INSERT INTO job_categories(job_card_id, job_card_number, category_id, priority, technician_id, description) VALUES ${values}`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.getJobCategoriesMdl = function (data, callback) {
  var cntxtDtls = "getJobCategoriesMdl";
  var jobId = parseInt(data.job_card_id) || 0;
  var QRY_TO_EXEC = `
    SELECT jc.*, rc.name AS category_name, sr.fullName AS technician_name
    FROM job_categories jc
    LEFT JOIN repair_category rc ON rc.id = jc.category_id
    LEFT JOIN staff_register sr ON sr.id = jc.technician_id
    WHERE jc.job_card_id = ${jobId} AND jc.d_in = 0
    ORDER BY jc.id ASC
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.editJobMdl = function (data, callback) {
  var cntxtDtls = "editJobMdl";
  var jobId = parseInt(data.id) || 0;
  var jobNum = (data.job_card_number || '').replace(/'/g, "''");
  var firstRow = (data.job_rows || [])[0] || {};
  var nextDate = data.next_job_date ? `'${data.next_job_date}'` : 'NULL';
  var catRows = (data.job_rows || []).filter(function(r) { return r.category; });
  var catValues = catRows.map(function(r) {
    var desc = (r.description || '').replace(/'/g, "''");
    return `('${jobId}', '${jobNum}', '${r.category}', '${r.priority || 'Medium'}', '${r.technician || 0}', '${desc}')`;
  }).join(', ');
  var QRY_TO_EXEC = `
    UPDATE vehicle_jobs SET
      vehicle_number='${data.vehicle_number}',
      odometer_reading='${data.odometer_reading || ''}',
      reported_driver_id='${data.reported_driver_id || 0}',
      repair_category_id='${firstRow.category || 0}',
      priority='${firstRow.priority || 'Medium'}',
      assigned_to='${firstRow.technician || 0}',
      remarks='${(firstRow.description || '').replace(/'/g, "''")}',
      is_repeated_job='${data.is_repeated_job || 0}',
      next_job_date=${nextDate}
    WHERE id=${jobId};
    UPDATE job_categories SET d_in=1 WHERE job_card_id=${jobId};
    ${catValues ? `INSERT INTO job_categories(job_card_id,job_card_number,category_id,priority,technician_id,description) VALUES ${catValues};` : ''}
  `;
  // Save spare parts if provided
  var parts = (data.parts || []).filter(function(p) { return p.part_id; });
  console.log('[editJobMdl] jobId:', jobId, '| parts received:', parts.length, '| parts:', JSON.stringify(parts));
  if (parts.length > 0) {
    QRY_TO_EXEC += `UPDATE job_parts_used SET d_in = 2 WHERE job_card_id = '${jobId}';`;
    parts.forEach(function(p) {
      var pId  = String(p.part_id || '').replace(/'/g, "''");
      var pQty = parseFloat(p.qty)  || 1;
      var pRate = parseFloat(p.rate) || 0;
      var pAmt  = parseFloat(p.amount) || (pQty * pRate);
      QRY_TO_EXEC += `INSERT INTO job_parts_used (job_card_id, job_card_number, part_id, amount, qty, rate) VALUES ('${jobId}', '${jobNum}', '${pId}', '${pAmt}', '${pQty}', '${pRate}');`;
    });
  }
  // Save ledger entries if provided
  var blocks = data.voucher_blocks || [];
  var hasLedgers = blocks.some(function(b) {
    return (b.debit || []).some(function(e) { return e.ledger_id; }) || (b.credit || []).some(function(e) { return e.ledger_id; });
  });
  if (hasLedgers) {
    QRY_TO_EXEC += `DELETE FROM job_ledger_entries WHERE job_card_id = '${jobId}';`;
    blocks.forEach(function(block) {
      (block.debit || []).filter(function(e) { return e.ledger_id; }).forEach(function(e) {
        QRY_TO_EXEC += `INSERT INTO job_ledger_entries (job_card_id, job_card_number, ledger_id, amount, entry_type) VALUES ('${jobId}', '${jobNum}', '${e.ledger_id}', '${parseFloat(e.amount)||0}', 'debit');`;
      });
      (block.credit || []).filter(function(e) { return e.ledger_id; }).forEach(function(e) {
        QRY_TO_EXEC += `INSERT INTO job_ledger_entries (job_card_id, job_card_number, ledger_id, amount, entry_type) VALUES ('${jobId}', '${jobNum}', '${e.ledger_id}', '${parseFloat(e.amount)||0}', 'credit');`;
      });
    });
  }
  // Record edit event in approval stages so history timeline shows it
  var editedById   = (data.user_id || '').replace(/'/g, "''");
  var editedByName = (data.user_name || data.user_id || '').replace(/'/g, "''");
  var editReason   = (data.edit_reason || '').replace(/'/g, "''");
  QRY_TO_EXEC += `INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks, d_in) VALUES ('${jobId}', '${jobNum}', 'edit', 'edited', '${editedById}', '${editedByName}', NOW(), '${editReason}', 0);`;

  console.log('[editJobMdl] SQL length:', QRY_TO_EXEC.length, '| executing...');
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, function(err, result) {
    if (err) {
      console.log('[editJobMdl] DB ERROR:', err);
    } else {
      console.log('[editJobMdl] DB SUCCESS for jobId:', jobId);
    }
    if (err || !hasLedgers) return callback(err, result);
    // An approved job's lines are in the books (jobsheet_subt): an edit of
    // its Debit / Credit lines is carried onto them, on their original date.
    exports.jobSheetRowsMdl(data.job_card_number, function (rErr, rows) {
      if (rErr || !rows.length) return callback(err, result);
      exports.postJobLedgerMdl({ id: jobId, job_card_number: data.job_card_number, voucher_blocks: blocks, user_id: data.user_id, user_name: data.user_name }, function (pErr) {
        if (pErr) {
          console.log('[editJobMdl] ledger sync failed:', pErr.userMessage || pErr.message);
          var e2 = new Error(pErr.userMessage || pErr.message); e2.userMessage = 'Job saved, but its ledger lines were not updated: ' + (pErr.userMessage || pErr.message);
          return callback(e2, result);
        }
        callback(err, result);
      });
    });
  });
};

exports.addrepairentryMdl = function (c_id, c_number, data, callback) {
  var cntxtDtls = "addrepairentryMdl";
  var firstRow = (data.job_rows || [])[0] || {};
  var catId = firstRow.category || data.repair_category_id || 0;
  var priority = firstRow.priority || data.priority || 'Medium';
  var technician = firstRow.technician || data.assigned_to || 0;
  var remarks = (firstRow.description || data.remarks || '').replace(/'/g, "''");
  var nextDate = data.next_job_date ? `'${data.next_job_date}'` : 'NULL';
  var jobDate = data.job_date ? `'${data.job_date}'` : 'CURDATE()';
  var createdBy = (data.usr_nm || '').replace(/'/g, "''");
  var sourceReminderId  = data.source_reminder_id ? `'${data.source_reminder_id}'` : 'NULL';
  var sourceReminderRef = data.source_reminder_ref ? `'${String(data.source_reminder_ref).replace(/'/g, "''")}'` : 'NULL';
  var QRY_TO_EXEC = `insert into vehicle_jobs(c_id,job_card_number,vehicle_number,odometer_reading,repair_category_id,priority,reported_driver_id,remarks,assigned_to,state,is_repeated_job,next_job_date,job_date,created_by,source_reminder_id,source_reminder_ref) VALUES('${c_id}','${c_number}','${data.vehicle_number}','${data.odometer_reading || ''}','${catId}','${priority}','${data.reported_driver_id || 0}','${remarks}','${technician}','OPEN','${data.is_repeated_job || 0}',${nextDate},${jobDate},'${createdBy}',${sourceReminderId},${sourceReminderRef});`;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addJobPartsMdl = function (jobId, jobCardNumber, parts, callback) {
  var cntxtDtls = "addJobPartsMdl";
  var values = parts.map(function(p) {
    var amount = (parseFloat(p.qty) || 0) * (parseFloat(p.rate) || 0);
    return `('${jobId}', '${jobCardNumber}', '${p.part_id}', '${amount}')`;
  }).join(', ');
  var QRY_TO_EXEC = `INSERT INTO job_parts_used (job_card_id, job_card_number, part_id, amount) VALUES ${values}`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};




exports.getpartsentryMdl = function (data, callback) {


  var cntxtDtls = "getpartsentryMdl";
  var QRY_TO_EXEC = `select * from job_parts_used where job_card_id = '${data.id}' and d_in=0;
  select is_repeated_job,next_job_date from vehicle_jobs where id = '${data.id}'
  `;

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.editrepairentryMdl = function (data, callback) {
  var cntxtDtls = "editrepairentryMdl";
  var QRY_TO_EXEC = `insert into vehicle_jobs(c_id,job_card_number,vehicle_number,odometer_reading,repair_category_id,priority,reported_driver_id,remarks,assigned_to,state,updated_at) VALUES('${data.c_id}','${data.job_card_number}','${data.vehicle_number}','${data.odometer_reading}','${data.repair_category_id}','${data.priority}','${data.reported_driver_id}','${data.remarks}','${data.assigned_to}','OPEN',NULL);update vehicle_jobs set d_in=2 where id='${data.id}'`;

  console.log(QRY_TO_EXEC)

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};




exports.submitrepairtrackingMdl = function (data, callback) {

  let cntxtDtls = "submitrepairtrackingMdl";

  // 0️⃣ ENSURE LEDGER ENTRIES TABLE EXISTS
  let QRY_TO_EXEC = `
    CREATE TABLE IF NOT EXISTS job_ledger_entries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      job_card_id VARCHAR(100),
      job_card_number VARCHAR(100),
      ledger_id INT,
      amount DECIMAL(12,2),
      entry_type ENUM('debit','credit'),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;

  // 1️⃣ DELETE OLD PARTS
  QRY_TO_EXEC += `
    UPDATE job_parts_used
    SET d_in = 2
    WHERE job_card_id = '${data.id}';
  `;

  // 2️⃣ INSERT NEW PARTS
  (data.parts || []).forEach(p => {
    QRY_TO_EXEC += `
      INSERT INTO job_parts_used
      (job_card_id, job_card_number, part_id, amount)
      VALUES ('${data.id}', '${data.job_card_number}', '${p.part_id}', '${p.amount}');
    `;
  });

  // 3️⃣ UPDATE VEHICLE JOBS
  var _nextJobDate    = (data.next_job_date && data.next_job_date !== 'null') ? `'${data.next_job_date}'` : 'NULL';
  var _isRepeated     = data.is_job_repeated ? 1 : 0;
  var _targetState    = ['FINISHED','APPROVED','CLOSED'].includes((data.target_state||'').toUpperCase()) ? data.target_state.toUpperCase() : 'CLOSED';
  var _stageLabel     = _targetState === 'CLOSED' ? 'completed' : _targetState.toLowerCase();
  var _stageActor     = _targetState === 'FINISHED' ? 'technician' : (_targetState === 'APPROVED' ? 'manager' : 'accountant');
  var _stageRemarks   = (data.finish_remarks || data.approval_remarks || '').replace(/'/g, "''");
  var _entryBy        = (data.entry_by || '').replace(/'/g, "''");
  var _extraCols      = _targetState === 'FINISHED'
    ? `, finish_remarks='${(data.finish_remarks||'').replace(/'/g,"''")}'`
    : _targetState === 'APPROVED'
    ? `, approval_remarks='${(data.approval_remarks||'').replace(/'/g,"''")}'`
    : '';
  QRY_TO_EXEC += `
    UPDATE vehicle_jobs
    SET amount = '${data.total_amount}',
        is_parts_data_uploaded = ${_targetState === 'CLOSED' ? 1 : 0},
        is_repeated_job = ${_isRepeated},
        next_job_date = ${_nextJobDate},
        current_stage = '${_stageLabel}',
        state = '${_targetState}'${_extraCols}
    WHERE id = '${data.id}';
    INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks)
    VALUES ('${data.id}', '${data.job_card_number}', '${_stageActor}', '${_stageLabel}', '${data.user_id || 0}', '${_entryBy}', '${data.updated_date || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss')}', '${_stageRemarks}');
  `;

  // 4️⃣ LEDGER ENTRIES — clear old then insert new
  QRY_TO_EXEC += `DELETE FROM job_ledger_entries WHERE job_card_id = '${data.id}';`;
  (data.debit_ledgers || []).filter(e => e.ledger_id && e.amount).forEach(e => {
    QRY_TO_EXEC += `
      INSERT INTO job_ledger_entries (job_card_id, job_card_number, ledger_id, amount, entry_type)
      VALUES ('${data.id}', '${data.job_card_number}', '${e.ledger_id}', '${parseFloat(e.amount) || 0}', 'debit');
    `;
  });
  (data.credit_ledgers || []).filter(e => e.ledger_id && e.amount).forEach(e => {
    QRY_TO_EXEC += `
      INSERT INTO job_ledger_entries (job_card_id, job_card_number, ledger_id, amount, entry_type)
      VALUES ('${data.id}', '${data.job_card_number}', '${e.ledger_id}', '${parseFloat(e.amount) || 0}', 'credit');
    `;
  });

  console.log(QRY_TO_EXEC); // for debugging

  let m = [];

  if (callback && typeof callback == "function") {
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
      }
    );
  } else {
    return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls);
  }
};

exports.quickCompleteJobMdl = function (data, callback) {
  const jobId  = (data.id  || '').toString().replace(/'/g, "''");
  const jobNum = (data.job_card_number || '').replace(/'/g, "''");
  const desc   = (data.description || '').replace(/'/g, "''");
  const userId = data.user_id || 0;
  const QRY_TO_EXEC = `
    UPDATE vehicle_jobs
    SET current_stage = 'completed', state = 'CLOSED', approval_remarks = '${desc}'
    WHERE id = '${jobId}';
    INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks)
    VALUES ('${jobId}', '${jobNum}', 'accountant', 'quick_completed', '${userId}', '${String(data.user_name || '').replace(/'/g, "''")}', '${data.updated_date || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss')}', '${desc}');
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], 'quickCompleteJobMdl', callback);
};

exports.createGarageVouchersMdl = function (data, callback) {
  const moment    = require('moment');
  const curDate   = moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
  // A backfilled voucher carries the job's approval date; otherwise today.
  const vDate     = data.voucher_date ? String(data.voucher_date).slice(0, 10) : moment().utcOffset('+05:30').format('YYYY-MM-DD');
  const blocks    = data.voucher_blocks || [];

  // Numbers from the shared V<yymmdd><nnn> series (one past the highest used,
  // deleted rows included). The old "count of today's vouchers + 1" reissued a
  // number already taken whenever a voucher of the day had been deleted.
  refnum.nextRefNumbers(sqldb, 'mainvoucher_t', 'V', vDate, blocks.length || 1,
    function (err, numbers) {
      if (err) return callback(err, []);
      const voucherNumbers = [];

      const insertBlock = function (idx) {
        if (idx >= blocks.length) return callback(null, voucherNumbers);
        const block    = blocks[idx];
        const c_number = numbers[idx];
        const c_id     = parseInt(String(c_number).slice(-3), 10) || (idx + 1);
        const totalAmt = (block.debit || []).reduce(function (s, e) { return s + (parseFloat(e.amount) || 0); }, 0);
        const descText = ((block.description || '') + ' [Job: ' + (data.job_card_number || '') + ']').trim();

        const mainRec = {
          description: descText,
          name: data.entry_by || '',
          valueDate: vDate,
          vehicleNo: data.vehicle_number || '',
          creditanddebitamount: totalAmt,
          i_ts: curDate,
          vouchertype: 'Journal',
          voucherdate: vDate,
          c_number: c_number,
          c_id: c_id,
          entry_by: data.entry_by || '',
          user_id: data.user_id || 0,
          d_in: 0,
          status: 0,
          source_type: 'job',
          job_card_number: data.job_card_number || '',
          driver_name: data.driver_name || '',
        };

        dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_t SET ?', mainRec, 'garageVoucherMain', function (err, result) {
          if (err) return callback(err, voucherNumbers);
          const lastId = result.insertId;

          const subRows = [];
          (block.debit || []).filter(function (e) { return e.ledger_id && e.amount; }).forEach(function (e) {
            subRows.push({ lastinsert_id: lastId, account_type: 'Debit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, c_id: c_id, i_ts: curDate, description: descText, vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0 });
          });
          (block.credit || []).filter(function (e) { return e.ledger_id && e.amount; }).forEach(function (e) {
            subRows.push({ lastinsert_id: lastId, account_type: 'Credit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, c_id: c_id, i_ts: curDate, description: descText, vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0 });
          });

          var si = 0;
          var insertSub = function () {
            if (si >= subRows.length) { voucherNumbers.push(c_number); return insertBlock(idx + 1); }
            dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_subt SET ?', subRows[si], 'garageVoucherSub', function (err) {
              if (err) return callback(err, voucherNumbers);
              si++; insertSub();
            });
          };
          insertSub();
        });
      };

      insertBlock(0);
    }
  );
};

// ── Job Sheet ledger lines ──────────────────────────────────────────────────
// A job's Debit / Credit lines reach the books the way a fuel entry's or a
// trip's do: as the job's own ledger lines (jobsheet_subt, same shape as
// fuelentry_subt, c_number = the job card number), not as a voucher. They are
// written when DSP approves the job (admin_status 1 straight away - the job
// approval IS the approval) and show in Ledger Wise, Day Book, Payables,
// Balance Sheet, P&L and Group Wise. No voucher, nothing in Voucher Approvals.
var jobSheetTableReady = null;
function ensureJobSheetTable(cb) {
  if (jobSheetTableReady === true) return cb(null);
  sqldb.query("CREATE TABLE IF NOT EXISTS jobsheet_subt LIKE fuelentry_subt", function (err) {
    if (err) return cb(err);
    sqldb.query("SHOW COLUMNS FROM jobsheet_subt LIKE 'description'", function (cErr, cols) {
      if (cErr) return cb(cErr);
      var done = function (e) { if (!e) jobSheetTableReady = true; cb(e || null); };
      if (cols && cols.length) return done();
      sqldb.query("ALTER TABLE jobsheet_subt ADD COLUMN description TEXT DEFAULT NULL", function (aErr) { done(aErr && !/Duplicate column/i.test(aErr.message) ? aErr : null); });
    });
  });
}
exports.ensureJobSheetTable = ensureJobSheetTable;
ensureJobSheetTable(function (err) { if (err) console.log('[job sheet] jobsheet_subt not ready:', err.message); });

// Live job-sheet lines of a job card.
exports.jobSheetRowsMdl = function (jobCardNumber, callback) {
  if (!jobCardNumber) return callback(null, []);
  ensureJobSheetTable(function (tErr) {
    if (tErr) return callback(tErr);
    sqldb.query("SELECT * FROM jobsheet_subt WHERE c_number = ? AND d_in = 0 ORDER BY id", [String(jobCardNumber)], function (err, rows) {
      callback(err, rows || []);
    });
  });
};

// A job approved before this change may already have an approved voucher in
// Voucher Approvals; that voucher is its entry in the books, so no lines are
// written for it (they would count it twice).
exports.jobVoucherNumbersMdl = function (jobCardNumber, callback) {
  if (!jobCardNumber) return callback(null, []);
  sqldb.query("SELECT c_number FROM mainvoucher_t WHERE source_type = 'job' AND job_card_number = ? AND d_in = 0 ORDER BY id",
    [String(jobCardNumber)], function (err, rows) {
      if (err) return callback(err);
      callback(null, (rows || []).map(function (r) { return r.c_number; }));
    });
};

// Writes (or rewrites) a job's ledger lines from its Debit / Credit blocks.
// Every block must balance. Ledger names and their groups, the vehicle and
// the driver come from the database. data: { id, job_card_number,
// voucher_blocks, user_id, user_name, voucher_date? }. A rewrite keeps the
// date the lines were first booked on, and is refused once any line has been
// settled in Payables. Calls back (err, { posted: n, date }); err.userMessage
// is safe to show.
exports.postJobLedgerMdl = function (data, callback) {
  var moment = require('moment');
  var blocks = (data.voucher_blocks || []).map(function (b) {
    var lines = function (list) { return (list || []).filter(function (e) { return e && e.ledger_id && (parseFloat(e.amount) || 0) > 0; }); };
    return { description: b.description || '', debit: lines(b.debit), credit: lines(b.credit) };
  }).filter(function (b) { return b.debit.length || b.credit.length; });
  for (var i = 0; i < blocks.length; i++) {
    var sum = function (list) { return list.reduce(function (t, e) { return t + (parseFloat(e.amount) || 0); }, 0); };
    var d = sum(blocks[i].debit), c = sum(blocks[i].credit);
    if (!blocks[i].debit.length || !blocks[i].credit.length || Math.abs(d - c) > 0.005) {
      var e = new Error('unbalanced');
      e.userMessage = (blocks.length > 1 ? 'Entry ' + (i + 1) + ' is' : 'The Debit and Credit lines are') + ' not balanced (Debit ' + d.toFixed(2) + ' / Credit ' + c.toFixed(2) + '). Fix them before approving.';
      return callback(e);
    }
  }
  var jobNum = String(data.job_card_number || '');
  if (!jobNum) return callback(null, { posted: 0 });
  exports.jobVoucherNumbersMdl(jobNum, function (vErr, vouchers) {
    if (vErr) return callback(vErr);
    if (vouchers.length) return callback(null, { posted: 0, voucher: vouchers[0] });
    exports.jobSheetRowsMdl(jobNum, function (rErr, existing) {
      if (rErr) return callback(rErr);
      if (existing.some(function (r) { return Number(r.payment) > 0 || r.payables_settled_by; })) {
        var s = new Error('settled');
        s.userMessage = 'This job\'s amount is already settled in Payables, so its Debit / Credit lines can\'t change. Undo that payment first.';
        return callback(s);
      }
      var ids = [];
      blocks.forEach(function (b) { b.debit.concat(b.credit).forEach(function (l) { ids.push(Number(l.ledger_id)); }); });
      sqldb.query("SELECT * FROM mainmasterssubchildtwo WHERE id IN (?); SELECT vj.id, vj.vehicle_number FROM vehicle_jobs vj WHERE vj.job_card_number = ? AND COALESCE(vj.d_in, 0) = 0 ORDER BY vj.id DESC LIMIT 1",
        [ids.length ? ids : [0], jobNum], function (qErr, res) {
          if (qErr) return callback(qErr);
          var masters = {};
          ((res && res[0]) || []).forEach(function (m) { masters[String(m.id)] = m; });
          var job = (res && res[1] && res[1][0]) || {};
          var now = moment().utcOffset('+05:30');
          var vDate = (existing[0] && existing[0].voucherdate) || (data.voucher_date ? String(data.voucher_date).slice(0, 10) : now.format('YYYY-MM-DD'));
          var iTs = (existing[0] && existing[0].i_ts) || now.format('YYYY-MM-DD HH:mm:ss');
          var rows = [];
          blocks.forEach(function (b) {
            var total = b.debit.reduce(function (t, l) { return t + (parseFloat(l.amount) || 0); }, 0);
            var add = function (l, type) {
              var m = masters[String(l.ledger_id)] || {};
              rows.push({
                parent_subgroup_id: m.parent_subgroup_id, parent_subchild_id: m.parent_subchild_id,
                account_type: type, amount: String(parseFloat(l.amount) || 0),
                child: m.child, staticname: m.staticname, district_id: m.district_id,
                mandal_name: m.mandal_name, mandal_id: m.mandal_id, subchildtwo: m.subchildtwo, subchildtwo_id: m.subchildtwo_id,
                expensives: m.temple_name || l.ledger_name || '', village_id: m.village_id, parent_grp_level: m.parent_grp_level,
                ledger_id: String(l.ledger_id), i_ts: iTs, d_in: 0, lastinsert_id: String(job.id || data.id || ''),
                c_number: jobNum, entry_by: data.user_name || data.usr_nm || '', user_id: Number(data.user_id) || 0,
                vehicleNo: job.vehicle_number || data.vehicle_number || '', creditanddebitamount: String(total),
                admin_status: 1, voucherdate: vDate, description: (b.description || '') + ' [Job: ' + jobNum + ']',
              });
            };
            b.debit.forEach(function (l) { add(l, 'Debit Account'); });
            b.credit.forEach(function (l) { add(l, 'Credit Account'); });
          });
          var cols = rows.length ? Object.keys(rows[0]) : [];
          var sql = "UPDATE jobsheet_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0;" +
            (rows.length ? "INSERT INTO jobsheet_subt (" + cols.join(', ') + ") VALUES ?;" : '');
          var params = [jobNum];
          if (rows.length) params.push(rows.map(function (r) { return cols.map(function (k) { return r[k] === undefined ? null : r[k]; }); }));
          sqldb.getConnection(function (cErr, conn) {
            if (cErr) return callback(cErr);
            conn.beginTransaction(function (bErr) {
              if (bErr) { conn.release(); return callback(bErr); }
              conn.query(sql, params, function (wErr) {
                if (wErr) return conn.rollback(function () { conn.release(); callback(wErr); });
                conn.commit(function (kErr) {
                  if (kErr) return conn.rollback(function () { conn.release(); callback(kErr); });
                  conn.release();
                  callback(null, { posted: rows.length, date: vDate });
                });
              });
            });
          });
        });
    });
  });
};

// Turns the job vouchers into job-sheet lines, once, after boot:
//  - a job voucher still pending in Voucher Approvals (posted at approval or
//    Complete Job, never approved there) becomes the job's ledger lines, on
//    the voucher's date, and the voucher is withdrawn;
//  - an approved / closed job with saved lines and no voucher gets its lines,
//    dated the day it was approved;
//  - an approved job voucher stays as it is (it is already in the books).
// Safe to run again: a job that has lines or a voucher is skipped.
exports.migrateJobVouchersToLedger = function (callback) {
  callback = callback || function () {};
  ensureJobSheetTable(function (tErr) {
    if (tErr) return callback(tErr);
    var done = [], failed = [];
    sqldb.query("SELECT mv.c_number, mv.job_card_number, mv.voucherdate, mv.description, mv.entry_by, mv.user_id FROM mainvoucher_t mv " +
      "WHERE mv.source_type = 'job' AND mv.d_in = 0 AND COALESCE(mv.status, 0) = 0 " +
      "AND EXISTS (SELECT 1 FROM vehicle_jobs vj WHERE vj.job_card_number = mv.job_card_number AND vj.state IN ('APPROVED', 'CLOSED') AND COALESCE(vj.d_in, 0) = 0) ORDER BY mv.id", function (err, pending) {
      if (err) return callback(err);
      var i = 0;
      var nextPending = function () {
        if (i >= (pending || []).length) return backfill();
        var v = pending[i++];
        sqldb.query("SELECT id, ledger_id, amount, account_type FROM mainvoucher_subt WHERE c_number = ? AND d_in = 0 ORDER BY id", [v.c_number], function (lErr, lines) {
          if (lErr) { failed.push(v.job_card_number + ' (' + lErr.message + ')'); return nextPending(); }
          var pick = function (t) { return (lines || []).filter(function (l) { return l.account_type === t; }).map(function (l) { return { ledger_id: l.ledger_id, amount: l.amount }; }); };
          var desc = String(v.description || '').replace(/\s*\[Job: [^\]]*\]\s*$/, '');
          // Withdraw the voucher first, so postJobLedgerMdl doesn't see it.
          sqldb.query("UPDATE mainvoucher_t SET d_in = 1 WHERE c_number = ? AND d_in = 0 AND COALESCE(status, 0) = 0; UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0", [v.c_number, v.c_number], function (dErr) {
            if (dErr) { failed.push(v.job_card_number + ' (' + dErr.message + ')'); return nextPending(); }
            exports.postJobLedgerMdl({
              job_card_number: v.job_card_number, voucher_blocks: [{ description: desc, debit: pick('Debit Account'), credit: pick('Credit Account') }],
              user_name: v.entry_by || '', user_id: v.user_id || 0, voucher_date: v.voucherdate ? String(v.voucherdate).slice(0, 10) : undefined,
            }, function (pErr, r) {
              if (pErr) {
                // Put the voucher back rather than lose the entry.
                var subIds = (lines || []).map(function (l) { return l.id; });
                sqldb.query("UPDATE mainvoucher_t SET d_in = 0 WHERE c_number = ?; UPDATE mainvoucher_subt SET d_in = 0 WHERE id IN (?)", [v.c_number, subIds.length ? subIds : [0]], function () {});
                failed.push(v.job_card_number + ' (' + (pErr.userMessage || pErr.message) + ')');
              } else done.push(v.job_card_number + ': voucher ' + v.c_number + ' -> ' + (r && r.posted) + ' ledger lines');
              nextPending();
            });
          });
        });
      };
      var backfill = function () {
        sqldb.query("SELECT vj.id, vj.job_card_number, vj.approval_remarks, vj.finish_remarks, " +
          "(SELECT DATE_FORMAT(MAX(s.action_at), '%Y-%m-%d') FROM job_approval_stages s WHERE s.job_card_id = vj.id AND s.action = 'approved') AS approved_at, " +
          "(SELECT s.action_by_name FROM job_approval_stages s WHERE s.job_card_id = vj.id AND s.action = 'approved' ORDER BY s.action_at DESC LIMIT 1) AS approved_by, " +
          "(SELECT s.action_by_id FROM job_approval_stages s WHERE s.job_card_id = vj.id AND s.action = 'approved' ORDER BY s.action_at DESC LIMIT 1) AS approved_by_id " +
          "FROM vehicle_jobs vj WHERE vj.state IN ('APPROVED', 'CLOSED') AND COALESCE(vj.d_in, 0) = 0 " +
          "AND EXISTS (SELECT 1 FROM job_approval_stages s WHERE s.job_card_id = vj.id AND s.action = 'approved') " +
          "AND NOT EXISTS (SELECT 1 FROM mainvoucher_t mv WHERE mv.source_type = 'job' AND mv.job_card_number = vj.job_card_number AND mv.d_in = 0) " +
          "AND NOT EXISTS (SELECT 1 FROM jobsheet_subt js WHERE js.c_number = vj.job_card_number AND js.d_in = 0) " +
          "AND EXISTS (SELECT 1 FROM job_ledger_entries le WHERE le.job_card_id = vj.id)", function (jErr, jobs) {
          if (jErr) return callback(jErr);
          var k = 0;
          var nextJob = function () {
            if (k >= (jobs || []).length) {
              if (done.length || failed.length) console.log('[job sheet] ledger lines:', done.join('; ') || 'none', failed.length ? '| not done: ' + failed.join('; ') : '');
              return callback(null, { done: done, failed: failed });
            }
            var j = jobs[k++];
            sqldb.query("SELECT ledger_id, amount, entry_type FROM job_ledger_entries WHERE job_card_id = ? ORDER BY id", [String(j.id)], function (lErr, lines) {
              if (lErr) { failed.push(j.job_card_number + ' (' + lErr.message + ')'); return nextJob(); }
              var pick = function (t) { return (lines || []).filter(function (l) { return l.entry_type === t; }).map(function (l) { return { ledger_id: l.ledger_id, amount: l.amount }; }); };
              exports.postJobLedgerMdl({
                id: j.id, job_card_number: j.job_card_number,
                voucher_blocks: [{ description: j.approval_remarks || j.finish_remarks || '', debit: pick('debit'), credit: pick('credit') }],
                user_name: j.approved_by || '', user_id: j.approved_by_id || 0,
                voucher_date: j.approved_at ? String(j.approved_at).slice(0, 10) : undefined,
              }, function (pErr, r) {
                if (pErr) failed.push(j.job_card_number + ' (' + (pErr.userMessage || pErr.message) + ')');
                else if (r && r.posted) done.push(j.job_card_number + ' -> ' + r.posted + ' ledger lines (' + r.date + ')');
                nextJob();
              });
            });
          };
          nextJob();
        });
      };
      nextPending();
    });
  });
};
setTimeout(function () {
  exports.migrateJobVouchersToLedger(function (err) { if (err) console.log('[job sheet] migration failed:', err.message); });
}, 25000).unref();

exports.updateJobVoucherMdl = function (data, callback) {
  var moment = require('moment');
  var curDate = moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
  var vDate   = moment().utcOffset('+05:30').format('YYYY-MM-DD');
  var c_number = data.c_number;
  var block   = (data.voucher_blocks || [])[0] || {};
  var debitEntries  = (block.debit  || []).filter(function (e) { return e.ledger_id && e.amount; });
  var creditEntries = (block.credit || []).filter(function (e) { return e.ledger_id && e.amount; });
  var totalAmt = debitEntries.reduce(function (s, e) { return s + (parseFloat(e.amount) || 0); }, 0);
  var descText = (block.description || data.description || '').replace(/'/g, "''");
  var userId   = data.user_id || 0;
  var userName = (data.user_name || '').replace(/'/g, "''");

  // 1. Soft-delete existing sub rows
  dbutil.execupdateQuery(sqldb,
    "UPDATE mainvoucher_subt SET d_in=1 WHERE c_number='" + c_number + "' AND d_in=0",
    [], 'updateJobVoucherDelete',
    function (err) {
      if (err) return callback(err);

      // 2. Get main row's id for lastinsert_id reference
      dbutil.execupdateQuery(sqldb,
        "SELECT id FROM mainvoucher_t WHERE c_number='" + c_number + "' AND d_in=0 LIMIT 1",
        [], 'updateJobVoucherGetMain',
        function (err, rows) {
          if (err) return callback(err);
          var lastId = rows && rows[0] ? rows[0].id : 0;

          // 3. Update mainvoucher_t header
          dbutil.execupdateQuery(sqldb,
            "UPDATE mainvoucher_t SET description='" + descText + "', creditanddebitamount=" + totalAmt + " WHERE c_number='" + c_number + "' AND d_in=0",
            [], 'updateJobVoucherMain',
            function (err) {
              if (err) return callback(err);

              // 4. Insert new subt rows
              var allEntries = [];
              debitEntries.forEach(function (e) {
                allEntries.push({ lastinsert_id: lastId, account_type: 'Debit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, i_ts: curDate, description: descText, creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: userId, d_in: 0 });
              });
              creditEntries.forEach(function (e) {
                allEntries.push({ lastinsert_id: lastId, account_type: 'Credit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, i_ts: curDate, description: descText, creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: userId, d_in: 0 });
              });

              if (allEntries.length === 0) return callback(null, { status: 200 });
              var si = 0;
              var insertNext = function () {
                if (si >= allEntries.length) return callback(null, { status: 200 });
                dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_subt SET ?', allEntries[si], 'updateJobVoucherSub', function (err) {
                  if (err) return callback(err);
                  si++; insertNext();
                });
              };
              insertNext();
            }
          );
        }
      );
    }
  );
};

exports.changeJobSatusMdl = function (data, callback) {
  var cntxtDtls = "changeJobSatusMdl";
  var allowed = ['OPEN', 'FINISHED', 'APPROVED', 'REJECTED', 'CLOSED'];
  var newState = allowed.includes(data.state) ? data.state : 'CLOSED';
  var jobId     = String(data.id || '').replace(/'/g, "''");
  var jobNum    = (data.job_card_number || '').replace(/'/g, "''");
  var totalAmt  = parseFloat(data.total_amount) || 0;
  var QRY_TO_EXEC = `
    CREATE TABLE IF NOT EXISTS job_ledger_entries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      job_card_id VARCHAR(100),
      job_card_number VARCHAR(100),
      ledger_id INT,
      amount DECIMAL(12,2),
      entry_type ENUM('debit','credit'),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;

  if (newState === 'FINISHED') {
    var remarks      = (data.finish_remarks || '').replace(/'/g, "''");
    var repeat       = data.is_repeated_job ? 1 : 0;
    var nextDate     = (data.next_job_date && data.next_job_date !== 'null') ? `'${data.next_job_date}'` : 'NULL';
    var finishById   = (data.user_id   || '0').toString().replace(/'/g, "''");
    var finishByName = (data.user_name || '').replace(/'/g, "''");
    QRY_TO_EXEC += `UPDATE vehicle_jobs SET state='FINISHED', current_stage='finished', finish_remarks='${remarks}', is_repeated_job=${repeat}, next_job_date=${nextDate}, amount='${totalAmt}' WHERE id='${jobId}';`;
    QRY_TO_EXEC += `INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks, d_in) VALUES ('${jobId}', '${jobNum}', 'technician', 'finished', '${finishById}', '${finishByName}', '${data.updated_date || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss')}', '${remarks}', 0);`;
  } else if (newState === 'APPROVED') {
    var approvalRemarks  = (data.approval_remarks || '').replace(/'/g, "''");
    var approveById      = (data.user_id   || '0').toString().replace(/'/g, "''");
    var approveByName    = (data.user_name || '').replace(/'/g, "''");
    QRY_TO_EXEC += `UPDATE vehicle_jobs SET state='APPROVED', current_stage='approved', approval_remarks='${approvalRemarks}', amount='${totalAmt}' WHERE id='${jobId}';`;
    QRY_TO_EXEC += `INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks, d_in) VALUES ('${jobId}', '${jobNum}', 'manager', 'approved', '${approveById}', '${approveByName}', '${data.updated_date || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss')}', '${approvalRemarks}', 0);`;
  } else if (newState === 'REJECTED') {
    var rejectRemarks  = (data.remarks || '').replace(/'/g, "''");
    var rejectById     = (data.user_id   || '0').toString().replace(/'/g, "''");
    var rejectByName   = (data.user_name || '').replace(/'/g, "''");
    QRY_TO_EXEC += `UPDATE vehicle_jobs SET state='REJECTED', current_stage='rejected' WHERE id='${jobId}';`;
    QRY_TO_EXEC += `INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks, d_in) VALUES ('${jobId}', '${jobNum}', 'manager', 'rejected', '${rejectById}', '${rejectByName}', '${data.updated_date || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss')}', '${rejectRemarks}', 0);`;
  } else {
    QRY_TO_EXEC += `UPDATE vehicle_jobs SET state='${newState}' WHERE id='${jobId}';`;
  }

  if (newState === 'FINISHED' || newState === 'APPROVED') {
    var partCount = (data.parts || []).filter(function(p) { return p.part_id; }).length;
    var ledgerDebitCount = 0, ledgerCreditCount = 0;
    (data.voucher_blocks || []).forEach(function(b) {
      ledgerDebitCount  += (b.debit  || []).filter(function(e) { return e.ledger_id; }).length;
      ledgerCreditCount += (b.credit || []).filter(function(e) { return e.ledger_id; }).length;
    });
    console.log('[changeJobSatus] saving', newState, '| jobId:', jobId, '| parts:', partCount, '| debit ledgers:', ledgerDebitCount, '| credit ledgers:', ledgerCreditCount);
    // Save parts
    QRY_TO_EXEC += `UPDATE job_parts_used SET d_in = 2 WHERE job_card_id = '${jobId}';`;
    (data.parts || []).filter(function(p) { return p.part_id; }).forEach(function(p) {
      var pId   = String(p.part_id || '').replace(/'/g, "''");
      var pQty  = parseFloat(p.qty)  || 1;
      var pRate = parseFloat(p.rate) || 0;
      var pAmt  = parseFloat(p.amount) || (pQty * pRate);
      QRY_TO_EXEC += `INSERT INTO job_parts_used (job_card_id, job_card_number, part_id, amount, qty, rate) VALUES ('${jobId}', '${jobNum}', '${pId}', '${pAmt}', '${pQty}', '${pRate}');`;
    });
    // Save ledger entries from voucher blocks
    QRY_TO_EXEC += `DELETE FROM job_ledger_entries WHERE job_card_id = '${jobId}';`;
    (data.voucher_blocks || []).forEach(function(block) {
      (block.debit || []).filter(function(e) { return e.ledger_id; }).forEach(function(e) {
        QRY_TO_EXEC += `INSERT INTO job_ledger_entries (job_card_id, job_card_number, ledger_id, amount, entry_type) VALUES ('${jobId}', '${jobNum}', '${e.ledger_id}', '${parseFloat(e.amount)||0}', 'debit');`;
      });
      (block.credit || []).filter(function(e) { return e.ledger_id; }).forEach(function(e) {
        QRY_TO_EXEC += `INSERT INTO job_ledger_entries (job_card_id, job_card_number, ledger_id, amount, entry_type) VALUES ('${jobId}', '${jobNum}', '${e.ledger_id}', '${parseFloat(e.amount)||0}', 'credit');`;
      });
    });
  }

  let m = [];

  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      m,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getJobStageDataMdl = function (data, callback) {
  var jobId = String(data.id || '').replace(/'/g, "''");
  var QRY_TO_EXEC = `
    SELECT jp.part_id, jp.amount, jp.qty, jp.rate, pm.part_name
    FROM job_parts_used jp
    LEFT JOIN parts_master pm ON pm.part_id = jp.part_id
    WHERE jp.job_card_id = '${jobId}' AND COALESCE(jp.d_in, 0) != 2;

    SELECT jle.ledger_id, jle.amount, jle.entry_type, ms.temple_name AS ledger_name
    FROM job_ledger_entries jle
    LEFT JOIN mainmasterssubchildtwo ms ON ms.id = jle.ledger_id
    WHERE jle.job_card_id = '${jobId}';
  `;
  dbutil.execQuery(sqldb, QRY_TO_EXEC, 'getJobStageDataMdl', function (err, results) {
    if (err) return callback(err);
    callback(null, { parts: (results && results[0]) || [], ledgers: (results && results[1]) || [] });
  });
};

exports.getScheduledJobsMdl = function (data, callback) {
  var QRY_TO_EXEC = `
    SELECT vj.*,
      COALESCE(NULLIF(dr.nickname, ''), dr.driver_name, '') AS driver_name,
      rc.name AS repair_category_name,
      (SELECT GROUP_CONCAT(rc2.name ORDER BY jc2.id SEPARATOR ', ')
       FROM job_categories jc2
       JOIN repair_category rc2 ON rc2.id = jc2.category_id
       WHERE jc2.job_card_id = vj.id AND jc2.d_in = 0) AS all_categories,
      DATEDIFF(vj.next_job_date, CURDATE()) AS days_until,
      (SELECT rem.ref_number FROM service_reminders rem WHERE rem.source_job_card_id = vj.id AND rem.d_in = 0 ORDER BY rem.id DESC LIMIT 1) AS generated_reminder_ref,
      (SELECT rem.job_card_number FROM service_reminders rem WHERE rem.source_job_card_id = vj.id AND rem.d_in = 0 ORDER BY rem.id DESC LIMIT 1) AS generated_job_number
    FROM vehicle_jobs vj
    LEFT JOIN driver_register dr ON dr.id = vj.reported_driver_id
    LEFT JOIN repair_category rc ON rc.id = vj.repair_category_id
    WHERE vj.d_in = 0
      AND (
        (vj.is_repeated_job = 1 AND vj.next_job_date IS NOT NULL)
        OR vj.insertion_type = 'Automatic'
      )
    ORDER BY vj.next_job_date ASC, vj.id DESC
  `;
  dbutil.execQuery(sqldb, QRY_TO_EXEC, 'getScheduledJobsMdl', callback);
};

exports.getRepeatJobsMdl = function (data, callback) {
  var QRY_TO_EXEC = `
    SELECT vj.*,
      COALESCE(NULLIF(dr.nickname, ''), dr.driver_name, '') AS driver_name,
      sr.fullName AS staff_name,
      rc.name AS repair_category_name,
      (SELECT GROUP_CONCAT(rc2.name ORDER BY jc2.id SEPARATOR ', ')
       FROM job_categories jc2
       JOIN repair_category rc2 ON rc2.id = jc2.category_id
       WHERE jc2.job_card_id = vj.id AND jc2.d_in = 0) AS all_categories,
      DATEDIFF(vj.next_job_date, CURDATE()) AS days_until,
      COALESCE((SELECT SUM(jp.amount) FROM job_parts_used jp WHERE jp.job_card_id = vj.id AND jp.d_in = 0), vj.amount, 0) AS total_amount,
      (SELECT rem.ref_number FROM service_reminders rem WHERE rem.source_job_card_id = vj.id AND rem.d_in = 0 ORDER BY rem.id DESC LIMIT 1) AS generated_reminder_ref,
      (SELECT rem.status FROM service_reminders rem WHERE rem.source_job_card_id = vj.id AND rem.d_in = 0 ORDER BY rem.id DESC LIMIT 1) AS generated_reminder_status,
      (SELECT rem.job_card_number FROM service_reminders rem WHERE rem.source_job_card_id = vj.id AND rem.d_in = 0 ORDER BY rem.id DESC LIMIT 1) AS generated_job_number
    FROM vehicle_jobs vj
    LEFT JOIN driver_register dr ON dr.id = vj.reported_driver_id
    LEFT JOIN repair_category rc ON rc.id = vj.repair_category_id
    LEFT JOIN staff_register sr ON sr.id = vj.assigned_to
    WHERE vj.d_in = 0 AND vj.is_repeated_job = 1
    ORDER BY
      CASE WHEN vj.next_job_date IS NULL THEN 1 ELSE 0 END,
      vj.next_job_date ASC,
      vj.id DESC
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], 'getRepeatJobsMdl', callback);
};

exports.checkJobPermissionMdl = function (data, callback) {
  var userId   = data.user_id   || 0;
  var QRY_TO_EXEC = `
    SELECT
      MAX(CASE WHEN (sm.id = 200 OR ((ur.role_id IN (3,5) OR (ur.user_id IS NULL AND u.role_type IN (0,1))) AND sm.id = 63))
        AND p.can_view = 1 AND ${approveCol.present ? 'p.can_approve = 1' : '(p.can_add = 1 OR p.can_edit = 1)'} THEN 1 ELSE 0 END) AS can_approve,
      MAX(CASE WHEN (sm.id = 201 OR ((ur.role_id IN (3,5) OR (ur.user_id IS NULL AND u.role_type IN (0,1))) AND sm.id = 63))
        AND p.can_view = 1 AND ${approveCol.present ? 'p.can_approve = 1' : '(p.can_add = 1 OR p.can_edit = 1)'} THEN 1 ELSE 0 END) AS can_complete
    FROM (
      SELECT p.user_id,p.module_id,p.sub_module_id,p.can_view,p.can_add,p.can_edit,p.can_approve,p.d_in
      FROM permissions p WHERE p.d_in=0 AND NOT EXISTS (SELECT 1 FROM app_user_roles ur WHERE ur.user_id=p.user_id)
      UNION ALL
      SELECT ur.user_id,rp.module_id,rp.sub_module_id,rp.can_view,rp.can_add,rp.can_edit,rp.can_approve,0 AS d_in
      FROM app_user_roles ur JOIN app_role_permissions rp ON rp.role_id=ur.role_id
    ) p
    JOIN users u ON u.id = p.user_id AND u.d_in = 0
    LEFT JOIN app_user_roles ur ON ur.user_id=u.id
    JOIN sub_modules sm ON sm.id = p.sub_module_id
    WHERE p.user_id = ? AND sm.module_id = 19 AND sm.d_in = 0 AND p.d_in = 0
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [userId], 'checkJobPermissionMdl', function(err, results) {
    callback(err, results);
  });
};

exports.jobWorkflowActionMdl = function (data, callback) {
  const cntxtDtls = 'jobWorkflowActionMdl';
  const stageMap = { start: 'in_progress', submit: 'pending_manager', approve: 'manager_approved', reject: 'manager_rejected' };
  const actionLabels = { start: 'started', submit: 'submitted', approve: 'approved', reject: 'rejected' };
  const stageLabels  = { start: 'technician', submit: 'technician', approve: 'manager', reject: 'manager' };
  const newStage = stageMap[data.action];
  if (!newStage) return callback(new Error('Invalid action: ' + data.action));
  const safeRemarks = (data.remarks || '').replace(/'/g, "''");
  const safeName    = (data.user_name || '').replace(/'/g, "''");
  const QRY_TO_EXEC = `
    UPDATE vehicle_jobs SET current_stage = '${newStage}' WHERE id = '${data.job_card_id}';
    INSERT INTO job_approval_stages (job_card_id, job_card_number, stage, action, action_by_id, action_by_name, action_at, remarks)
    VALUES ('${data.job_card_id}', '${data.job_card_number}', '${stageLabels[data.action]}', '${actionLabels[data.action]}', '${data.user_id || 0}', '${safeName}', '${data.updated_date || moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss')}', '${safeRemarks}');
  `;
  let m = [];
  if (callback && typeof callback === 'function')
    dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls);
};

exports.getJobApprovalHistoryMdl = function (data, callback) {
  const cntxtDtls = 'getJobApprovalHistoryMdl';
  const QRY_TO_EXEC = `SELECT * FROM job_approval_stages WHERE job_card_id = '${data.job_card_id}' AND d_in = 0 ORDER BY action_at ASC;`;
  if (callback && typeof callback === 'function')
    dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls, function (err, results) { callback(err, results); });
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getJobFullHistoryMdl = function (data, callback) {
  var jobId = String(data.id || '').replace(/'/g, "''");
  var QRY_TO_EXEC = `
    SELECT vj.id, vj.job_date, vj.created_at, vj.created_by,
           vj.state, vj.current_stage,
           vj.finish_remarks, vj.approval_remarks,
           vj.amount, vj.vehicle_number, vj.odometer_reading,
           vj.is_repeated_job, vj.next_job_date,
           COALESCE(NULLIF(d.nickname, ''), d.driver_name, '') AS driver_name
    FROM vehicle_jobs vj
    LEFT JOIN driver_register d ON d.id = vj.reported_driver_id
    WHERE vj.id = '${jobId}';

    SELECT s.id, s.stage, s.action, s.action_by_id, s.action_by_name, s.action_at, s.remarks
    FROM job_approval_stages s
    WHERE s.job_card_id = '${jobId}' AND s.d_in = 0
    ORDER BY s.action_at ASC;

    SELECT jp.id, jp.part_id, jp.amount, jp.qty, jp.rate, jp.d_in, pm.part_name
    FROM job_parts_used jp
    LEFT JOIN parts_master pm ON pm.part_id = jp.part_id
    WHERE jp.job_card_id = '${jobId}'
    ORDER BY jp.id ASC;

    SELECT jle.id, jle.ledger_id, jle.amount, jle.entry_type,
           ms.temple_name AS ledger_name
    FROM job_ledger_entries jle
    LEFT JOIN mainmasterssubchildtwo ms ON ms.id = jle.ledger_id
    WHERE jle.job_card_id = '${jobId}'
    ORDER BY jle.id ASC;
  `;
  dbutil.execQuery(sqldb, QRY_TO_EXEC, 'getJobFullHistoryMdl', function (err, results) {
    if (err) return callback(err);
    callback(null, {
      job:     (results[0] || [])[0] || {},
      stages:  results[1] || [],
      parts:   results[2] || [],
      ledgers: results[3] || [],
    });
  });
};

// Garage Extension: Service Reminders, Tyre Management, Battery Management -------------------------------------------------------------------------------

// ── Service Reminders ───────────────────────────────────────────────────────
exports.getServiceRemindersMdl = function (data, callback) {
  var cntxtDtls = "getServiceRemindersMdl";
  // Urgent reminders (< 10,000 km remaining to the due odometer, or due within
  // the next 10 days) are pinned above the rest, which keep the previous
  // nearest-due-date-first ordering.
  var QRY_TO_EXEC = `
    SELECT sr.*,
      (sr.due_odometer - b.odometer) AS km_remaining,
      DATEDIFF(sr.due_date, CURDATE()) AS days_remaining,
      (sr.status != 'Completed' AND (
        (sr.due_odometer IS NOT NULL AND b.odometer IS NOT NULL AND (sr.due_odometer - b.odometer) < 10000)
        OR (sr.due_date IS NOT NULL AND DATEDIFF(sr.due_date, CURDATE()) BETWEEN 0 AND 10)
      )) AS is_urgent
    FROM service_reminders sr
    LEFT JOIN busses b ON b.bus_no = sr.vehicle_number
    WHERE sr.d_in = 0
    ORDER BY is_urgent DESC, sr.due_date IS NULL, sr.due_date ASC, sr.id DESC
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.todayReminderCountMdl = function (callback) {
  var cntxtDtls = "todayReminderCountMdl";
  var QRY_TO_EXEC = `SELECT COUNT(*) as cnt FROM service_reminders WHERE ref_number LIKE CONCAT('S', DATE_FORMAT(CURDATE(), '%y%m%d'), '%')`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addServiceReminderMdl = function (data, callback) {
  var cntxtDtls = "addServiceReminderMdl";
  var QRY_TO_EXEC = `INSERT INTO service_reminders
    (ref_number, vehicle_number, reminder_type, due_date, due_odometer, last_done_odometer, remarks, is_repeating, repeat_interval, repeat_unit, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  var m = [
    data.ref_number || null, data.vehicle_number, data.reminder_type, data.due_date || null, data.due_odometer || null,
    data.last_done_odometer || null, data.remarks || '', data.is_repeating ? 1 : 0, data.repeat_interval || null, data.repeat_unit || null,
    data.user_id || '', data.usr_nm || '',
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.editServiceReminderMdl = function (data, callback) {
  var cntxtDtls = "editServiceReminderMdl";
  var QRY_TO_EXEC = `UPDATE service_reminders SET vehicle_number=?, reminder_type=?, due_date=?, due_odometer=?, remarks=?, is_repeating=?, repeat_interval=?, repeat_unit=? WHERE id=?`;
  var m = [
    data.vehicle_number, data.reminder_type, data.due_date || null, data.due_odometer || null, data.remarks || '',
    data.is_repeating ? 1 : 0, data.repeat_interval || null, data.repeat_unit || null, data.id,
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.getServiceReminderByIdMdl = function (id, callback) {
  var cntxtDtls = "getServiceReminderByIdMdl";
  var QRY_TO_EXEC = `SELECT * FROM service_reminders WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [id], cntxtDtls, callback);
};

exports.completeServiceReminderMdl = function (data, callback) {
  var cntxtDtls = "completeServiceReminderMdl";
  var QRY_TO_EXEC = `UPDATE service_reminders SET status='Completed', last_done_date=?, last_done_odometer=?, completed_at=NOW() WHERE id=?`;
  var m = [data.last_done_date || null, data.last_done_odometer || null, data.id];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

exports.deleteServiceReminderMdl = function (data, callback) {
  var cntxtDtls = "deleteServiceReminderMdl";
  var QRY_TO_EXEC = `UPDATE service_reminders SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

exports.linkJobCardToReminderMdl = function (data, callback) {
  var cntxtDtls = "linkJobCardToReminderMdl";
  var QRY_TO_EXEC = `UPDATE service_reminders SET job_card_number=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.job_card_number, data.id], cntxtDtls, callback);
};

// ── Tyre Inventory ───────────────────────────────────────────────────────────
// voucher_status is the approval state of the purchase voucher raised for the
// tyre: 0 pending, 1 approved, 2 rejected. NULL when the tyre was saved without
// any ledger lines, which raises no voucher at all (see addTyreInventoryMdl) -
// those tyres stay usable, so callers must treat NULL as "not blockable", not as
// "rejected". Same subquery shape as the trip_created listings use.
exports.getTyreInventoryMdl = function (data, callback) {
  var cntxtDtls = "getTyreInventoryMdl";
  var QRY_TO_EXEC = `
    SELECT tm.*, tv.vendor_name,
      (SELECT GROUP_CONCAT(CONCAT(mvs.account_type, ': ', mvs.expensives, ' ₹', mvs.amount) SEPARATOR ' | ')
       FROM mainvoucher_subt mvs WHERE mvs.c_number = tm.voucher_number AND mvs.d_in=0) AS ledger_summary,
      (SELECT mv.status FROM mainvoucher_t mv WHERE mv.c_number = tm.voucher_number AND mv.d_in=0 ORDER BY mv.id DESC LIMIT 1) AS voucher_status
    FROM tyre_master tm
    LEFT JOIN tyre_vendors tv ON tv.id = tm.vendor_id
    WHERE tm.d_in=0 ORDER BY tm.id DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

// Builds the debit/credit rows for a tyre voucher, dropping incomplete lines
// (mirrors _batteryVoucherRows).
function _tyreVoucherRows(debit, credit) {
  return {
    debit:  (debit  || []).filter(function (e) { return e.ledger_id && e.amount; }),
    credit: (credit || []).filter(function (e) { return e.ledger_id && e.amount; }),
  };
}

// Creates the accounting voucher for a standalone tyre purchase's debit/credit
// ledger entries. Mirrors createBatteryVoucherMdl, tagged source_type='tyre' so
// Voucher Approvals can show it came from Tyre Inventory.
exports.createTyreVoucherMdl = function (data, callback) {
  var moment   = require('moment');
  var curDate  = moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
  var vDate    = moment().utcOffset('+05:30').format('YYYY-MM-DD');
  var datePart = moment().utcOffset('+05:30').format('YYMMDD');
  var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
  if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, null);

  dbutil.execupdateQuery(sqldb, `SELECT COUNT(*) as cnt FROM mainvoucher_t WHERE DATE(i_ts) = CURDATE()`, [], 'tyreVoucherCount', function (err, countRes) {
    if (err) return callback(err);
    var baseCount = countRes && countRes[0] ? (parseInt(countRes[0].cnt) || 0) : 0;
    var c_number  = 'V' + datePart + String(baseCount + 1).padStart(3, '0');
    var c_id      = baseCount + 1;
    var totalAmt  = rows.debit.reduce(function (s, e) { return s + (parseFloat(e.amount) || 0); }, 0);
    var descText  = ((data.description || '') + ' [Tyre: ' + (data.tyre_code || '') + ']').trim();

    var mainRec = {
      description: descText, name: data.entry_by || '', valueDate: vDate,
      vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, i_ts: curDate,
      vouchertype: 'Journal', voucherdate: vDate, c_number: c_number, c_id: c_id,
      entry_by: data.entry_by || '', user_id: data.user_id || 0, d_in: 0, status: 0,
      source_type: 'tyre', tyre_code: data.tyre_code || '',
    };

    dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_t SET ?', mainRec, 'tyreVoucherMain', function (err, result) {
      if (err) return callback(err);
      var lastId = result.insertId;
      var subRows = [];
      rows.debit.forEach(function (e) {
        subRows.push({ lastinsert_id: lastId, account_type: 'Debit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, c_id: c_id, i_ts: curDate, description: descText, vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0, status: 0 });
      });
      rows.credit.forEach(function (e) {
        subRows.push({ lastinsert_id: lastId, account_type: 'Credit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, c_id: c_id, i_ts: curDate, description: descText, vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0, status: 0 });
      });

      var si = 0;
      var insertNext = function () {
        if (si >= subRows.length) return callback(null, c_number);
        dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_subt SET ?', subRows[si], 'tyreVoucherSub', function (err) {
          if (err) return callback(err);
          si++; insertNext();
        });
      };
      insertNext();
    });
  });
};

exports.addTyreInventoryMdl = function (data, callback) {
  var cntxtDtls = "addTyreInventoryMdl";
  var QRY_TO_EXEC = `INSERT INTO tyre_master
    (tyre_code, brand, size, serial_no, vendor_id, purchase_date, cost, status, remarks, created_by_id, created_by_name)
    VALUES (
      CONCAT('TYR-', LPAD((SELECT COALESCE(MAX(CAST(SUBSTRING(tyre_code, 5) AS UNSIGNED)), 0) + 1 FROM (SELECT tyre_code FROM tyre_master WHERE tyre_code REGEXP '^TYR-[0-9]+$') t), 4, '0')),
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )`;
  var m = [
    data.brand || '', data.size || '', data.serial_no || '', data.vendor_id || null, data.purchase_date || null,
    data.cost || 0, data.status || 'In Stock', data.remarks || '',
    data.user_id || '', data.usr_nm || '',
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
    if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);

    var tyreId = result.insertId;
    sqldb.query('SELECT tyre_code FROM tyre_master WHERE id=?', [tyreId], function (selErr, trows) {
      var tyreCode = (!selErr && trows && trows[0]) ? trows[0].tyre_code : '';
      exports.createTyreVoucherMdl({
        tyre_code: tyreCode, description: data.ledger_description,
        debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
        entry_by: data.usr_nm, user_id: data.user_id,
      }, function (vErr, voucherNumber) {
        if (vErr) { console.log('[addTyreInventoryMdl] voucher creation failed:', vErr.message || vErr); return callback(null, result); }
        if (!voucherNumber) return callback(null, result);
        dbutil.execupdateQuery(sqldb, `UPDATE tyre_master SET voucher_number=? WHERE id=?`, [voucherNumber, tyreId], 'addTyreLinkVoucher', function () {
          callback(null, result);
        });
      });
    });
  });
};

// Edits a tyre's core fields. When called with debit_ledgers/credit_ledgers
// (e.g. from the Scrap Tyre flow) it also raises a Journal voucher moving the
// tyre's value into the relevant stock ledger — mirrors addTyreInventoryMdl.
exports.editTyreInventoryMdl = function (data, callback) {
  var cntxtDtls = "editTyreInventoryMdl";
  var QRY_TO_EXEC = `UPDATE tyre_master SET brand=?, size=?, serial_no=?, vendor_id=?, purchase_date=?, cost=?, status=?, remarks=? WHERE id=?`;
  var m = [data.brand || '', data.size || '', data.serial_no || '', data.vendor_id || null, data.purchase_date || null, data.cost || 0, data.status || 'In Stock', data.remarks || '', data.id];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
    if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);
    exports.createTyreVoucherMdl({
      debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
      description: data.ledger_description || 'Tyre scrapped', tyre_code: data.tyre_code || '',
      entry_by: data.usr_nm || '', user_id: data.user_id || 0,
    }, function (vErr) {
      if (vErr) console.log('[editTyreInventoryMdl] voucher creation failed:', vErr.message || vErr);
      callback(null, result);
    });
  });
};

exports.deleteTyreInventoryMdl = function (data, callback) {
  var cntxtDtls = "deleteTyreInventoryMdl";
  var QRY_TO_EXEC = `UPDATE tyre_master SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// Bulk-marks the selected tyres as Sold in one go and, when called with
// debit_ledgers/credit_ledgers, raises a single combined Journal voucher for
// the whole sale — mirrors editTyreInventoryMdl's scrap voucher, but one
// voucher covering every tyre instead of one per tyre.
exports.sellTyresMdl = function (data, callback) {
  var cntxtDtls = "sellTyresMdl";
  var ids = (data.tyre_ids || []).map(function (v) { return parseInt(v, 10); }).filter(function (v) { return !isNaN(v); });
  if (ids.length === 0) return callback(new Error('No tyres selected'));
  var placeholders = ids.map(function () { return '?'; }).join(',');
  var QRY_TO_EXEC = `UPDATE tyre_master SET status='Sold' WHERE id IN (${placeholders})`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, ids, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
    if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);
    exports.createTyreVoucherMdl({
      debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
      description: data.ledger_description || 'Tyre sale', tyre_code: data.tyre_code || '',
      entry_by: data.usr_nm || '', user_id: data.user_id || 0,
    }, function (vErr) {
      if (vErr) console.log('[sellTyresMdl] voucher creation failed:', vErr.message || vErr);
      callback(null, result);
    });
  });
};

// ── Tyre Vendors ─────────────────────────────────────────────────────────────
exports.getTyreVendorsMdl = function (data, callback) {
  var cntxtDtls = "getTyreVendorsMdl";
  var QRY_TO_EXEC = `SELECT * FROM tyre_vendors WHERE d_in=0 ORDER BY vendor_name ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addTyreVendorMdl = function (data, callback) {
  var cntxtDtls = "addTyreVendorMdl";
  var QRY_TO_EXEC = `INSERT INTO tyre_vendors (vendor_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.vendor_name], cntxtDtls, callback);
};

exports.editTyreVendorMdl = function (data, callback) {
  var cntxtDtls = "editTyreVendorMdl";
  var QRY_TO_EXEC = `UPDATE tyre_vendors SET vendor_name=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.vendor_name, data.id], cntxtDtls, callback);
};

exports.deleteTyreVendorMdl = function (data, callback) {
  var cntxtDtls = "deleteTyreVendorMdl";
  var QRY_TO_EXEC = `UPDATE tyre_vendors SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Tyre Sizes ───────────────────────────────────────────────────────────────
exports.getTyreSizesMdl = function (data, callback) {
  var cntxtDtls = "getTyreSizesMdl";
  var QRY_TO_EXEC = `SELECT * FROM tyre_sizes WHERE d_in=0 ORDER BY size_name ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addTyreSizeMdl = function (data, callback) {
  var cntxtDtls = "addTyreSizeMdl";
  var QRY_TO_EXEC = `INSERT INTO tyre_sizes (size_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.size_name], cntxtDtls, callback);
};

exports.editTyreSizeMdl = function (data, callback) {
  var cntxtDtls = "editTyreSizeMdl";
  var QRY_TO_EXEC = `UPDATE tyre_sizes SET size_name=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.size_name, data.id], cntxtDtls, callback);
};

exports.deleteTyreSizeMdl = function (data, callback) {
  var cntxtDtls = "deleteTyreSizeMdl";
  var QRY_TO_EXEC = `UPDATE tyre_sizes SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Tyre Makes ───────────────────────────────────────────────────────────────
exports.getTyreMakesMdl = function (data, callback) {
  var cntxtDtls = "getTyreMakesMdl";
  var QRY_TO_EXEC = `SELECT * FROM tyre_makes WHERE d_in=0 ORDER BY make_name ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addTyreMakeMdl = function (data, callback) {
  var cntxtDtls = "addTyreMakeMdl";
  var QRY_TO_EXEC = `INSERT INTO tyre_makes (make_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.make_name], cntxtDtls, callback);
};

exports.editTyreMakeMdl = function (data, callback) {
  var cntxtDtls = "editTyreMakeMdl";
  var QRY_TO_EXEC = `UPDATE tyre_makes SET make_name=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.make_name, data.id], cntxtDtls, callback);
};

exports.deleteTyreMakeMdl = function (data, callback) {
  var cntxtDtls = "deleteTyreMakeMdl";
  var QRY_TO_EXEC = `UPDATE tyre_makes SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Tyre Retread Entry ───────────────────────────────────────────────────────
exports.getTyreRetreadsMdl = function (data, callback) {
  var cntxtDtls = "getTyreRetreadsMdl";
  var QRY_TO_EXEC = `
    SELECT trl.*, tm.tyre_code, tm.brand, tm.size, tm.serial_no, tv.vendor_name
    FROM tyre_retread_log trl
    JOIN tyre_master tm ON tm.id = trl.tyre_id
    LEFT JOIN tyre_vendors tv ON tv.id = trl.vendor_id
    WHERE trl.d_in=0
    ORDER BY trl.id DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

// Logs the retread and flips the tyre's status. When called with
// debit_ledgers/credit_ledgers it also raises a Journal voucher moving the
// tyre's value from "New Tyres In Stock" into "Retreading Tyres In Stock".
exports.addTyreRetreadMdl = function (data, callback) {
  var cntxtDtls = "addTyreRetreadMdl";
  var QRY_TO_EXEC = `
    INSERT INTO tyre_retread_log (tyre_id, retread_date, vendor_id, cost, remarks, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?);
    UPDATE tyre_master SET status='Retreaded' WHERE id=?;
  `;
  var m = [
    data.tyre_id, data.retread_date || null, data.vendor_id || null, data.cost || 0, data.remarks || '',
    data.user_id || '', data.usr_nm || '', data.tyre_id,
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
    if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);
    exports.createTyreVoucherMdl({
      debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
      description: data.ledger_description || 'Tyre sent for retreading', tyre_code: data.tyre_code || '',
      entry_by: data.usr_nm || '', user_id: data.user_id || 0,
    }, function (vErr) {
      if (vErr) console.log('[addTyreRetreadMdl] voucher creation failed:', vErr.message || vErr);
      callback(null, result);
    });
  });
};

exports.deleteTyreRetreadMdl = function (data, callback) {
  var cntxtDtls = "deleteTyreRetreadMdl";
  var QRY_TO_EXEC = `UPDATE tyre_retread_log SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Tyre Repair ──────────────────────────────────────────────────────────────
exports.getTyreRepairsMdl = function (data, callback) {
  var cntxtDtls = "getTyreRepairsMdl";
  var QRY_TO_EXEC = `
    SELECT trp.*, tm.tyre_code, tm.brand, tv.vendor_name
    FROM tyre_repair_log trp
    JOIN tyre_master tm ON tm.id = trp.tyre_id
    LEFT JOIN tyre_vendors tv ON tv.id = trp.vendor_id
    WHERE trp.d_in=0
    ORDER BY trp.id DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

// Logs the repair. When called with debit_ledgers/credit_ledgers it also
// raises a Journal voucher for the repair cost — mirrors addTyreRetreadMdl.
exports.addTyreRepairMdl = function (data, callback) {
  var cntxtDtls = "addTyreRepairMdl";
  var QRY_TO_EXEC = `
    INSERT INTO tyre_repair_log (tyre_id, repair_date, vehicle_number, odometer, repair_type, vendor_id, cost, remarks, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  var m = [
    data.tyre_id, data.repair_date || null, data.vehicle_number || null, data.odometer || null,
    data.repair_type || '', data.vendor_id || null,
    data.cost || 0, data.remarks || '', data.user_id || '', data.usr_nm || '',
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
    if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);
    exports.createTyreVoucherMdl({
      debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
      description: data.ledger_description || 'Tyre repair', tyre_code: data.tyre_code || '',
      vehicle_number: data.vehicle_number || '',
      entry_by: data.usr_nm || '', user_id: data.user_id || 0,
    }, function (vErr) {
      if (vErr) console.log('[addTyreRepairMdl] voucher creation failed:', vErr.message || vErr);
      callback(null, result);
    });
  });
};

exports.deleteTyreRepairMdl = function (data, callback) {
  var cntxtDtls = "deleteTyreRepairMdl";
  var QRY_TO_EXEC = `UPDATE tyre_repair_log SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Tyre Position ────────────────────────────────────────────────────────────
exports.getTyrePositionsMdl = function (data, callback) {
  var cntxtDtls = "getTyrePositionsMdl";
  var QRY_TO_EXEC = `
    SELECT tpl.*, tm.tyre_code, tm.brand, tm.size, tm.serial_no,
      (SELECT GROUP_CONCAT(CONCAT(mvs.account_type, ': ', mvs.expensives, ' ₹', mvs.amount) SEPARATOR ' | ')
       FROM mainvoucher_subt mvs WHERE mvs.c_number = tpl.voucher_number AND mvs.d_in=0) AS ledger_summary
    FROM tyre_position_log tpl
    JOIN tyre_master tm ON tm.id = tpl.tyre_id
    WHERE tpl.d_in=0 AND tpl.removed_date IS NULL
    ORDER BY tpl.id DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.assignTyrePositionMdl = function (data, callback) {
  var cntxtDtls = "assignTyrePositionMdl";
  var QRY_TO_EXEC = `
    INSERT INTO tyre_position_log (tyre_id, vehicle_number, position, odometer_at_fitting, fitted_date, remarks, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
  var m = [
    data.tyre_id, data.vehicle_number, data.position, data.odometer_at_fitting || null,
    data.fitted_date || null, data.remarks || '', data.user_id || '', data.usr_nm || '',
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var positionLogId = result.insertId;

    dbutil.execupdateQuery(
      sqldb,
      `UPDATE tyre_master SET status='In Use', current_vehicle_number=?, current_position=? WHERE id=?`,
      [data.vehicle_number, data.position, data.tyre_id],
      'assignTyrePositionUpdateTyre',
      function (updErr) {
        if (updErr) return callback(updErr, result);

        var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
        if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);

        exports.createTyreVoucherMdl({
          tyre_code: data.tyre_code, description: data.ledger_description || 'Tyre fitting',
          vehicle_number: data.vehicle_number,
          debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
          entry_by: data.usr_nm, user_id: data.user_id,
        }, function (vErr, voucherNumber) {
          if (vErr) { console.log('[assignTyrePositionMdl] voucher creation failed:', vErr.message || vErr); return callback(null, result); }
          if (!voucherNumber) return callback(null, result);
          dbutil.execupdateQuery(sqldb, `UPDATE tyre_position_log SET voucher_number=? WHERE id=?`, [voucherNumber, positionLogId], 'assignTyrePositionLinkVoucher', function () {
            callback(null, result);
          });
        });
      }
    );
  });
};

// Unmounts a tyre and puts it back into stock. Defaults to "In Stock", but
// callers (e.g. "Move to Store" on Tyre Movement) can pass new_status to land
// the tyre in a different bucket — "Pending Retread" for a worn tyre pulled
// off a bus, "Scrapped" if it's beyond use, etc.
exports.removeTyrePositionMdl = function (data, callback) {
  var cntxtDtls = "removeTyrePositionMdl";
  var QRY_TO_EXEC = `
    UPDATE tyre_position_log SET removed_date=? WHERE id=?;
    UPDATE tyre_master SET status=?, current_vehicle_number=NULL, current_position=NULL WHERE id=?;
  `;
  var m = [data.removed_date || null, data.id, data.new_status || 'In Stock', data.tyre_id];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

// Reclassifies a tyre that's already off any bus from one stock bucket to
// another (e.g. Pending Retread -> Scrapped) — the Stock-to-Stock leg of
// Tyre Movement, alongside Bus-to-Bus/Bus-to-Stock/Stock-to-Bus. Optionally
// raises a Journal voucher moving the tyre's value between stock ledgers.
exports.moveTyreStockMdl = function (data, callback) {
  var cntxtDtls = "moveTyreStockMdl";
  var QRY_TO_EXEC = `UPDATE tyre_master SET status=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.new_status || 'In Stock', data.tyre_id], cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var rows = _tyreVoucherRows(data.debit_ledgers, data.credit_ledgers);
    if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);
    exports.createTyreVoucherMdl({
      debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
      description: data.ledger_description || 'Tyre stock reclassification', tyre_code: data.tyre_code || '',
      entry_by: data.usr_nm || '', user_id: data.user_id || 0,
    }, function (vErr) {
      if (vErr) console.log('[moveTyreStockMdl] voucher creation failed:', vErr.message || vErr);
      callback(null, result);
    });
  });
};

// Full mount/unmount history (Tyre Movement report) — same as getTyrePositionsMdl
// but without the "currently mounted only" filter.
exports.getTyrePositionHistoryMdl = function (data, callback) {
  var cntxtDtls = "getTyrePositionHistoryMdl";
  var QRY_TO_EXEC = `
    SELECT tpl.*, tm.tyre_code, tm.brand, tm.size
    FROM tyre_position_log tpl
    JOIN tyre_master tm ON tm.id = tpl.tyre_id
    WHERE tpl.d_in=0
    ORDER BY tpl.id DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

// ── Battery Management ───────────────────────────────────────────────────────
exports.getBatteriesMdl = function (data, callback) {
  var cntxtDtls = "getBatteriesMdl";
  // install_date is a native DATE column; re-select it as a plain 'YYYY-MM-DD' string so
  // <input type="date"> can display it (a raw Date object JSON-serializes with a time part).
  var QRY_TO_EXEC = `SELECT *, DATE_FORMAT(install_date, '%Y-%m-%d') as install_date FROM battery_master WHERE d_in=0 ORDER BY id DESC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

function _batteryVoucherRows(debit, credit) {
  return {
    debit:  (debit  || []).filter(function (e) { return e.ledger_id && e.amount; }),
    credit: (credit || []).filter(function (e) { return e.ledger_id && e.amount; }),
  };
}

// Creates the accounting voucher for a battery's debit/credit ledger entries.
// Mirrors createGarageVouchersMdl but for a single non-repeating block, tagged
// source_type='battery' so Voucher Approvals can show it came from Battery Management.
exports.createBatteryVoucherMdl = function (data, callback) {
  var moment   = require('moment');
  var curDate  = moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
  var vDate    = moment().utcOffset('+05:30').format('YYYY-MM-DD');
  var datePart = moment().utcOffset('+05:30').format('YYMMDD');
  var rows = _batteryVoucherRows(data.debit_ledgers, data.credit_ledgers);
  if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, null);

  dbutil.execupdateQuery(sqldb, `SELECT COUNT(*) as cnt FROM mainvoucher_t WHERE DATE(i_ts) = CURDATE()`, [], 'batteryVoucherCount', function (err, countRes) {
    if (err) return callback(err);
    var baseCount = countRes && countRes[0] ? (parseInt(countRes[0].cnt) || 0) : 0;
    var c_number  = 'V' + datePart + String(baseCount + 1).padStart(3, '0');
    var c_id      = baseCount + 1;
    var totalAmt  = rows.debit.reduce(function (s, e) { return s + (parseFloat(e.amount) || 0); }, 0);
    var descText  = ((data.description || '') + ' [Battery: ' + (data.battery_code || '') + ']').trim();

    var mainRec = {
      description: descText, name: data.entry_by || '', valueDate: vDate,
      vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, i_ts: curDate,
      vouchertype: 'Journal', voucherdate: vDate, c_number: c_number, c_id: c_id,
      entry_by: data.entry_by || '', user_id: data.user_id || 0, d_in: 0, status: 0,
      source_type: 'battery', battery_code: data.battery_code || '',
    };

    dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_t SET ?', mainRec, 'batteryVoucherMain', function (err, result) {
      if (err) return callback(err);
      var lastId = result.insertId;
      var subRows = [];
      rows.debit.forEach(function (e) {
        subRows.push({ lastinsert_id: lastId, account_type: 'Debit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, c_id: c_id, i_ts: curDate, description: descText, vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0 });
      });
      rows.credit.forEach(function (e) {
        subRows.push({ lastinsert_id: lastId, account_type: 'Credit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, c_id: c_id, i_ts: curDate, description: descText, vehicleNo: data.vehicle_number || '', creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0 });
      });

      var si = 0;
      var insertNext = function () {
        if (si >= subRows.length) return callback(null, c_number);
        dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_subt SET ?', subRows[si], 'batteryVoucherSub', function (err) {
          if (err) return callback(err);
          si++; insertNext();
        });
      };
      insertNext();
    });
  });
};

exports.getTripVoucherNumberMdl = function (tripCNumber, callback) {
  dbutil.execupdateQuery(sqldb, `SELECT voucher_number FROM trip_created WHERE c_number = ? AND d_in = 0 LIMIT 1`, [tripCNumber], 'getTripVoucherNumberMdl', callback);
};

// Trip expenses no longer post a voucher - their ledger lines are the trip's own
// expensive_details rows, like a fuel entry's fuelentry_subt rows. A trip filed
// before that still points at a voucher; re-filing retires it (lines and header
// soft-deleted, link cleared) so the books read the trip's rewritten lines.
exports.voidTripVoucherMdl = function (voucherNumber, tripCNumber, callback) {
  dbutil.execupdateQuery(sqldb, `UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0`, [voucherNumber], 'voidTripVoucherSub', function (err) {
    if (err) return callback(err);
    dbutil.execupdateQuery(sqldb, `UPDATE mainvoucher_t SET d_in = 1 WHERE c_number = ? AND d_in = 0`, [voucherNumber], 'voidTripVoucherMain', function (err) {
      if (err) return callback(err);
      dbutil.execupdateQuery(sqldb, `UPDATE trip_created SET voucher_number = NULL WHERE c_number = ? AND d_in = 0`, [tripCNumber], 'voidTripVoucherLink', function (err) {
        callback(err);
      });
    });
  });
};

// Replaces the debit/credit lines of a battery's existing voucher (mirrors updateJobVoucherMdl).
exports.updateBatteryVoucherMdl = function (data, callback) {
  var moment  = require('moment');
  var curDate = moment().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
  var vDate   = moment().utcOffset('+05:30').format('YYYY-MM-DD');
  var c_number = data.voucher_number;
  var rows     = _batteryVoucherRows(data.debit_ledgers, data.credit_ledgers);
  var totalAmt = rows.debit.reduce(function (s, e) { return s + (parseFloat(e.amount) || 0); }, 0);
  var descText = ((data.description || '') + ' [Battery: ' + (data.battery_code || '') + ']').trim().replace(/'/g, "''");

  dbutil.execupdateQuery(sqldb,
    "UPDATE mainvoucher_subt SET d_in=1 WHERE c_number='" + c_number + "' AND d_in=0",
    [], 'batteryVoucherUpdDelete',
    function (err) {
      if (err) return callback(err);
      dbutil.execupdateQuery(sqldb,
        "UPDATE mainvoucher_t SET description='" + descText + "', creditanddebitamount=" + totalAmt + " WHERE c_number='" + c_number + "' AND d_in=0",
        [], 'batteryVoucherUpdMain',
        function (err) {
          if (err) return callback(err);
          var allEntries = [];
          rows.debit.forEach(function (e) {
            allEntries.push({ account_type: 'Debit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, i_ts: curDate, description: descText, creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0 });
          });
          rows.credit.forEach(function (e) {
            allEntries.push({ account_type: 'Credit Account', amount: parseFloat(e.amount) || 0, ledger_id: e.ledger_id, expensives: e.ledger_name || '', c_number: c_number, i_ts: curDate, description: descText, creditanddebitamount: totalAmt, vouchertype: 'Journal', voucherdate: vDate, user_id: data.user_id || 0, d_in: 0 });
          });
          if (allEntries.length === 0) return callback(null);
          var si = 0;
          var insertNext = function () {
            if (si >= allEntries.length) return callback(null);
            dbutil.sqlinjection(sqldb, 'INSERT INTO mainvoucher_subt SET ?', allEntries[si], 'batteryVoucherUpdSub', function (err) {
              if (err) return callback(err);
              si++; insertNext();
            });
          };
          insertNext();
        }
      );
    }
  );
};

// Reads back the debit/credit lines of a battery's linked voucher (for Edit prefill).
exports.getBatteryLedgersMdl = function (data, callback) {
  var cntxtDtls = "getBatteryLedgersMdl";
  var batteryId = parseInt(data.id) || 0;
  var QRY_TO_EXEC = `
    SELECT s.account_type, s.ledger_id, s.amount, ms.temple_name AS ledger_name
    FROM battery_master b
    JOIN mainvoucher_subt s ON s.c_number = b.voucher_number AND s.d_in = 0
    LEFT JOIN mainmasterssubchildtwo ms ON ms.id = s.ledger_id
    WHERE b.id = ${batteryId}
  `;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addBatteryMdl = function (data, callback) {
  var cntxtDtls = "addBatteryMdl";
  var QRY_TO_EXEC = `INSERT INTO battery_master
    (battery_code, brand, capacity_ah, vehicle_number, install_date, warranty_months, cost, status, remarks, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  var m = [
    data.battery_code, data.brand || '', data.capacity_ah || '', data.vehicle_number || null,
    data.install_date || null, data.warranty_months || null, data.cost || 0,
    data.status || 'Active', data.remarks || '', data.user_id || '', data.usr_nm || '',
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
    if (err) return callback(err, result);
    var batteryId = result.insertId;
    exports.createBatteryVoucherMdl({
      battery_code: data.battery_code, vehicle_number: data.vehicle_number, description: data.ledger_description,
      debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
      entry_by: data.usr_nm, user_id: data.user_id,
    }, function (vErr, voucherNumber) {
      if (vErr) { console.log('[addBatteryMdl] voucher creation failed:', vErr.message || vErr); return callback(null, result); }
      if (!voucherNumber) return callback(null, result);
      dbutil.execupdateQuery(sqldb, `UPDATE battery_master SET voucher_number=? WHERE id=?`, [voucherNumber, batteryId], 'addBatteryLinkVoucher', function () {
        callback(null, result);
      });
    });
  });
};

var BATTERY_FIELD_LABELS = {
  battery_code: 'Battery Code', brand: 'Brand', capacity_ah: 'Capacity', vehicle_number: 'Vehicle',
  install_date: 'Install Date', warranty_months: 'Warranty (months)', cost: 'Cost',
  status: 'Status', remarks: 'Remarks',
};

exports.editBatteryMdl = function (data, callback) {
  var cntxtDtls = "editBatteryMdl";
  var batteryId = parseInt(data.id) || 0;
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };

  var fieldValues = {
    battery_code: data.battery_code, brand: data.brand || '', capacity_ah: data.capacity_ah || '',
    vehicle_number: data.vehicle_number || '', install_date: data.install_date || '',
    warranty_months: data.warranty_months || '', cost: parseFloat(data.cost) || 0,
    status: data.status || 'Active', remarks: data.remarks || '',
  };

  // Re-select install_date as a plain string here too, so it compares equal to
  // fieldValues.install_date when unchanged instead of always logging as edited.
  sqldb.query(`SELECT *, DATE_FORMAT(install_date, '%Y-%m-%d') as install_date FROM battery_master WHERE id = ?`, [batteryId], function (selErr, brows) {
    var before = (!selErr && brows && brows[0]) ? brows[0] : {};

    var QRY_TO_EXEC = `UPDATE battery_master SET battery_code=?, brand=?, capacity_ah=?, vehicle_number=?, install_date=?, warranty_months=?, cost=?, status=?, remarks=? WHERE id=?`;
    var m = [
      fieldValues.battery_code, fieldValues.brand, fieldValues.capacity_ah, fieldValues.vehicle_number || null,
      fieldValues.install_date || null, fieldValues.warranty_months || null, fieldValues.cost,
      fieldValues.status, fieldValues.remarks, batteryId,
    ];
    dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, function (err, result) {
      if (err) return callback(err, result);

      var changes = [];
      Object.keys(fieldValues).forEach(function (k) {
        var oldV = before[k] == null ? '' : String(before[k]);
        var newV = fieldValues[k] == null ? '' : String(fieldValues[k]);
        if (oldV !== newV) changes.push(`${BATTERY_FIELD_LABELS[k] || k}: '${oldV || '—'}' -> '${newV || '—'}'`);
      });
      var logHistory = function (next) {
        if (changes.length === 0) return next();
        // The page sends the editor under `usr_nm`, not `usrnm` - reading the
        // wrong key logged every battery edit with a blank "changed by".
        var histQ = `INSERT INTO battery_edit_history (battery_id, battery_code, changes_note, changed_by_id, changed_by_name) VALUES ('${batteryId}', '${esc(fieldValues.battery_code)}', '${esc(changes.join('\n'))}', '${esc(data.userid || data.user_id)}', '${esc(data.usrnm || data.usr_nm)}')`;
        sqldb.query(histQ, function (histErr) {
          if (histErr) console.log('[editBatteryMdl] history log error:', histErr.message);
          next();
        });
      };

      logHistory(function () {
        var rows = _batteryVoucherRows(data.debit_ledgers, data.credit_ledgers);
        if (rows.debit.length === 0 && rows.credit.length === 0) return callback(null, result);

        if (data.voucher_number) {
          exports.updateBatteryVoucherMdl({
            voucher_number: data.voucher_number, battery_code: data.battery_code, description: data.ledger_description,
            debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers, user_id: data.user_id,
          }, function (vErr) {
            if (vErr) console.log('[editBatteryMdl] voucher update failed:', vErr.message || vErr);
            callback(null, result);
          });
        } else {
          exports.createBatteryVoucherMdl({
            battery_code: data.battery_code, vehicle_number: data.vehicle_number, description: data.ledger_description,
            debit_ledgers: data.debit_ledgers, credit_ledgers: data.credit_ledgers,
            entry_by: data.usr_nm, user_id: data.user_id,
          }, function (vErr, voucherNumber) {
            if (vErr || !voucherNumber) { if (vErr) console.log('[editBatteryMdl] voucher creation failed:', vErr.message || vErr); return callback(null, result); }
            dbutil.execupdateQuery(sqldb, `UPDATE battery_master SET voucher_number=? WHERE id=?`, [voucherNumber, batteryId], 'editBatteryLinkVoucher', function () {
              callback(null, result);
            });
          });
        }
      });
    });
  });
};

exports.deleteBatteryMdl = function (data, callback) {
  var cntxtDtls = "deleteBatteryMdl";
  var QRY_TO_EXEC = `UPDATE battery_master SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

exports.getBatteryHistoryMdl = function (data, callback) {
  var cntxtDtls = "getBatteryHistoryMdl";
  var batteryId = parseInt(data.battery_id) || 0;
  var QRY_TO_EXEC = `SELECT * FROM battery_edit_history WHERE battery_id = ${batteryId} ORDER BY changed_at ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

// ── Battery Brands (managed from Main Masters) ──────────────────────────────
exports.getBatteryBrandsMdl = function (callback) {
  var cntxtDtls = "getBatteryBrandsMdl";
  var QRY_TO_EXEC = `SELECT * FROM battery_brands WHERE d_in=0 ORDER BY brand_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addBatteryBrandMdl = function (data, callback) {
  var cntxtDtls = "addBatteryBrandMdl";
  var QRY_TO_EXEC = `INSERT INTO battery_brands (brand_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.brand_name], cntxtDtls, callback);
};
exports.deleteBatteryBrandMdl = function (data, callback) {
  var cntxtDtls = "deleteBatteryBrandMdl";
  var QRY_TO_EXEC = `UPDATE battery_brands SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Battery Capacities (managed from Main Masters) ──────────────────────────
exports.getBatteryCapacitiesMdl = function (callback) {
  var cntxtDtls = "getBatteryCapacitiesMdl";
  var QRY_TO_EXEC = `SELECT * FROM battery_capacities WHERE d_in=0 ORDER BY capacity_ah`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addBatteryCapacityMdl = function (data, callback) {
  var cntxtDtls = "addBatteryCapacityMdl";
  var QRY_TO_EXEC = `INSERT INTO battery_capacities (capacity_ah) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.capacity_ah], cntxtDtls, callback);
};
exports.deleteBatteryCapacityMdl = function (data, callback) {
  var cntxtDtls = "deleteBatteryCapacityMdl";
  var QRY_TO_EXEC = `UPDATE battery_capacities SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Garage Type Masters (managed from Main Masters) ─────────────────────────
exports.getServiceReminderTypesMdl = function (data, callback) {
  var cntxtDtls = "getServiceReminderTypesMdl";
  var QRY_TO_EXEC = `SELECT * FROM service_reminder_types WHERE d_in=0 ORDER BY type_name ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addServiceReminderTypeMdl = function (data, callback) {
  var cntxtDtls = "addServiceReminderTypeMdl";
  var QRY_TO_EXEC = `INSERT INTO service_reminder_types (type_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.type_name], cntxtDtls, callback);
};

exports.editServiceReminderTypeMdl = function (data, callback) {
  var cntxtDtls = "editServiceReminderTypeMdl";
  var QRY_TO_EXEC = `UPDATE service_reminder_types SET type_name=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.type_name, data.id], cntxtDtls, callback);
};

exports.deleteServiceReminderTypeMdl = function (data, callback) {
  var cntxtDtls = "deleteServiceReminderTypeMdl";
  var QRY_TO_EXEC = `UPDATE service_reminder_types SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Service Schedules ─────────────────────────────────────────────────────────
exports.getServiceSchedulesMdl = function (data, callback) {
  var cntxtDtls = "getServiceSchedulesMdl";
  var QRY_TO_EXEC = `SELECT * FROM service_schedules WHERE d_in=0 ORDER BY company_name, service_type`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addServiceScheduleMdl = function (data, callback) {
  var cntxtDtls = "addServiceScheduleMdl";
  var QRY_TO_EXEC = `INSERT INTO service_schedules (company_name, service_type, sub_type, km_interval, days_interval, free_or_paid) VALUES (?, ?, ?, ?, ?, ?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.company_name, data.service_type, data.sub_type || null, data.km_interval, data.days_interval || null, data.free_or_paid || 'Free'], cntxtDtls, callback);
};
exports.editServiceScheduleMdl = function (data, callback) {
  var cntxtDtls = "editServiceScheduleMdl";
  var QRY_TO_EXEC = `UPDATE service_schedules SET company_name=?, service_type=?, sub_type=?, km_interval=?, days_interval=?, free_or_paid=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.company_name, data.service_type, data.sub_type || null, data.km_interval, data.days_interval || null, data.free_or_paid || 'Free', data.id], cntxtDtls, callback);
};
exports.deleteServiceScheduleMdl = function (data, callback) {
  var cntxtDtls = "deleteServiceScheduleMdl";
  var QRY_TO_EXEC = `UPDATE service_schedules SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

// ── Lubricant / Fluid Schedules ───────────────────────────────────────────────
exports.getLubricantSchedulesMdl = function (data, callback) {
  var cntxtDtls = "getLubricantSchedulesMdl";
  var QRY_TO_EXEC = `SELECT * FROM lubricant_schedules WHERE d_in=0 ORDER BY company_name, aggregate_name`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};
exports.addLubricantScheduleMdl = function (data, callback) {
  var cntxtDtls = "addLubricantScheduleMdl";
  var QRY_TO_EXEC = `INSERT INTO lubricant_schedules (company_name, aggregate_name, quantity, fluid_type, recommended_brand, change_periodicity) VALUES (?, ?, ?, ?, ?, ?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.company_name, data.aggregate_name, data.quantity || null, data.fluid_type || null, data.recommended_brand || null, data.change_periodicity || null], cntxtDtls, callback);
};
exports.editLubricantScheduleMdl = function (data, callback) {
  var cntxtDtls = "editLubricantScheduleMdl";
  var QRY_TO_EXEC = `UPDATE lubricant_schedules SET company_name=?, aggregate_name=?, quantity=?, fluid_type=?, recommended_brand=?, change_periodicity=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.company_name, data.aggregate_name, data.quantity || null, data.fluid_type || null, data.recommended_brand || null, data.change_periodicity || null, data.id], cntxtDtls, callback);
};
exports.deleteLubricantScheduleMdl = function (data, callback) {
  var cntxtDtls = "deleteLubricantScheduleMdl";
  var QRY_TO_EXEC = `UPDATE lubricant_schedules SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};

exports.getTyrePositionsMasterMdl = function (data, callback) {
  var cntxtDtls = "getTyrePositionsMasterMdl";
  var QRY_TO_EXEC = `SELECT * FROM tyre_positions_master WHERE d_in=0 ORDER BY position_name ASC`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [], cntxtDtls, callback);
};

exports.addTyrePositionMasterMdl = function (data, callback) {
  var cntxtDtls = "addTyrePositionMasterMdl";
  var QRY_TO_EXEC = `INSERT INTO tyre_positions_master (position_name) VALUES (?)`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.position_name], cntxtDtls, callback);
};

exports.editTyrePositionMasterMdl = function (data, callback) {
  var cntxtDtls = "editTyrePositionMasterMdl";
  var QRY_TO_EXEC = `UPDATE tyre_positions_master SET position_name=? WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.position_name, data.id], cntxtDtls, callback);
};

exports.deleteTyrePositionMasterMdl = function (data, callback) {
  var cntxtDtls = "deleteTyrePositionMasterMdl";
  var QRY_TO_EXEC = `UPDATE tyre_positions_master SET d_in=1 WHERE id=?`;
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, [data.id], cntxtDtls, callback);
};





exports.getlaundryapproveddataMdl = function (callback) {
  var cntxtDtls = "in getlaundryapproveddataMdl";
  // var QRY_TO_EXEC = `select * from  laundrybill_maint  where  d_in=0 and admin_status=1 ORDER BY laundrybill_maint.voucherdate DESC;`;
  // Approved bills only (the page is titled Approved Vouchers), one row per
  // bill, named the way LaundryApprovedPage renders them. It used to return
  // every status under other column names, so the page listed pending and
  // rejected bills with blank cells.
  var QRY_TO_EXEC = `SELECT c_number AS bill_no, MIN(name) AS vendor_name, MIN(COALESCE(voucherdate, date)) AS bill_date,
      COUNT(*) AS item_count, SUM(CAST(totalamount AS DECIMAL(15,2))) AS total_amount,
      MIN(admin_action_name) AS approved_by, MIN(admin_action_date) AS approved_on, MIN(admin_status) AS admin_status
    FROM laundrybill_maint WHERE d_in = 0 AND admin_status = 1
    GROUP BY c_number ORDER BY MIN(COALESCE(voucherdate, date)) DESC;`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.getlaundrysearchdataMdl = function (data, callback) {
  var cntxtDtls = "in getlaundrysearchdataMdl";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  let check2 = "";

  if (data.fromdate != "" && data.todate != "") {
    check2 = `  AND date BETWEEN '${data.fromdate}' AND '${data.todate}' `;
  }

  let check = "";
  if (data.type == "1") {
    check = " and admin_status=1";
  } else {
    check = " and admin_status=2";
  }

  // var QRY_TO_EXEC = `SELECT * FROM laundrybill_maint WHERE d_in = 0  ${check2}  ${check} ORDER BY laundrybill_maint.voucherdate DESC `;
  var QRY_TO_EXEC = `SELECT c_number,name,date,admin_status,SUM(totalamount) AS totalamount FROM laundrybill_maint WHERE d_in = 0 ${check2} ${check} GROUP BY c_number,name,date,admin_status ORDER BY voucherdate DESC`;

  if (callback && typeof callback == "function")
    dbutil.execQuery(
      sqldb,
      QRY_TO_EXEC,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};

exports.addsparetankbusno = function (data, callback) {
  var cntxtDtls = "in addsparetankbusno";
  var date = moment().utcOffset("+05:30").format("YYYY-MM-DD ");

  var dta = {
    sparetankbusno: data.sparetankbusno,
    ownername:data.ownername,
    cts: date,
    user_id: data.userid,
    usr_nm: data.usrnm,
  };
  var QRY_TO_EXEC = `insert into sparetank set ?;`;
  // var QRY_TO_EXEC = `insert into  service_number (name,cts) VALUES('${data.service_no}','${date}')  `;
  if (callback && typeof callback == "function")
    dbutil.execupdateQuery(
      sqldb,
      QRY_TO_EXEC,
      dta,
      cntxtDtls,
      function (err, results) {
        callback(err, results);
        return;
      }
    );
  else return dbutil.execQuery(sqldb, QRY_TO_EXEC, cntxtDtls);
};



// -------------------------------Cron Jobs Models -----------------------------------------------------

exports.getDueRepeatedJobs = () => {
  return new Promise((resolve, reject) => {
    const Q = `
      SELECT vj.*, rc.name AS repair_category_name
      FROM vehicle_jobs vj
      LEFT JOIN repair_category rc ON rc.id = vj.repair_category_id
      WHERE vj.is_repeated_job = 1
        AND vj.next_job_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 2 DAY)
        AND vj.d_in = 0
        AND vj.state IN ('CLOSED','FINISHED','APPROVED')
        AND NOT EXISTS (
          SELECT 1 FROM service_reminders sr
          WHERE sr.source_job_card_id = vj.id AND sr.d_in = 0
        )
    `;
    dbutil.execupdateQuery(sqldb, Q, [], 'getDueRepeatedJobs', (err, results) => {
      if (err) reject(err);
      else resolve(results || []);
    });
  });
};

// Creates a Service Reminder (not a job card) for a repeat job whose next
// service date has arrived — the reminder is then converted into a job card
// manually via the same overdue-reminder flow used everywhere else.
exports.createReminderFromRepeatedJobMdl = function (data, callback) {
  var cntxtDtls = "createReminderFromRepeatedJobMdl";
  var remarks = `Auto-generated from repeat job ${data.source_job_card_number || ''}`.replace(/'/g, "''");
  var QRY_TO_EXEC = `INSERT INTO service_reminders
    (ref_number, vehicle_number, reminder_type, due_date, remarks, is_repeating, source_job_card_id, source_job_card_number, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`;
  var m = [
    data.ref_number, data.vehicle_number, data.reminder_type || 'Repeat Service', data.due_date || null, remarks,
    data.source_job_card_id, data.source_job_card_number, data.user_id || 0, data.usr_nm || 'System',
  ];
  dbutil.execupdateQuery(sqldb, QRY_TO_EXEC, m, cntxtDtls, callback);
};

// ── Bulk Upload — Bus Numbers ─────────────────────────────────────────────────
// Rows whose bus_no matches an existing active bus are REPLACED (UPDATE) rather
// than skipped — the frontend preview modal already lets the user manually tick
// a duplicate row to force it through ("Duplicates are unchecked by default —
// tick to insert anyway"), so only rows the user deliberately selected ever
// reach this function. Blindly skipping them here made that override a no-op.
// Genuinely new bus numbers are still batch-inserted as before.
exports.bulkUploadBusesMdl = function (rows, userId, usrNm, callback) {
  var cntxtDtls = 'in bulkUploadBusesMdl';
  dbutil.execQuery(sqldb, `SELECT bus_no FROM busses WHERE d_in='0'`, cntxtDtls, function (err, existing) {
    if (err) return callback(err, null);
    var date = moment().utcOffset('+05:30').format('YYYY-MM-DD');
    var existingNos = new Set((existing || []).map(function (r) { return String(r.bus_no || '').toLowerCase().trim(); }));
    var toUpdate = [], toInsert = [];
    rows.forEach(function (r) {
      if (!r.bus_no) return;
      var key = String(r.bus_no).toLowerCase().trim();
      if (existingNos.has(key)) { toUpdate.push(r); } else { toInsert.push(r); }
    });

    function doInsert() {
      if (toInsert.length === 0) return callback(null, { inserted: 0, replaced: toUpdate.length, total: rows.length });
      var vals = toInsert.map(function (r) {
        return [
          r.bus_no, r.engine_no || null, r.chassis_no || null,
          r.insurance_validity || null, r.pollution_validity || null,
          r.base_point_validity || null, r.date_of_purchase || null,
          r.atp_validity || null, r.atp_authentication_validity || null,
          r.fc_validity || null, r.home_tax_validity || null,
          r.service_out_date || null, r.remarks || null,
          userId, usrNm, date, r.odometer || null, r.ownername || null,
          r.vehicle_type || null, r.issparetank || 0,
          r.bus_category || 'normal', r.owner_ledger_id || null,
          r.luxury_type || null, r.seating_capacity || null, r.chassis_make || null,
          r.chassis_model || null, r.body_made || null, r.mfg_year || null, r.reg_date || null
        ];
      });
      var QRY = 'INSERT INTO busses (bus_no, engine_no, chassis_no, insurance_validity, pollution_validity, base_point_validity, date_of_purchase, atp_validity, atp_authentication_validity, fc_validity, home_tax_validity, service_out_date, remarks, user_id, usr_nm, i_ts, odometer, ownername, vehicle_type, issparetank, bus_category, owner_ledger_id, luxury_type, seating_capacity, chassis_make, chassis_model, body_made, mfg_year, reg_date) VALUES ?';
      dbutil.execupdateQuery(sqldb, QRY, [vals], cntxtDtls, function (err) {
        if (err) return callback(err, null);
        callback(null, { inserted: toInsert.length, replaced: toUpdate.length, total: rows.length });
      });
    }

    var ui = 0;
    var updateNext = function () {
      if (ui >= toUpdate.length) return doInsert();
      var r = toUpdate[ui];
      var updateRec = {
        engine_no: r.engine_no || null, chassis_no: r.chassis_no || null,
        insurance_validity: r.insurance_validity || null, pollution_validity: r.pollution_validity || null,
        base_point_validity: r.base_point_validity || null, date_of_purchase: r.date_of_purchase || null,
        atp_validity: r.atp_validity || null, atp_authentication_validity: r.atp_authentication_validity || null,
        fc_validity: r.fc_validity || null, home_tax_validity: r.home_tax_validity || null,
        service_out_date: r.service_out_date || null, remarks: r.remarks || null,
        updated_by: usrNm, updated_userid: userId, odometer: r.odometer || null, ownername: r.ownername || null,
        vehicle_type: r.vehicle_type || null, issparetank: r.issparetank || 0,
        bus_category: r.bus_category || 'normal', owner_ledger_id: r.owner_ledger_id || null,
        luxury_type: r.luxury_type || null, seating_capacity: r.seating_capacity || null, chassis_make: r.chassis_make || null,
        chassis_model: r.chassis_model || null, body_made: r.body_made || null, mfg_year: r.mfg_year || null, reg_date: r.reg_date || null,
      };
      dbutil.execupdateQuery(sqldb, `UPDATE busses SET ? WHERE bus_no = ? AND d_in = '0'`, [updateRec, r.bus_no], cntxtDtls, function (err) {
        if (err) return callback(err, null);
        ui++; updateNext();
      });
    };
    updateNext();
  });
};

// ── Bulk Upload — Service Routes ──────────────────────────────────────────────
exports.bulkUploadServiceRoutesMdl = function (rows, userId, usrNm, callback) {
  var cntxtDtls = 'in bulkUploadServiceRoutesMdl';
  dbutil.execQuery(sqldb, `SELECT serviceNo FROM driverone WHERE d_in='0'`, cntxtDtls, function (err, existing) {
    if (err) return callback(err, null);
    var date = moment().utcOffset('+05:30').format('YYYY-MM-DD');
    var existingNos = new Set((existing || []).map(function (r) { return String(r.serviceNo || '').toLowerCase().trim(); }));
    var skipped = [], toInsert = [];
    rows.forEach(function (r) {
      if (!r.serviceNo) return;
      var key = String(r.serviceNo).toLowerCase().trim();
      if (existingNos.has(key)) { skipped.push(r.serviceNo); return; }
      toInsert.push(r);
    });
    if (toInsert.length === 0) return callback(null, { inserted: 0, skipped: skipped, total: rows.length });
    var vals = toInsert.map(function (r) {
      return [
        r.serviceFor || null, r.serviceNo || null, r.fromCity || null, r.toCity || null,
        r.viaPlaces || null, r.parkingAmount || 0, r.driverOneBeta || 0, r.driverTwoBeta || 0,
        r.helperBeta || 0, r.conductorBeta || 0, r.distance || 0, r.optDriver || 0, r.optHelper || 0,
        r.optDriverSalary || 0, r.optHelperSalary || 0,
        r.remarks || null, userId, usrNm, date, r.service_for_id || null,
        r.line_code || null, r.route_id || null,
        r.start_boarding_point || null, r.start_boarding_time || null,
        r.end_boarding_point || null, r.end_boarding_time || null,
        // Van sheets carry these instead of the cities/betas above; a Bus sheet
        // leaves them null and the row keeps defaulting to vehicle_type 'bus'.
        r.vehicle_type || 'bus', r.bus_operator_id || null, r.bus_operator_name || null, r.trip_type || null,
      ];
    });
    var QRY = 'INSERT INTO driverone (serviceFor, serviceNo, fromCity, toCity, viaPlaces, parkingAmount, driverOneBeta, driverTwoBeta, helperBeta, conductorBeta, distance, optDriver, optHelper, optDriverSalary, optHelperSalary, remarks, user_id, usr_nm, i_ts, service_for_id, line_code, route_id, start_boarding_point, start_boarding_time, end_boarding_point, end_boarding_time, vehicle_type, bus_operator_id, bus_operator_name, trip_type) VALUES ?';
    dbutil.execupdateQuery(sqldb, QRY, [vals], cntxtDtls, function (err) {
      if (err) return callback(err, null);
      callback(null, { inserted: toInsert.length, skipped: skipped, total: rows.length });
    });
  });
};

// ── Bulk Upload — Staff (Staff / Driver / Helper) ──────────────────────────────
// Excel-imported people need the same Payables ledger that adddriverMdl and its
// siblings create for a person added one at a time — without this an imported
// driver exists in driver_register but never appears under Payables > Drivers,
// so nothing can be paid to them.
//
// Sequential on purpose: ensurePersonLedger dedupes on the ledger name with a
// SELECT-then-INSERT, so firing a batch off in parallel races and lets two rows
// with the same name through. Best-effort per person, matching the single-add
// path — a ledger failure is logged and never fails the import, because the
// people are already committed by the time this runs.
function createLedgersForImport(label, people, tbl, idCol, userId, cntxtDtls, done) {
  var i = 0, made = 0, failed = [];
  (function next() {
    if (i >= people.length) return done(made, failed);
    var p = people[i++];
    module.exports.ensurePersonLedger(label, p.name, p.disambiguator, userId, function (err, ledgerId) {
      if (err || !ledgerId) {
        if (err) {
          console.error('[bulkUpload] ledger failed for ' + label + ' "' + p.name + '":', err.message);
          failed.push(p.name);
        }
        return next();
      }
      made++;
      dbutil.execupdateQuery(sqldb, `UPDATE \`${tbl}\` SET ledger_id = ? WHERE \`${idCol}\` = ?`,
        [ledgerId, p.key], cntxtDtls, function () { next(); });
    });
  })();
}

exports.bulkUploadStaffMdl = function (type, rows, userId, usrNm, callback) {
  var cntxtDtls = 'in bulkUploadStaffMdl';
  var date = moment().utcOffset('+05:30').format('YYYY-MM-DD');
  var esc = function (v) { return String(v == null ? '' : v).replace(/'/g, "''"); };
  var keyOf = function (v) { return String(v || '').toLowerCase().trim(); };

  // A row whose name already exists is not skipped: the Excel row replaces
  // that person's Excel-covered fields (blank cells clear them), the same way
  // bulkUploadBusesMdl treats a duplicate bus number. The id number, photos
  // and ledger link are not in the sheet and are left alone; the name is the
  // match key so it never changes and the person's ledger needs no rename.
  var runUpdates = function (list, one, done) {
    var i = 0;
    var next = function () {
      if (i >= list.length) return done();
      one(list[i], function (err) { if (err) return callback(err, null); i++; next(); });
    };
    next();
  };
  var split = function (existing, nameCol, rowName) {
    var existingKeys = new Set((existing || []).map(function (r) { return keyOf(r[nameCol]); }));
    var toInsert = [], toUpdate = [];
    rows.forEach(function (r) {
      var name = rowName(r);
      if (!name) return;
      if (existingKeys.has(keyOf(name))) toUpdate.push(r); else toInsert.push(r);
    });
    return { toInsert: toInsert, toUpdate: toUpdate };
  };
  // Driver / Helper IDs never come from the sheet. Each new person gets the
  // next serial ID (D0001 / H0001), counted on from the highest one on the
  // register - deleted people included, so an ID is never handed out twice -
  // exactly as adddriverregisterMdl / addhelperregisterMdl do for one person.
  // A person already on the register keeps the ID they have.
  var nextSerialIds = function (tbl, col, prefix, count, done) {
    var q = `SELECT COALESCE(MAX(CAST(SUBSTRING(${col}, 2) AS UNSIGNED)), 0) AS maxid FROM ${tbl} WHERE ${col} REGEXP '^${prefix}[0-9]+$'`;
    dbutil.execQuery(sqldb, q, cntxtDtls, function (err, r) {
      if (err) return done(err);
      var n = r && r[0] ? Number(r[0].maxid) : 0;
      var ids = [];
      for (var i = 1; i <= count; i++) ids.push(prefix + String(n + i).padStart(4, '0'));
      done(null, ids);
    });
  };
  var finish = function (inserted, updated, extra) {
    var out = { inserted: inserted, updated: updated, skipped: [], total: rows.length };
    if (extra) { out.ledgers_created = extra.made; out.ledgers_failed = extra.failed; }
    callback(null, out);
  };

  if (type === 'Staff') {
    dbutil.execQuery(sqldb, `SELECT fullName FROM staff_register WHERE d_in=0`, cntxtDtls, function (err, existing) {
      if (err) return callback(err, null);
      var parts = split(existing, 'fullName', function (r) { return r.fullName; });
      var toInsert = parts.toInsert, toUpdate = parts.toUpdate;
      // staff_register declares designation/idNumber/mobile/emergencyContact/
      // aadhaar/accountHolderName/accountNumber/bankName/ifscCode as NOT NULL
      // with no default, unlike driver_register (only `id`) and helper_register
      // (whose id is generated below). idNumber was missing from the column list
      // entirely, so every staff import failed with "Field 'idNumber' doesn't
      // have a default value"; the rest failed for any row that left an optional
      // cell blank, because `|| null` fed NULL into a NOT NULL column.
      // Empty string is what addstaffregisterMdl stores for these, so match it.
      var blank = function (v) { return v == null || v === '' ? '' : v; };
      var updateStaff = function (r, next) {
        var rec = {
          designation: blank(r.designation) || 'Staff', mobile: blank(r.mobile),
          emergencyContact: blank(r.emergencyContact), alternativemobilenumber: r.alternativemobilenumber || null,
          dateOfJoining: r.dateOfJoining || null, aadhaar: blank(r.aadhaar), accountHolderName: blank(r.accountHolderName),
          accountNumber: blank(r.accountNumber), ifscCode: blank(r.ifscCode), bankName: blank(r.bankName),
          referencename: r.referencename || null, branchname: r.branchname || null, upiId: r.upiId || null,
          remarks: r.remarks || null, dob: r.dob || null, address: r.address || null,
        };
        dbutil.execupdateQuery(sqldb, `UPDATE staff_register SET ? WHERE LOWER(TRIM(fullName)) = ? AND d_in=0`, [rec, keyOf(r.fullName)], cntxtDtls, next);
      };
      var afterInsert = function (extra) {
        runUpdates(toUpdate, updateStaff, function () { finish(toInsert.length, toUpdate.length, extra); });
      };
      if (toInsert.length === 0) return afterInsert(null);
      nextSerialIds('staff_register', 'idNumber', 'S', toInsert.length, function (idErr, ids) {
        if (idErr) return callback(idErr, null);
        var vals = toInsert.map(function (r, i) {
        return [blank(r.designation) || 'Staff', ids[i], r.fullName, blank(r.mobile),
          blank(r.emergencyContact), r.alternativemobilenumber || null, r.dateOfJoining || null,
          blank(r.aadhaar), blank(r.accountHolderName), blank(r.accountNumber),
          blank(r.ifscCode), blank(r.bankName), r.referencename || null, r.branchname || null,
          r.upiId || null, r.remarks || null, r.dob || null, r.address || null,
          userId, usrNm, date, 0];
        });
      var QRY = 'INSERT INTO staff_register (designation, idNumber, fullName, mobile, emergencyContact, alternativemobilenumber, dateOfJoining, aadhaar, accountHolderName, accountNumber, ifscCode, bankName, referencename, branchname, upiId, remarks, dob, address, user_id, usr_nm, i_ts, d_in) VALUES ?';
      dbutil.execupdateQuery(sqldb, QRY, [vals], cntxtDtls, function (err) {
        if (err) return callback(err, null);
        // staff_register has no generated id number, so the ledger is keyed on
        // the name — which is also what the dedupe above guarantees is unique.
        var people = toInsert.map(function (r, i) {
          return { name: r.fullName, disambiguator: ids[i], key: ids[i] };
        });
        createLedgersForImport('Staff', people, 'staff_register', 'idNumber', userId, cntxtDtls, function (made, failed) {
          afterInsert({ made: made, failed: failed });
        });
      });
      });
    });

  } else if (type === 'Driver') {
    dbutil.execQuery(sqldb, `SELECT driver_name, driver_id_number FROM driver_register WHERE d_in=0`, cntxtDtls, function (err, existing) {
      if (err) return callback(err, null);
      var parts = split(existing, 'driver_name', function (r) { return r.driver_name; });
      var toInsert = parts.toInsert, toUpdate = parts.toUpdate;
      var driverRec = function (r) {
        return {
          nickname: r.nickname || null, dldateofbirth: r.dldateofbirth || null, mobile_number: r.mobile_number || null,
          alternate_number: r.alternate_number || null, emergency_mobile_number: r.emergency_mobile_number || null,
          aadhar_number: r.aadhar_number || null, dl_number: r.dl_number || null, dl_issued_by: r.dl_issued_by || null,
          dl_dob: r.dl_dob || null, dl_linked_mobile: r.dl_linked_mobile || null, dl_expiry_date: r.dl_expiry_date || null,
          account_holder_name: r.account_holder_name || null, account_number: r.account_number || null,
          bank_name: r.bank_name || null, branch_name: r.branch_name || null, ifsc_code: r.ifsc_code || null,
          upi_id: r.upi_id || null, drivinglicense_joining_date: r.drivinglicense_joining_date || null,
          transportoneissuedate: r.transportoneissuedate || null, transportvalidityfrom: r.transportvalidityfrom || null,
          transportvalidityto: r.transportvalidityto || null, date_of_joining: r.date_of_joining || null,
          reference: r.reference || null, remarks: r.remarks || null, address: r.address || null,
        };
      };
      // Same select-before -> update -> diff -> driver_edit_history flow as
      // adddrivereditMdl, so the Driver History button shows what the sheet
      // changed. dl_dob is re-selected as text for the same reason as there.
      // A changed Aadhar name renames the person's ledger too, as the edit form does.
      var trackedKeys = Object.keys(DRIVER_FIELD_LABELS);
      var selectCols = trackedKeys.map(function (k) { return k === 'dl_dob' ? `DATE_FORMAT(dl_dob, '%Y-%m-%d') as dl_dob` : k; }).join(', ');
      var updateDriver = function (r, next) {
        dbutil.execupdateQuery(sqldb, `SELECT id, driver_id_number, ledger_id, ${selectCols} FROM driver_register WHERE LOWER(TRIM(driver_name)) = ? AND d_in=0 LIMIT 1`, [keyOf(r.driver_name)], cntxtDtls, function (selErr, selRows) {
          if (selErr) return next(selErr);
          var before = (selRows && selRows[0]) || {};
          var rec = driverRec(r);
          dbutil.execupdateQuery(sqldb, `UPDATE driver_register SET ? WHERE id = ?`, [rec, before.id], cntxtDtls, function (upErr) {
            if (upErr) return next(upErr);
            var changes = [];
            var driverId = String(before.driver_id_number == null ? '' : before.driver_id_number);
            trackedKeys.forEach(function (k) {
              if (!(k in rec) || k === 'driver_id_number') return;
              var oldV = before[k] == null ? '' : String(before[k]);
              var newV = rec[k] == null ? '' : String(rec[k]);
              if (oldV !== newV) changes.push(`${DRIVER_FIELD_LABELS[k] || k}: '${oldV || '—'}' -> '${newV || '—'}'`);
            });
            var logAndNext = function () {
              if (changes.length === 0) return next(null);
              var histQ = `INSERT INTO driver_edit_history (driver_id, driver_id_number, changes_note, changed_by_id, changed_by_name) VALUES ('${before.id}', '${esc(driverId)}', '${esc('Excel import\n' + changes.join('\n'))}', '${esc(userId)}', '${esc(usrNm)}')`;
              sqldb.query(histQ, function (histErr) {
                if (histErr) console.log('[bulkUploadStaffMdl] driver history log error:', histErr.message);
                next(null);
              });
            };
            var oldNick = String(before.nickname == null ? '' : before.nickname);
            var newNick = String(rec.nickname == null ? '' : rec.nickname);
            if (oldNick === newNick || !before.ledger_id) return logAndNext();
            module.exports.renamePersonLedger(before.ledger_id, r.nickname || r.driver_name, driverId, function (renameErr) {
              if (renameErr) console.error('[bulkUploadStaffMdl] ledger rename failed for driver ' + driverId + ':', renameErr.message);
              logAndNext();
            });
          });
        });
      };
      var afterInsert = function (extra) {
        runUpdates(toUpdate, updateDriver, function () { finish(toInsert.length, toUpdate.length, extra); });
      };
      if (toInsert.length === 0) return afterInsert(null);
      nextSerialIds('driver_register', 'driver_id_number', 'D', toInsert.length, function (idErr, newIds) {
      if (idErr) return callback(idErr, null);
      var vals = toInsert.map(function (r, i) {
        return [newIds[i], r.driver_name, r.nickname || null, r.dldateofbirth || null, r.mobile_number || null,
          r.alternate_number || null, r.emergency_mobile_number || null, r.aadhar_number || null,
          r.dl_number || null, r.dl_issued_by || null, r.dl_dob || null, r.dl_linked_mobile || null,
          r.dl_expiry_date || null, r.account_holder_name || null,
          r.account_number || null, r.bank_name || null, r.branch_name || null,
          r.ifsc_code || null, r.upi_id || null, r.drivinglicense_joining_date || null,
          r.transportoneissuedate || null, r.transportvalidityfrom || null, r.transportvalidityto || null,
          r.date_of_joining || null, r.reference || null, r.remarks || null, r.address || null,
          userId, usrNm, date, 0];
      });
      var QRY = 'INSERT INTO driver_register (driver_id_number, driver_name, nickname, dldateofbirth, mobile_number, alternate_number, emergency_mobile_number, aadhar_number, dl_number, dl_issued_by, dl_dob, dl_linked_mobile, dl_expiry_date, account_holder_name, account_number, bank_name, branch_name, ifsc_code, upi_id, drivinglicense_joining_date, transportoneissuedate, transportvalidityfrom, transportvalidityto, date_of_joining, reference, remarks, address, user_id, usr_nm, i_ts, d_in) VALUES ?';
      dbutil.execupdateQuery(sqldb, QRY, [vals], cntxtDtls, function (err) {
        if (err) return callback(err, null);
        var people = toInsert.map(function (r, i) {
          return { name: r.nickname || r.driver_name, disambiguator: newIds[i], key: newIds[i] };
        });
        createLedgersForImport('Drivers', people, 'driver_register', 'driver_id_number', userId, cntxtDtls, function (made, failed) {
          afterInsert({ made: made, failed: failed });
        });
      });
      });
    });

  } else if (type === 'Helper') {
    dbutil.execQuery(sqldb, `SELECT helper_name, helper_id_number FROM helper_register WHERE d_in=0`, cntxtDtls, function (err, existing) {
      if (err) return callback(err, null);
      var parts = split(existing, 'helper_name', function (r) { return r.helper_name; });
      var toInsert = parts.toInsert, toUpdate = parts.toUpdate;
      // The name is the match key and the ledger's name, and the ID is kept, so
      // an update never needs a ledger rename.
      var updateHelper = function (r, next) {
        dbutil.execupdateQuery(sqldb, `SELECT id FROM helper_register WHERE LOWER(TRIM(helper_name)) = ? AND d_in=0 LIMIT 1`, [keyOf(r.helper_name)], cntxtDtls, function (selErr, selRows) {
          if (selErr) return next(selErr);
          var before = (selRows && selRows[0]) || {};
          var rec = {
            mobile_number: r.mobile_number || null, alternate_number: r.alternate_number || null,
            emergencymobilenumber: r.emergency_mobile_number || null, adhar_number: r.adhar_number || null,
            account_holder_name: r.account_holder_name || null, account_number: r.account_number || null,
            bank_name: r.bank_name || null, branch_name: r.branch_name || null, ifsc_code: r.ifsc_code || null,
            upi_id: r.upi_id || null, date_of_joining: r.date_of_joining || null, reference: r.reference || null,
            remarks: r.remarks || null, dob: r.dob || null, address: r.address || null,
          };
          dbutil.execupdateQuery(sqldb, `UPDATE helper_register SET ? WHERE id = ?`, [rec, before.id], cntxtDtls, function (upErr) {
            next(upErr || null);
          });
        });
      };
      var afterInsert = function (extra) {
        runUpdates(toUpdate, updateHelper, function () { finish(toInsert.length, toUpdate.length, extra); });
      };
      if (toInsert.length === 0) return afterInsert(null);
      nextSerialIds('helper_register', 'helper_id_number', 'H', toInsert.length, function (idErr, newIds) {
      if (idErr) return callback(idErr, null);
      var vals = toInsert.map(function (r, i) {
        return [newIds[i], r.helper_name, r.nickname || null, r.mobile_number || null, r.alternate_number || null,
          r.emergency_mobile_number || null, r.adhar_number || null, r.account_holder_name || null,
          r.account_number || null, r.bank_name || null, r.branch_name || null,
          r.ifsc_code || null, r.upi_id || null, r.date_of_joining || null,
          r.reference || null, r.remarks || null, r.dob || null, r.address || null,
          userId, usrNm, date, 0];
      });
      var QRY = 'INSERT INTO helper_register (helper_id_number, helper_name, nickname, mobile_number, alternate_number, emergencymobilenumber, adhar_number, account_holder_name, account_number, bank_name, branch_name, ifsc_code, upi_id, date_of_joining, reference, remarks, dob, address, user_id, usr_nm, i_ts, d_in) VALUES ?';
      dbutil.execupdateQuery(sqldb, QRY, [vals], cntxtDtls, function (err) {
        if (err) return callback(err, null);
        var people = toInsert.map(function (r, i) {
          return { name: r.helper_name, disambiguator: newIds[i], key: newIds[i] };
        });
        createLedgersForImport('Helpers', people, 'helper_register', 'helper_id_number', userId, cntxtDtls, function (made, failed) {
          afterInsert({ made: made, failed: failed });
        });
      });
      });
    });

  } else {
    callback(null, { inserted: 0, updated: 0, skipped: [], total: 0 });
  }
};

// ── Vendor master (Main Masters > Vendors) ───────────────────────────────────
// A vendor carries its GST number, address and bank details, and optionally the
// ledger it is paid through. Picking a ledger copies those details onto the
// ledger row itself (mainmasterssubchildtwo.vendor_*), so the ledger knows its
// vendor; changing the ledger or deleting the vendor clears them off the old one.
var VENDOR_LEDGER_CLEAR = "UPDATE mainmasterssubchildtwo SET vendor_id=NULL, vendor_name=NULL, vendor_gst_no=NULL, vendor_address=NULL, vendor_bank_account=NULL, vendor_ifsc_code=NULL, vendor_mobile=NULL WHERE vendor_id=?";
function syncVendorLedger(vendorId, v, cntxtDtls, done) {
  dbutil.execupdateQuery(sqldb, VENDOR_LEDGER_CLEAR, [vendorId], cntxtDtls, function (err) {
    if (err) return done(err);
    if (!v.ledger_id) return done(null);
    dbutil.execupdateQuery(sqldb,
      "UPDATE mainmasterssubchildtwo SET vendor_id=?, vendor_name=?, vendor_gst_no=?, vendor_address=?, vendor_bank_account=?, vendor_ifsc_code=?, vendor_mobile=? WHERE id=?",
      [vendorId, v.vendor_name, v.gst_number || null, v.address || null, v.bank_account || null, v.ifsc_code || null, v.mobile_number || null, v.ledger_id],
      cntxtDtls, done);
  });
}
function vendorFields(data) {
  var t = function (x) { return String(x == null ? '' : x).trim(); };
  return {
    vendor_name: t(data.vendor_name), gst_number: t(data.gst_number).toUpperCase(), address: t(data.address),
    bank_account: t(data.bank_account), ifsc_code: t(data.ifsc_code).toUpperCase(), mobile_number: t(data.mobile_number).replace(/\D/g, ''),
    ledger_id: data.ledger_id ? Number(data.ledger_id) : null, ledger_name: t(data.ledger_name),
  };
}
// Rejects a blank name, a repeated name, or a ledger already tied to another vendor.
function checkVendor(v, excludeId, cntxtDtls, done) {
  if (!v.vendor_name) return done(new Error('Vendor name is required'));
  dbutil.execupdateQuery(sqldb,
    "SELECT id, vendor_name, ledger_id FROM vendor_master WHERE d_in=0 AND id<>? AND (LOWER(vendor_name)=LOWER(?) OR (? IS NOT NULL AND ledger_id=?))",
    [excludeId || 0, v.vendor_name, v.ledger_id, v.ledger_id], cntxtDtls, function (err, rows) {
      if (err) return done(err);
      if (rows && rows.length) {
        var same = String(rows[0].vendor_name).toLowerCase() === v.vendor_name.toLowerCase();
        return done(new Error(same ? 'A vendor with this name already exists' : 'This ledger is already linked to vendor "' + rows[0].vendor_name + '"'));
      }
      done(null);
    });
}
exports.getVendorsMdl = function (data, callback) {
  dbutil.execupdateQuery(sqldb, "SELECT * FROM vendor_master WHERE d_in=0 ORDER BY vendor_name ASC", [], "getVendorsMdl", callback);
};
exports.addVendorMdl = function (data, callback) {
  var cx = "addVendorMdl", v = vendorFields(data);
  checkVendor(v, 0, cx, function (e) {
    if (e) return callback(e, { msg: e.message });
    dbutil.execupdateQuery(sqldb,
      "INSERT INTO vendor_master (vendor_name, gst_number, address, bank_account, ifsc_code, mobile_number, ledger_id, ledger_name, created_by) VALUES (?,?,?,?,?,?,?,?,?)",
      [v.vendor_name, v.gst_number || null, v.address || null, v.bank_account || null, v.ifsc_code || null, v.mobile_number || null, v.ledger_id, v.ledger_name || null, data.usr_nm || null], cx,
      function (err, res) {
        if (err) return callback(err, null);
        syncVendorLedger(res.insertId, v, cx, function (e2) { callback(e2, res); });
      });
  });
};
exports.editVendorMdl = function (data, callback) {
  var cx = "editVendorMdl", v = vendorFields(data);
  checkVendor(v, data.id, cx, function (e) {
    if (e) return callback(e, { msg: e.message });
    dbutil.execupdateQuery(sqldb,
      "UPDATE vendor_master SET vendor_name=?, gst_number=?, address=?, bank_account=?, ifsc_code=?, mobile_number=?, ledger_id=?, ledger_name=? WHERE id=?",
      [v.vendor_name, v.gst_number || null, v.address || null, v.bank_account || null, v.ifsc_code || null, v.mobile_number || null, v.ledger_id, v.ledger_name || null, data.id], cx,
      function (err, res) {
        if (err) return callback(err, null);
        syncVendorLedger(data.id, v, cx, function (e2) { callback(e2, res); });
      });
  });
};
exports.deleteVendorMdl = function (data, callback) {
  var cx = "deleteVendorMdl";
  dbutil.execupdateQuery(sqldb, "UPDATE vendor_master SET d_in=1 WHERE id=?", [data.id], cx, function (err, res) {
    if (err) return callback(err, null);
    dbutil.execupdateQuery(sqldb, VENDOR_LEDGER_CLEAR, [data.id], cx, function (e2) { callback(e2, res); });
  });
};

// One van trip per driver per day also for trips saved before that rule:
// same-driver van trips on one date are folded into the earliest of them, the
// way a new submission would be. The others are soft-deleted (d_in = 1, so
// nothing is lost) and their services listed against the kept trip in
// trip_merged_services. A group is left alone when any trip in it has its
// expense filed, a voucher, an approval/authorization, or a different van -
// those need a person to sort out. Safe to run repeatedly: once merged there
// is nothing left to group.
exports.mergeExistingVanDuplicates = function (callback, onlyDate) {
  callback = callback || function () {};
  var s = function (v) { return String(v == null ? '' : v).trim(); };
  var joinUniq = function (a, b, sep) {
    var out = [];
    [a, b].forEach(function (v) { s(v).split(sep.trim()).map(function (x) { return x.trim(); }).forEach(function (x) { if (x && out.indexOf(x) < 0) out.push(x); }); });
    return out.join(sep);
  };
  sqldb.query("SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trip_authorizations'", function (e0, r0) {
    if (e0) return callback(e0);
    var authSel = r0 && r0[0] && Number(r0[0].n) > 0 ? ', (SELECT COUNT(*) FROM trip_authorizations ta WHERE ta.c_number = t.c_number AND ta.authorized_at IS NOT NULL) AS authorized' : ', 0 AS authorized';
    sqldb.query("SELECT t.id, t.c_number, t.trip_date, t.bus_no, t.service_no, t.service_no_id, t.line_code, t.booking_amount, t.remarks, t.driver1_id, t.driver1_name, t.opt_driver1_mobile, t.trip_run_status, t.status, t.admin_status, t.voucher_number" + authSel +
      " FROM trip_created t WHERE t.d_in = 0 AND t.vehicle_type = 'van' AND (t.trip_run_status IS NULL OR t.trip_run_status <> 'Halt')" + (onlyDate ? " AND t.trip_date = ?" : "") + " ORDER BY t.trip_date, t.id", onlyDate ? [onlyDate] : [], function (err, trips) {
      if (err) return callback(err);
      var groups = {}, order = [];
      (trips || []).forEach(function (t) {
        var k = exports.vanDriverKey(Object.assign({}, t, { vehicle_type: 'van' }));
        if (!k) return;
        var g = s(t.trip_date).slice(0, 10) + '|' + k;
        if (!groups[g]) { groups[g] = []; order.push(g); }
        groups[g].push(t);
      });
      var jobs = [], skippedGroups = [];
      order.forEach(function (g) {
        var list = groups[g];
        if (list.length < 2) return;
        var locked = list.some(function (t) { return Number(t.status) === 1 || s(t.voucher_number) || Number(t.admin_status) === 1 || Number(t.admin_status) === 2 || Number(t.authorized) > 0; });
        var vans = list.map(function (t) { return s(t.bus_no); }).filter(function (v, i, a) { return a.indexOf(v) === i; });
        if (locked || vans.length > 1) { skippedGroups.push(list.map(function (t) { return t.c_number; }).join('+') + (locked ? ' (filed/approved)' : ' (different vans)')); return; }
        var keep = list[0], rest = list.slice(1);
        var t = { service_no: s(keep.service_no), line_code: keep.line_code, amount: parseFloat(keep.booking_amount) || 0, remarks: keep.remarks };
        rest.forEach(function (r) {
          t.service_no = joinUniq(t.service_no, r.service_no, ', ');
          t.line_code = joinUniq(t.line_code, r.line_code, ', ');
          t.amount += parseFloat(r.booking_amount) || 0;
          t.remarks = joinUniq(t.remarks, r.remarks, ' | ');
        });
        var restIds = rest.map(function (r) { return r.id; });
        var q = 'UPDATE trip_created SET service_no = ?, line_code = ?, booking_amount = ?, remarks = ? WHERE id = ?;';
        var p = [t.service_no, t.line_code || null, t.amount || null, t.remarks || null, keep.id];
        // Services already merged into a trip being folded move with it.
        q += ' UPDATE trip_merged_services SET trip_id = ? WHERE trip_id IN (?);';
        p.push(keep.id, restIds);
        rest.forEach(function (r) {
          q += ' INSERT INTO trip_merged_services (trip_id, trip_date, service_no_id, service_no) VALUES (?, ?, ?, ?);';
          p.push(keep.id, s(keep.trip_date).slice(0, 10), String(r.service_no_id || ''), s(r.service_no) || null);
        });
        q += ' UPDATE trip_created SET d_in = 1 WHERE id IN (?);';
        p.push(restIds);
        jobs.push({ q: q, p: p, label: keep.c_number + ' <- ' + rest.map(function (r) { return r.c_number; }).join(', ') });
      });
      if (skippedGroups.length) console.log('[van merge] left as is:', skippedGroups.join('; '));
      if (!jobs.length) return callback(null, { merged: [], skipped: skippedGroups });
      var done = [], i = 0;
      var next = function () {
        if (i >= jobs.length) { console.log('[van merge] merged existing same-driver van trips:', done.join('; ')); return callback(null, { merged: done, skipped: skippedGroups }); }
        var j = jobs[i++];
        sqldb.query(j.q, j.p, function (e) {
          if (e) console.log('[van merge] ' + j.label + ' failed:', e.message); else done.push(j.label);
          next();
        });
      };
      next();
    });
  });
};
// ── Van trips: one trip per driver per van per day ─────────────────────────
// A driver's services on the same van that day are one trip (its own service
// plus trip_merged_services). An edit opened from a Van grid row names that
// row's service (edit_service_no_id): when the edit changes the van, the
// driver or the Halt/Road Service status, only that service leaves the trip -
// into the driver's trip on the new van if there is one, else a trip of its
// own - and the trip's other services stay exactly as they were. Any edit that
// leaves a trip on the same driver and van as another of that day folds the two.
var vanS = function (v) { return String(v == null ? '' : v).trim(); };
var vanJoinUniq = function (a, b, sep) {
  var out = [];
  [a, b].forEach(function (v) { vanS(v).split(sep.trim()).map(function (x) { return x.trim(); }).forEach(function (x) { if (x && out.indexOf(x) < 0) out.push(x); }); });
  return out.join(sep);
};
var vanUnlocked = function (t) {
  return Number(t.status) !== 1 && !vanS(t.voucher_number) && Number(t.admin_status) !== 1 && Number(t.admin_status) !== 2;
};
var vanSpecial = function (v) { v = vanS(v); return v === 'Halt' || v === 'Road Service' ? v : ''; };
var vanAuthSel = function () {
  return tripAuthTable.present ? '(SELECT COUNT(*) FROM trip_authorizations ta WHERE ta.c_number = t.c_number) AS authorized' : '0 AS authorized';
};
// Rewrites a trip's service_no ("S1, S2") and line_code from the services it covers.
function recomputeVanServices(q, tripId, cb) {
  q.query('SELECT service_no_id, service_no, line_code FROM trip_created WHERE id = ?; SELECT service_no_id, service_no FROM trip_merged_services WHERE trip_id = ? ORDER BY id', [tripId, tripId], function (e, rs) {
    if (e) return cb(e);
    var t = rs[0] && rs[0][0];
    if (!t) return cb(null);
    var list = [{ id: vanS(t.service_no_id), name: vanS(t.service_no).split(',')[0].trim() }]
      .concat((rs[1] || []).map(function (m) { return { id: vanS(m.service_no_id), name: vanS(m.service_no) }; }));
    var ids = list.map(function (x) { return x.id; }).filter(Boolean);
    q.query('SELECT id, serviceNo, line_code FROM driverone WHERE id IN (?)', [ids.length ? ids : [0]], function (e2, routes) {
      if (e2) return cb(e2);
      var by = {};
      (routes || []).forEach(function (r) { by[String(r.id)] = r; });
      var names = [], codes = [];
      list.forEach(function (x) {
        var r = by[x.id];
        var nm = vanS(r && r.serviceNo) || x.name;
        if (nm && names.indexOf(nm) < 0) names.push(nm);
        var c = vanS(r && r.line_code);
        if (c && codes.indexOf(c) < 0) codes.push(c);
      });
      q.query('UPDATE trip_created SET service_no = ?, line_code = ? WHERE id = ?', [names.join(', ') || vanS(t.service_no), codes.length ? codes.join(', ') : (t.line_code || null), tripId], function (e3) { cb(e3 || null); });
    });
  });
}
// The live, open van trip the driver already has on this van that date (not
// `excludeId`), or null. Authorized or not, it takes the service; see
// unauthorizeIfMixed for what that does to its authorization.
function findVanTripFor(q, row, excludeId, cb) {
  var key = exports.vanTripKey(Object.assign({}, row, { vehicle_type: 'van' }));
  if (!key || vanSpecial(row.trip_run_status)) return cb(null, null);
  q.query("SELECT t.*, " + vanAuthSel() + " FROM trip_created t WHERE t.d_in = 0 AND t.vehicle_type = 'van' AND t.trip_date = ? AND t.id <> ? AND COALESCE(t.trip_run_status, '') NOT IN ('Halt', 'Road Service') AND (t.driver1_id = ? OR t.opt_driver1_mobile = ?) ORDER BY t.id",
    [vanS(row.trip_date).slice(0, 10), Number(excludeId) || 0, vanS(row.driver1_id) || '-', vanS(row.opt_driver1_mobile) || '-'], function (e, rows) {
      if (e) return cb(e);
      var hit = (rows || []).filter(function (t) {
        return exports.vanTripKey(Object.assign({}, t, { vehicle_type: 'van' })) === key && vanUnlocked(t);
      })[0];
      cb(null, hit || null);
    });
}
// A trip is authorized only for what was authorized: when a service that was
// not joins an authorized trip, the trip's authorization is taken off (with a
// note) and the whole trip is authorized again in one go.
function unauthorizeIfMixed(q, to, joinedAuthorized, svc, by, cb) {
  if (!tripAuthTable.present || joinedAuthorized) return cb(null);
  q.query('SELECT authorized_by_name, authorized_at FROM trip_authorizations WHERE c_number = ? LIMIT 1', [to.c_number], function (e, ar) {
    if (e || !ar || !ar.length) return cb(e || null);
    q.query('DELETE FROM trip_authorizations WHERE c_number = ?; INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)',
      [to.c_number, to.id, to.c_number, 'Authorization taken off (was by ' + (vanS(ar[0].authorized_by_name) || '—') + '): ' + svc + ', not yet authorized, joined this trip. Authorize the trip again', '', by || 'System'], function (e2) { cb(e2 || null); });
  });
}
var vanIsAuthorized = function (q, cNumber, cb) {
  if (!tripAuthTable.present) return cb(null, false);
  q.query('SELECT COUNT(*) AS n FROM trip_authorizations WHERE c_number = ?', [cNumber], function (e, r) { cb(e || null, !e && r && Number(r[0].n) > 0); });
};
// Folds trip `from` into trip `to` (same driver, van and date): its services
// join `to`, amounts add up, remarks join, and `from` is soft-deleted.
function foldVanTrip(q, from, to, by, cb) {
  var date = vanS(to.trip_date).slice(0, 10);
  var amount = (parseFloat(to.booking_amount) || 0) + (parseFloat(from.booking_amount) || 0);
  var who = by || 'System';
  q.query(SEED_OWN_AMOUNT_SQL + SEED_OWN_AMOUNT_SQL + ' UPDATE IGNORE trip_service_amounts SET trip_id = ? WHERE trip_id = ?;' +
    ' UPDATE trip_merged_services SET trip_id = ?, trip_date = ? WHERE trip_id = ?;' +
    ' INSERT INTO trip_merged_services (trip_id, trip_date, service_no_id, service_no) VALUES (?, ?, ?, ?);' +
    ' UPDATE trip_created SET booking_amount = ?, remarks = ? WHERE id = ?;' +
    ' UPDATE trip_created SET d_in = 1 WHERE id = ?;' +
    ' INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
    [to.id, from.id, to.id, from.id,
      to.id, date, from.id,
      to.id, date, vanS(from.service_no_id), vanS(from.service_no).split(',')[0].trim() || null,
      amount || null, vanJoinUniq(to.remarks, from.remarks, ' | ') || null, to.id,
      from.id,
      to.id, to.c_number, 'Trip ' + from.c_number + ' (' + vanS(from.service_no) + ') joined this trip: same driver, same van (' + vanS(to.bus_no) + ') that day', '', who,
      from.id, from.c_number, 'Joined trip ' + to.c_number + ': same driver, same van (' + vanS(to.bus_no) + ') that day', '', who],
    function (e) {
      if (e) return cb(e);
      recomputeVanServices(q, to.id, function (e2) {
        if (e2) return cb(e2);
        vanIsAuthorized(q, from.c_number, function (e3, fromAuth) {
          if (e3) return cb(e3);
          unauthorizeIfMixed(q, to, fromAuth, 'trip ' + from.c_number + ' (' + vanS(from.service_no) + ')', who, cb);
        });
      });
    });
}
var VAN_EDIT_FIELDS = ['bus_no', 'driver1_name', 'driver1_id', 'opt_driver1_id', 'opt_driver1_name', 'opt_driver1_mobile',
  'trip_run_status', 'hirer_name', 'phone_number', 'remarks', 'updatedby_id', 'updatedby_name', 'updated_date'];
var VAN_INT_FIELDS = ['driver1_id', 'opt_driver1_id'];
var withConn = function (work, cb) {
  sqldb.getConnection(function (cErr, conn) {
    if (cErr) return cb(cErr);
    conn.beginTransaction(function (tErr) {
      if (tErr) { conn.release(); return cb(tErr); }
      work(conn, function (err, out) {
        if (err) return conn.rollback(function () { conn.release(); cb(err); });
        conn.commit(function (e2) {
          if (e2) return conn.rollback(function () { conn.release(); cb(e2); });
          conn.release();
          cb(null, out);
        });
      });
    });
  });
};

// Called by the trip edit before it writes. Answers null when the edit is an
// ordinary one (the caller then updates the trip as usual), or the result of
// moving the edited service off its trip.
exports.vanEditRegroup = function (data, before, cb) {
  var sid = vanS(data.edit_service_no_id);
  if (vanS(before.vehicle_type) !== 'van' || data.source === 'expense' || !sid) return cb(null, null);
  var eff = function (k) { return data[k] !== undefined && String(data[k]) !== 'undefined' ? data[k] : before[k]; };
  var after = { vehicle_type: 'van', trip_run_status: eff('trip_run_status'), bus_no: eff('bus_no'), driver1_name: eff('driver1_name'), driver1_id: eff('driver1_id'), opt_driver1_mobile: eff('opt_driver1_mobile') };
  var same = exports.vanTripKey(Object.assign({}, before, { vehicle_type: 'van' })) === exports.vanTripKey(after)
    && vanSpecial(before.trip_run_status) === vanSpecial(after.trip_run_status);
  if (same) return cb(null, null);
  var notMine = {};
  withConn(function (conn, done) {
    conn.query('SELECT t.*, ' + vanAuthSel() + ' FROM trip_created t WHERE t.id = ? FOR UPDATE; SELECT id, service_no_id, service_no FROM trip_merged_services WHERE trip_id = ? ORDER BY id; SELECT service_no_id, amount FROM trip_service_amounts WHERE trip_id = ?', [Number(data.id), Number(data.id), Number(data.id)], function (e1, rs) {
      if (e1) return done(e1);
      var parent = rs[0] && rs[0][0], merged = rs[1] || [];
      var known = null;
      (rs[2] || []).forEach(function (a) { if (vanS(a.service_no_id) === sid && a.amount != null) known = parseFloat(a.amount) || 0; });
      var mine = merged.filter(function (m) { return vanS(m.service_no_id) === sid; })[0];
      if (!parent || !merged.length || (!mine && vanS(parent.service_no_id) !== sid)) return done(null, notMine);
      var q1, p1;
      if (mine) { q1 = 'DELETE FROM trip_merged_services WHERE id = ?;'; p1 = [mine.id]; }
      else { q1 = 'UPDATE trip_created SET service_no_id = ? WHERE id = ?; DELETE FROM trip_merged_services WHERE id = ?;'; p1 = [merged[0].service_no_id, parent.id, merged[0].id]; }
      // The trip's Amount covers all its services: the moved one takes its
      // share unless the edit typed a new Amount for it.
      var n = 1 + merged.length, pAmt = parseFloat(parent.booking_amount) || 0;
      var given = data.booking_amount !== undefined && String(data.booking_amount) !== 'undefined';
      var fAmt = parseFloat(data.booking_amount) || 0;
      var newAmt = 0, keepAmt = pAmt;
      if (known !== null) {
        // The service's own amount is known: it leaves with it (or with what
        // the edit typed for it), and the trip keeps the rest.
        newAmt = data._svc ? (parseFloat(data._svc.amount) || 0) : known;
        keepAmt = Math.max(0, pAmt - known);
      }
      else if (given && fAmt !== pAmt) newAmt = fAmt;
      else if (pAmt > 0) { newAmt = Math.round(pAmt / n); keepAmt = pAmt - newAmt; }
      q1 += ' DELETE FROM trip_service_amounts WHERE trip_id = ? AND service_no_id = ?;';
      p1.push(parent.id, sid);
      q1 += ' UPDATE trip_created SET booking_amount = ? WHERE id = ?';
      p1.push(keepAmt || null, parent.id);
      conn.query(q1, p1, function (e2) {
        if (e2) return done(e2);
        conn.query('SELECT id, serviceNo, line_code FROM driverone WHERE id = ?', [sid], function (e3, rr) {
          if (e3) return done(e3);
          var route = (rr && rr[0]) || {};
          var row = Object.assign({}, parent);
          delete row.id; delete row.authorized;
          VAN_EDIT_FIELDS.forEach(function (k) {
            if (data[k] === undefined || String(data[k]) === 'undefined') return;
            row[k] = VAN_INT_FIELDS.indexOf(k) >= 0 && vanS(data[k]) === '' ? null : data[k];
          });
          row.service_no_id = sid;
          row.service_no = vanS(route.serviceNo) || (mine && mine.service_no) || vanS(parent.service_no).split(',')[0].trim();
          row.line_code = vanS(route.line_code) || null;
          row.booking_amount = newAmt || null;
          var svc = row.service_no;
          var who = vanS(data.updatedby_name) || 'System', whoId = vanS(data.updatedby_id);
          var moveNote = function (to) { return 'Service ' + svc + ' moved off this trip to trip ' + to + ' (van ' + (vanS(parent.bus_no) || '—') + ' -> ' + (vanS(row.bus_no) || '—') + (vanS(row.trip_run_status) !== vanS(parent.trip_run_status) ? ', ' + (vanS(row.trip_run_status) || 'Running') : '') + '). Its other services stay as they were'; };
          var finishParent = function (toNumber, msg) {
            recomputeVanServices(conn, parent.id, function (e4) {
              if (e4) return done(e4);
              conn.query('INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)', [parent.id, parent.c_number, moveNote(toNumber), whoId, who], function (e5) {
                if (e5) return done(e5);
                done(null, { affectedRows: 1, regrouped: true, msg: msg });
              });
            });
          };
          findVanTripFor(conn, row, parent.id, function (e6, target) {
            if (e6) return done(e6);
            if (target) {
              return conn.query(SEED_OWN_AMOUNT_SQL + ' ' + SET_SERVICE_AMOUNT_SQL + ' INSERT INTO trip_merged_services (trip_id, trip_date, service_no_id, service_no) VALUES (?, ?, ?, ?); UPDATE trip_created SET booking_amount = ? WHERE id = ?; INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)',
                [target.id, target.id, sid, svcAmt(newAmt),
                  target.id, vanS(target.trip_date).slice(0, 10), sid, svc, ((parseFloat(target.booking_amount) || 0) + newAmt) || null, target.id,
                  target.id, target.c_number, 'Service ' + svc + ' moved here from trip ' + parent.c_number + ': same driver, same van (' + vanS(target.bus_no) + ') that day', whoId, who], function (e7) {
                  if (e7) return done(e7);
                  recomputeVanServices(conn, target.id, function (e8) {
                    if (e8) return done(e8);
                    unauthorizeIfMixed(conn, target, Number(parent.authorized) > 0, 'service ' + svc, who, function (e8b) {
                    if (e8b) return done(e8b);
                    finishParent(target.c_number, svc + ' moved to trip ' + target.c_number + ' (same driver on ' + vanS(target.bus_no) + ')');
                    });
                  });
                });
            }
            refnum.nextRefNumbers(conn, 'trip_created', 'T', vanS(parent.trip_date).slice(0, 10), 1, function (e9, nums) {
              if (e9) return done(e9);
              conn.query('SELECT COALESCE(MAX(c_id), 0) AS c FROM trip_created', function (e10, cr) {
                if (e10) return done(e10);
                row.c_number = nums[0]; row.c_id = (Number(cr[0].c) || 0) + 1;
                conn.query('INSERT INTO trip_created SET ?', [row], function (e11, res) {
                  if (e11) return done(e11);
                  var newId = res.insertId;
                  var q = SET_SERVICE_AMOUNT_SQL + ' INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)';
                  var p = [newId, sid, svcAmt(newAmt), newId, row.c_number, 'Service ' + svc + ' moved here from trip ' + parent.c_number + ' (van ' + (vanS(parent.bus_no) || '—') + ' -> ' + (vanS(row.bus_no) || '—') + ')', whoId, who];
                  if (Number(parent.authorized) > 0) {
                    q += '; INSERT INTO trip_authorizations (c_number, trip_id, authorized_by_id, authorized_by_name, authorized_at) SELECT ?, ?, authorized_by_id, authorized_by_name, authorized_at FROM trip_authorizations WHERE c_number = ? LIMIT 1';
                    p.push(row.c_number, newId, parent.c_number);
                  }
                  conn.query(q, p, function (e12) {
                    if (e12) return done(e12);
                    finishParent(row.c_number, svc + ' is now trip ' + row.c_number + (vanS(row.bus_no) ? ' on ' + vanS(row.bus_no) : ''));
                  });
                });
              });
            });
          });
        });
      });
    });
  }, function (err, out) {
    if (err) return cb(err);
    cb(null, out === notMine ? null : out);
  });
};

// Called after an ordinary van trip edit: when the trip now has the same driver
// and van as another open trip that date, it joins that trip.
exports.foldEditedVanTrip = function (id, by, cb) {
  sqldb.query('SELECT t.*, ' + vanAuthSel() + " FROM trip_created t WHERE t.id = ? AND t.d_in = 0 AND t.vehicle_type = 'van'", [Number(id)], function (e, rows) {
    var t = !e && rows && rows[0];
    if (!t || !vanUnlocked(t)) return cb(e || null, null);
    findVanTripFor(sqldb, t, t.id, function (e2, target) {
      if (e2 || !target) return cb(e2 || null, null);
      withConn(function (conn, done) { foldVanTrip(conn, t, target, by, done); }, function (e3) {
        if (e3) return cb(e3);
        cb(null, 'Trip ' + t.c_number + ' joined trip ' + target.c_number + ' (same driver, same van ' + vanS(target.bus_no) + ')');
      });
    });
  });
};

// Once (2026-12-15): van trips split apart or saved separately while merging
// was off are folded back - same driver, same van, same date, open (no filed
// expense, voucher or approval). v2 (2026-12-16) also folds an authorized trip
// with one that is not, which then needs authorizing again. The earliest
// trip keeps its number; the others are soft-deleted with a note on both.
var REMERGE_FLAG = 'van_remerge_v2';
exports.remergeVanTrips = function (callback) {
  callback = callback || function () {};
  sqldb.query('SELECT setting_value FROM app_settings WHERE setting_key = ?', [REMERGE_FLAG], function (fErr, fRows) {
    if (fErr) return callback(fErr);
    if (fRows && fRows.length) return callback(null, { skipped: 'already done' });
    sqldb.query('SELECT t.*, ' + vanAuthSel() + " FROM trip_created t WHERE t.d_in = 0 AND t.vehicle_type = 'van' AND t.trip_date >= '2026-11-12' AND COALESCE(t.trip_run_status, '') NOT IN ('Halt', 'Road Service') ORDER BY t.trip_date, t.id", function (err, trips) {
      if (err) return callback(err);
      var groups = {}, order = [];
      (trips || []).forEach(function (t) {
        if (!vanUnlocked(t)) return;
        var k = exports.vanTripKey(Object.assign({}, t, { vehicle_type: 'van' }));
        if (!k) return;
        var g = vanS(t.trip_date).slice(0, 10) + '|' + k;
        if (!groups[g]) { groups[g] = []; order.push(g); }
        groups[g].push(t);
      });
      var jobs = order.map(function (g) { return groups[g]; }).filter(function (l) { return l.length > 1; });
      var done = [], failed = [], i = 0;
      var next = function () {
        if (i >= jobs.length) {
          if (done.length) console.log('[van remerge] ' + done.length + ' trip(s): ' + done.join('; '));
          if (failed.length) { console.log('[van remerge] failed:', failed.join('; ')); return callback(null, { done: done, failed: failed }); }
          return sqldb.query("INSERT INTO app_settings (setting_key, setting_value, updated_by, u_ts) VALUES (?, ?, 'system', NOW()) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)", [REMERGE_FLAG, String(done.length)], function () {
            callback(null, { done: done, failed: failed });
          });
        }
        var list = jobs[i++], keep = list[0], rest = list.slice(1);
        withConn(function (conn, fin) {
          var j = 0;
          var step = function (e) {
            if (e) return fin(e);
            if (j >= rest.length) return fin(null);
            var from = rest[j++];
            // `keep` gains each folded trip's amount and remarks as it goes.
            conn.query('SELECT * FROM trip_created WHERE id = ?', [keep.id], function (eK, kr) {
              if (eK) return fin(eK);
              foldVanTrip(conn, from, kr[0], 'System', step);
            });
          };
          step();
        }, function (e) {
          var label = keep.c_number + ' <- ' + rest.map(function (r) { return r.c_number; }).join(', ');
          if (e) failed.push(label + ': ' + e.message); else done.push(label);
          next();
        });
      };
      next();
    });
  });
};
setTimeout(function () {
  exports.remergeVanTrips(function (err) { if (err) console.log('[van remerge] failed:', err.message); });
}, 25000).unref();

// Van trips saved while a driver's services were merged into one trip are
// split back into one trip per service (2026-12-15): editing the van of a
// merged trip moved every service on it. Each extra service gets a trip of its
// own with a new T number for the trip's date, the parent's details, the
// service's own line code, and the parent's authorization. Left as they are: a
// trip whose expense is filed, that has a voucher or an approval/rejection, or
// that carries an Amount (an opting pay or hire added up across the services,
// which cannot be divided). Runs once, marked in app_settings.
var SPLIT_FLAG = 'van_split_merged_v1';
exports.splitMergedVanTrips = function (callback) {
  callback = callback || function () {};
  var s = function (v) { return String(v == null ? '' : v).trim(); };
  sqldb.query("SELECT setting_value FROM app_settings WHERE setting_key = ?", [SPLIT_FLAG], function (fErr, fRows) {
    if (fErr) return callback(fErr);
    if (fRows && fRows.length) return callback(null, { skipped: 'already done' });
    sqldb.query("SELECT DISTINCT t.id FROM trip_created t JOIN trip_merged_services m ON m.trip_id = t.id WHERE t.d_in = 0 AND t.vehicle_type = 'van' AND COALESCE(t.status, 0) <> 1 AND COALESCE(t.admin_status, 0) = 0 AND COALESCE(t.voucher_number, '') = '' AND COALESCE(t.booking_amount, 0) = 0 ORDER BY t.id", function (err, list) {
      if (err) return callback(err);
      var done = [], failed = [], i = 0;
      var next = function () {
        if (i >= list.length) {
          if (done.length) console.log('[van split] split ' + done.length + ' merged van trip(s): ' + done.join('; '));
          if (failed.length) console.log('[van split] failed:', failed.join('; '));
          if (failed.length) return callback(null, { done: done, failed: failed });
          return sqldb.query("INSERT INTO app_settings (setting_key, setting_value, updated_by, u_ts) VALUES (?, ?, 'system', NOW()) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)", [SPLIT_FLAG, String(done.length)], function () {
            callback(null, { done: done, failed: failed });
          });
        }
        var id = list[i++].id;
        splitOne(id, function (e, label) { if (e) failed.push(id + ': ' + e.message); else if (label) done.push(label); next(); });
      };
      next();
    });
  });

  function splitOne(tripId, cb) {
    sqldb.getConnection(function (cErr, conn) {
      if (cErr) return cb(cErr);
      var fail = function (e) { conn.rollback(function () { conn.release(); cb(e); }); };
      conn.beginTransaction(function (tErr) {
        if (tErr) { conn.release(); return cb(tErr); }
        conn.query('SELECT * FROM trip_created WHERE id = ? FOR UPDATE', [tripId], function (e1, pr) {
          if (e1) return fail(e1);
          var parent = pr && pr[0];
          if (!parent) return fail(new Error('trip not found'));
          conn.query('SELECT id, service_no_id, service_no FROM trip_merged_services WHERE trip_id = ? ORDER BY id', [tripId], function (e2, ms) {
            if (e2) return fail(e2);
            if (!ms || !ms.length) { conn.rollback(function () { conn.release(); cb(null, ''); }); return; }
            var ids = [parent.service_no_id].concat(ms.map(function (m) { return m.service_no_id; })).filter(function (v) { return s(v); });
            conn.query('SELECT id, serviceNo, line_code FROM driverone WHERE id IN (?)', [ids.length ? ids : [0]], function (e3, routes) {
              if (e3) return fail(e3);
              var route = {};
              (routes || []).forEach(function (r) { route[String(r.id)] = r; });
              var codes = s(parent.line_code).split(',').map(function (x) { return x.trim(); }).filter(Boolean);
              var codeFor = function (sid) {
                var own = s(route[String(sid)] && route[String(sid)].line_code);
                return own || (codes.length === 1 ? codes[0] : own) || null;
              };
              var serviceName = function (sid, fallback) { return s(route[String(sid)] && route[String(sid)].serviceNo) || s(fallback); };
              var tripDate = s(parent.trip_date).slice(0, 10);
              refnum.nextRefNumbers(conn, 'trip_created', 'T', tripDate, ms.length, function (e4, numbers) {
                if (e4) return fail(e4);
                conn.query('SELECT COALESCE(MAX(c_id), 0) AS c FROM trip_created', function (e5, cr) {
                  if (e5) return fail(e5);
                  var cId = Number(cr[0].c) || 0;
                  conn.query('SELECT * FROM trip_authorizations WHERE c_number = ? LIMIT 1', [parent.c_number], function (e6, ar) {
                    var auth = !e6 && ar && ar[0];
                    var made = [], k = 0;
                    var insertNext = function () {
                      if (k >= ms.length) return finish();
                      var m = ms[k], num = numbers[k];
                      k++;
                      var row = Object.assign({}, parent);
                      delete row.id;
                      row.c_number = num; row.c_id = ++cId;
                      row.service_no_id = m.service_no_id; row.service_no = serviceName(m.service_no_id, m.service_no);
                      row.line_code = codeFor(m.service_no_id);
                      row.booking_amount = null;
                      conn.query('INSERT INTO trip_created SET ?', [row], function (e7, res) {
                        if (e7) return fail(e7);
                        var newId = res.insertId;
                        made.push(num + ' (' + row.service_no + ')');
                        var note = 'Split from trip ' + parent.c_number + ': service ' + row.service_no + ' was merged into it and is now a trip of its own';
                        conn.query('INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)', [newId, num, note, '', 'System'], function (e8) {
                          if (e8) return fail(e8);
                          if (!auth) return insertNext();
                          conn.query('INSERT INTO trip_authorizations (c_number, trip_id, authorized_by_id, authorized_by_name, authorized_at) VALUES (?, ?, ?, ?, ?)', [num, newId, auth.authorized_by_id, auth.authorized_by_name, auth.authorized_at], function (e9) {
                            if (e9) return fail(e9);
                            insertNext();
                          });
                        });
                      });
                    };
                    var finish = function () {
                      var own = serviceName(parent.service_no_id, s(parent.service_no).split(',')[0]);
                      conn.query('UPDATE trip_created SET service_no = ?, line_code = ? WHERE id = ?; DELETE FROM trip_merged_services WHERE trip_id = ?; INSERT INTO trip_edit_history (trip_id, c_number, changes_note, changed_by_id, changed_by_name) VALUES (?, ?, ?, ?, ?)',
                        [own, codeFor(parent.service_no_id), tripId, tripId, tripId, parent.c_number, 'Services split into trips of their own: ' + made.join(', ') + '. This trip keeps ' + own, '', 'System'], function (e10) {
                          if (e10) return fail(e10);
                          conn.commit(function (e11) {
                            if (e11) return fail(e11);
                            conn.release();
                            cb(null, parent.c_number + ' -> ' + own + ' + ' + made.join(', '));
                          });
                        });
                    };
                    insertNext();
                  });
                });
              });
            });
          });
        });
      });
    });
  }
};
// Run a little after boot (trip tables are created at boot too). Not in tests
// that load this module and exit sooner.
setTimeout(function () {
  exports.splitMergedVanTrips(function (err) { if (err) console.log('[van split] failed:', err.message); });
}, 15000).unref();

// No longer run at boot: it cleaned up trips saved before the merge rule, and
// a driver may now keep separate trips that day (an edit allows it), which a
// boot-time run would quietly fold into one.
