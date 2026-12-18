var appmdl = require("../models/mainModel");
const sqldb = require("../config/dbconnect");
const { guardApprovedVoucher, isApprovedEditor } = require("../utils/approvedVouchers");
// An approved trip expense is locked for everyone except the approved editors
// (see utils/approvedVouchers.js), who may still edit or delete it.
function tripExpenseLock(req, c_number, callback) {
  isApprovedEditor(req.auth && req.auth.usid, function (ok) {
    if (ok) return callback(null, '');
    appmdl.tripExpenseLockMdl(c_number, callback);
  });
}
var jwt = require("jsonwebtoken");
const axios = require("axios");
var masterVldtr = require("../validators/mstrVldt");
const request = require("request");
var fs = require("fs");
var path = require("path");
var moment = require("moment");

// Driver/Staff/Helper document uploads (Aadhar, DL, UPI scans) are written to
// disk and the DB stores a public URL pointing at them. In production this
// app runs alongside a sibling `public_html` folder served by the live web
// server at samanvitravels.in. Outside production that folder doesn't exist,
// so the write silently failed (or wrote nowhere reachable) while the DB
// still recorded the samanvitravels.in URL — the image could never load.
// Fall back to a local folder this app serves itself so uploads work
// wherever the backend runs, without changing production behavior.
// Resolved against process.cwd() (this app is always launched via `node app.js`
// from inside samanviBackend/), matching the original code's relative-path
// behavior exactly — not __dirname, which would be off by a directory level
// since this file lives in controllers/.
var IMAGE_UPLOAD_DIR_PROD = path.join(process.cwd(), "..", "public_html", "dashboardimages", "images");
var IMAGE_UPLOAD_DIR_LOCAL = path.join(process.cwd(), "uploads", "dashboardimages", "images");
var USE_LOCAL_IMAGE_DIR = !fs.existsSync(IMAGE_UPLOAD_DIR_PROD);
if (USE_LOCAL_IMAGE_DIR) fs.mkdirSync(IMAGE_UPLOAD_DIR_LOCAL, { recursive: true });
var IMAGE_UPLOAD_DIR = USE_LOCAL_IMAGE_DIR ? IMAGE_UPLOAD_DIR_LOCAL : IMAGE_UPLOAD_DIR_PROD;
// Derived per-request from the actual host that was hit, not hardcoded — this
// backend has been deployed under more than one domain (e.g. samanviapi.
// godavariwave.com), and a hardcoded domain here silently breaks every image
// URL the moment the deployment domain doesn't match whatever string was typed
// in at the time: the file saves fine, but the URL returned to the browser
// points at a domain that was never serving it, so the <img> just shows broken.
function getImageBaseUrl(req) {
  var origin = req.protocol + "://" + req.get("host");
  return USE_LOCAL_IMAGE_DIR
    ? origin + "/uploads/dashboardimages/images"
    : origin + "/dashboardimages/images";
}
var unirest = require("unirest");
var JWT_SECRET = "7b4743fec0c12eb2da50be672c3988a4";

const OTP_EXPIRY_MINUTES = 5;
const otpStore = new Map(); // Example in-memory store

const schedulecalendarEvent = require("../utils/index");

const crypto = require("crypto");
const { Console } = require("console");

const fsecretKey = Buffer.from("KUHClb5flJsboviTKv32bjL4hgjt1ADR", "utf8");

//decryption code starts
// Decrypt the payload
function validateSignature(encryptedPayload, signature) {
  const calculatedSignature = crypto
    .createHmac("sha256", fsecretKey)
    .update(encryptedPayload)
    .digest("hex");
  if (calculatedSignature !== signature) {
    throw new Error("Invalid signature: Payload has been tampered with.");
  }
}

function decryptPayload(encryptedPayload) {
  try {
    // Decode the Base64-encrypted payload
    const encryptedBuffer = Buffer.from(encryptedPayload, "base64");

    // Decrypt using AES-256/ECB/No Padding
    const decipher = crypto.createDecipheriv("aes-256-ecb", fsecretKey, null); // No IV needed for ECB
    decipher.setAutoPadding(false); // No Padding mode

    let decrypted = decipher.update(encryptedBuffer, "base64", "utf8");
    decrypted += decipher.final("utf8");

    // Remove the padding manually
    const paddingSize = decrypted.charCodeAt(decrypted.length - 1);
    decrypted = decrypted.slice(0, -paddingSize);

    return JSON.parse(decrypted); // Return the parsed JSON
  } catch (error) {
    console.error("Decryption failed:", error.message);
    throw new Error("Failed to decrypt payload");
  }
}

//decryption code ends

exports.getvouchermodaldataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getvouchermodaldataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getbankbulkpaymentsCtrl = function (req, res) {
  appmdl.getbankbulkpaymentsMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

const USER_INACTIVE_MSG = "Your account is inactive. Please contact the administrator.";
const NUMBER_IN_USE_MSG = "This mobile number is already assigned to an active user.";
// The unique index on users.active_number refused the save: another request
// claimed the number between our check and this write.
const isNumberInUseError = (err) => Boolean(err && err.code === "ER_DUP_ENTRY" && /active_number/.test(err.message));

exports.getdashotpCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;

  try {
    validateSignature(encryptedPayload, signature);
  } catch (e) {
    console.error("Signature validation failed:", e.message);
    return res.send({ status: 400, msg: "Invalid request signature" });
  }

  let data;
  try {
    data = decryptPayload(encryptedPayload);
  } catch (e) {
    console.error("Decryption failed:", e.message);
    return res.send({ status: 400, msg: "Invalid payload" });
  }

  appmdl.check_user_mobilenoMdl(data, function (err, results) {
    if (err) {
      console.log(err, 75);
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    if (results && results.length > 0 && Number(results[0].is_active) === 0) {
      return res.send({ status: 202, message: USER_INACTIVE_MSG });
    }
    if (results && results.length > 0) {
      var loginotp = "";
      const characters = "ABCDEFGHJKLMNPQRSTWXYZ"; // No numbers here

      for (let i = 0; i < 6; i++) {
        const randomDigit = Math.floor(Math.random() * 9) + 1; // Digits from 1-9
        loginotp += randomDigit;
      }

      console.log(loginotp, "hi");

      otpStore.set(results[0].number, {
        loginotp,
        expiry: Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000,
      });

      var message =
        "Samanvi Travels Dashboard " +
        loginotp +
        " is the OTP to complete your login. It is valid for 5 minutes. Please do not share with anyone. Team Amaravathi.";

      // Whatsapp notification start
      // var req = unirest("POST", "https://live-mt-server.wati.io/6023/api/v1/sendTemplateMessages");
      // req.headers({
      //   "postman-token": "1bd5d6f3-15e6-ffd8-4f3a-39fd50d26819",
      //   "cache-control": "no-cache",
      //   "content-type": "application/json",
      //   "authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiIyMDY1MTFmYy1kMDVjLTRkN2YtODQ4ZS1lNGQ4MTQ0YjdjMzIiLCJ1bmlxdWVfbmFtZSI6InNlb0BhbWFyYXZhdGhpc29mdHdhcmUuY29tIiwibmFtZWlkIjoic2VvQGFtYXJhdmF0aGlzb2Z0d2FyZS5jb20iLCJlbWFpbCI6InNlb0BhbWFyYXZhdGhpc29mdHdhcmUuY29tIiwiYXV0aF90aW1lIjoiMDMvMjAvMjAyNSAwNzoxNTo1NCIsInRlbmFudF9pZCI6IjYwMjMiLCJkYl9uYW1lIjoibXQtcHJvZC1UZW5hbnRzIiwiaHR0cDovL3NjaGVtYXMubWljcm9zb2Z0LmNvbS93cy8yMDA4LzA2L2lkZW50aXR5L2NsYWltcy9yb2xlIjpbIkJST0FEQ0FTVF9NQU5BR0VSIiwiVEVNUExBVEVfTUFOQUdFUiIsIkNPTlRBQ1RfTUFOQUdFUiIsIk9QRVJBVE9SIiwiREVWRUxPUEVSIiwiQVVUT01BVElPTl9NQU5BR0VSIl0sImV4cCI6MjUzNDAyMzAwODAwLCJpc3MiOiJDbGFyZV9BSSIsImF1ZCI6IkNsYXJlX0FJIn0.vLcS44UYt7E2tO0UGmXOa2IWtZIF3svip14LifPw5bc"
      // });

      // req.type("json");
      // req.send({
      //   "template_name": "otp_new_amvt",
      //   "broadcast_name": "string",
      //   "receivers": [
      //     {
      //       "whatsappNumber": "91" + results[0].number,
      //       "customParams": [
      //         {
      //           "name": "1",
      //           "value": loginotp
      //         }
      //       ]
      //     }
      //   ]
      // });
      // req.end(function (res) {
      //   // console.log(res)
      // });

      // const title = "Samanvi Travels Dashboard ";

      // let config = {
      //   method: 'Get',
      //   maxBodyLength: Infinity,
      //   // url: `https://www.amaravathisoftware.com/apdatacenterSMS/?ph=${phonenumber}&onetime=${otp}&title=${title}`,
      //   url: `https://www.amaravathisoftware.com/apdatacenterSMS/sms_service.php?ph=${results[0].number}&onetime=${loginotp}&title=${title}`,

      //   headers: {
      //     'Content-Type': 'application/json'
      //   }
      // };

      // axios.request(config)
      //   .then((response) => {
      //     console.log(JSON.stringify(response.data, 21));
      //   }).catch((error) => {
      //     console.log(error, 22);
      //   });
      res.send({ status: 200 });
    } else {
      res.send({ status: 202, message: "invalid UserName or Password" });
    }
  });
};

exports.getUserDataCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;

  try {
    validateSignature(encryptedPayload, signature);
  } catch (e) {
    console.error("Signature validation failed:", e.message);
    return res.send({ status: 400, msg: "Invalid request signature" });
  }

  let pdata;
  try {
    pdata = decryptPayload(encryptedPayload);
  } catch (e) {
    console.error("Decryption failed:", e.message);
    return res.send({ status: 400, msg: "Invalid payload" });
  }
  var phone = pdata.phone;
  var usr_pwd = pdata.usr_pwd;

  console.log(phone, 176);
  console.log(usr_pwd, 177);

  appmdl.checkUserExistMdl([phone, usr_pwd], function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    if (results && results.length > 0 && Number(results[0].is_active) === 0) {
      otpStore.delete(phone);
      return res.send({ status: 202, message: USER_INACTIVE_MSG });
    }
    if (results && results.length > 0) {
      var usid = results[0].id;
      var department_id = results[0].department_id;
      var department_name = results[0].department_name;
      var role_type = results[0].role_type;
      appmdl.getUserDataMdl(results[0].id, function (err, usrMenu) {
        if (err) {
          res.send({ status: 500, msg: err });
          return;
        }
        usrMenu[1].map((res) => {
          res.submenu = [];
        });
        usrMenu[0].map((res) => {
          var subdata = usrMenu[1].filter((obj) => {
            return obj.module_id == res.id;
          });
          if (subdata.length) {
            res.submenu = subdata;
          } else {
            res.submenu = [];
          }
        });
        //
        const payload = {
          usid,
          department_id,
          department_name,
          role_type,
        };
        const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: "24h" });
        res.send({
          status: 200,
          data: usrMenu[0],
          usr_data: results,
          acstkn: accessToken,
        });
        otpStore.delete(phone);
      });
    } else {
      otpStore.delete(phone);
      res.send({ status: 202, message: "Invalid Credentials" });
    }
  });
};
exports.get_user_moduleslist = function (req, res) {
  // var reqdata = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.get_user_moduleslist(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.houseimageeditCtrl = function (req, res) {
  // var reviewArr = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var reviewArr = payload;
  var reviewImgArr = reviewArr.imagedata;
  var imageupload1 = "";
  var array = reviewImgArr[0].reviewimg.split(",");
  var datetimestamp = Date.now();
  var random_number = Math.floor(100000 + Math.random() * 900000);
  var unicnumber = random_number + "" + datetimestamp;
  var base64Data = array[1];
  var filetype = reviewImgArr[0].filetype;
  fs.writeFile(
    "../public_html/uploadfiles/user_profiles/" + unicnumber + "." + filetype,
    base64Data,
    "base64",
    function (err) { }
  );
  imageupload1 =
    "https://amaravathi.it/uploadfiles/user_profiles/" +
    unicnumber +
    "." +
    filetype;

  appmdl.houseimageeditMdl(imageupload1, reviewArr, function (err, imgresults) {
    if (err) {
      res.send({ status: 500, msg: "Data Submitted Failed" });
      return;
    }

    res.send({ status: 200, data: imgresults });
  });
};

exports.getusermainmodulesCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.getusermainmodulesMdl(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    var usermodules = Object.values(
      results.reduce((r, o) => {
        r[o.module_id] = r[o.module_id] || {
          order_by: o.order_by,
          module_id: o.module_id,
          module_nm: o.module_nm,
          main_icon: o.main_icon,
          class: "",
          path: o.path,
          badge: "",
          badgeClass: "",
          isExternalLink: 0,
          subcollopescnd: false,
          checkallstatus: "Un Check All",
          checkallmodules: true,
          submenu: [],
          reportdata: [],
        };
        r[o.module_id]["submenu"].push(o);
        return r;
      }, {})
    );

    res.send({ status: 200, data: usermodules });
  });
};

exports.createuserpermissionsCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var pdata = payload;
  var userdetails = pdata.userdetails;
  var permissionmodules = pdata.permissionmodules;
  var requestedRoleId = Number(pdata.role_id);
  var uploadind = pdata.uploadind;
  var document = pdata.document;
  var imageuploadlao = "";
  appmdl.check_user_mobilenoMdl(userdetails, function (err, checkresults) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    // Active users come first; inactive ones do not hold on to the number.
    if (checkresults && checkresults.length > 0 && Number(checkresults[0].is_active) !== 0) {
      res.send({ status: 300, message: NUMBER_IN_USE_MSG });
    } else {
      if (uploadind == 1) {
        var image_url = document.reviewimg;
        var image_name = document.filename;
        var filetype = document.imgtype;
        var imgcnt = 0;
        var array = image_url.split(",");
        var datetimestamp = Date.now();
        var random_number = Math.floor(100000 + Math.random() * 900000);
        var unicnumber = random_number + "" + datetimestamp;
        var base64Data = array[1];
        fs.writeFile(
          "../public_html/uploadfiles/user_profiles/" +
          unicnumber +
          "." +
          filetype,
          base64Data,
          "base64",
          function (err) { }
        );
        imageuploadlao =
          "https://amaravathi.it/uploadfiles/user_profiles/" +
          unicnumber +
          "." +
          filetype;
      }
      appmdl.addUsers2Mdl(userdetails, imageuploadlao, function (err, results) {
        if (err) {
          //console.log()err);
          if (isNumberInUseError(err)) return res.send({ status: 300, message: NUMBER_IN_USE_MSG });

          res.send({ status: 500, data: results });
          return;
        }
        var date = moment().utcOffset("+05:30").format("YYYY-MM-DD HH:mm:ss");
        var user_id = results.insertId;
        const respondCreated = () => res.send({ status: 200, data: results });
        if (ROLE_IDS.has(requestedRoleId)) {
          sqldb.query("INSERT INTO app_user_roles (user_id,role_id,assigned_by) VALUES (?,?,?)", [user_id, requestedRoleId, Number(userdetails.entry_by) || null], function (roleErr) {
            if (roleErr) return res.status(500).send({ status: 500, message: "User created but role assignment failed" });
            respondCreated();
          });
        } else respondCreated();
        if (!Array.isArray(permissionmodules)) permissionmodules = [];
        permissionmodules = permissionmodules.map((obj) => {
          return [
            user_id,
            obj.module_id,
            obj.id,
            obj.entry_by,
            obj.can_add,
            obj.can_edit,
            obj.can_view,
            obj.can_delete,
            obj.can_approve ? 1 : 0,
            obj.can_authorize ? 1 : 0,
          ];
        });
        if (permissionmodules.length) appmdl.postusermenulistMdl(permissionmodules, user_id, function () { });

        var req = unirest(
          "POST",
          "https://live-mt-server.wati.io/421987/api/v1/sendTemplateMessages"
        );

        req.headers({
          "postman-token": "7582f32a-780b-bdb7-dc50-704bff9bd850",
          "cache-control": "no-cache",
          "content-type": "application/json",
          authorization:
            "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiI5NjY5MDQwYS03MDQ0LTRiMGYtYjIyNi0wNTY4OTQ2NmVjNGEiLCJ1bmlxdWVfbmFtZSI6ImluZm9AYW1hcmF2YXRoaXNvZnR3YXJlLmNvbSIsIm5hbWVpZCI6ImluZm9AYW1hcmF2YXRoaXNvZnR3YXJlLmNvbSIsImVtYWlsIjoiaW5mb0BhbWFyYXZhdGhpc29mdHdhcmUuY29tIiwiYXV0aF90aW1lIjoiMDMvMjgvMjAyNSAwODo0NTowNiIsInRlbmFudF9pZCI6IjQyMTk4NyIsImRiX25hbWUiOiJtdC1wcm9kLVRlbmFudHMiLCJodHRwOi8vc2NoZW1hcy5taWNyb3NvZnQuY29tL3dzLzIwMDgvMDYvaWRlbnRpdHkvY2xhaW1zL3JvbGUiOiJBRE1JTklTVFJBVE9SIiwiZXhwIjoyNTM0MDIzMDA4MDAsImlzcyI6IkNsYXJlX0FJIiwiYXVkIjoiQ2xhcmVfQUkifQ.zM-vi6y6KhzfFK5X-Sd_yARC1w1zLqEYCt97afpF0Xo",
        });

        req.type("json");
        req.send({
          template_name: "logn_regstr",
          broadcast_name: "string",
          receivers: [
            {
              whatsappNumber: "91" + userdetails.number,
              customParams: [
                {
                  name: "name",
                  value: userdetails.name,
                },
              ],
            },
          ],
        });

        req.end(function (res) { });
      });
    }
  });
};

exports.geteditusermoduleslistCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;

  // Validate the signature - assuming this throws or returns false on failure
  try {
    validateSignature(encryptedPayload, signature);
  } catch (err) {
    return res.status(400).send({ status: 400, message: "Invalid signature" });
  }

  // Decrypt the payload
  const payload = decryptPayload(encryptedPayload);
  const reqdata = payload;

  // Fetch modules and permissions data
  appmdl.geteditusermoduleslistMdl(reqdata, function (err, results) {
    if (err) {
      return res
        .status(500)
        .send({ status: 500, data: null, error: err.message || err });
    }

    const modules = results[0]; // Array of module objects
    const permissions = results[1]; // Array of permission objects

    // Create a lookup map of permissions keyed by sub_module_id for quick access
    const permissionsMap = {};
    permissions.forEach((perm) => {
      permissionsMap[perm.sub_module_id] = perm;
    });

    // Update each module with matching permissions
    modules.forEach((mod) => {
      const perm = permissionsMap[mod.id];
      if (perm) {
        mod.check_sub_menu = 1;
        mod.can_add = perm.can_add;
        mod.can_view = perm.can_view;
        mod.can_edit = perm.can_edit;
        mod.can_delete = perm.can_delete;
        mod.can_approve = perm.can_approve ? 1 : 0;
        mod.can_authorize = perm.can_authorize ? 1 : 0;
      } else {
        // If no matching permissions, ensure defaults (optional)
        mod.check_sub_menu = 0;
        mod.can_add = 0;
        mod.can_view = 0;
        mod.can_edit = 0;
        mod.can_delete = 0;
        mod.can_approve = 0;
        mod.can_authorize = 0;
      }
    });

    // Send back the updated modules list
    res.status(200).send({ status: 200, data: modules });
  });
};

exports.postusermenulistCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var dataarr = payload;

  var user_id = dataarr[0].user_id;
  dataarr = dataarr.map((obj) => {
    return [
      obj.user_id,
      obj.module_id,
      obj.id,
      obj.entry_by,
      obj.can_add,
      obj.can_edit,
      obj.can_view,
      obj.can_delete,
      obj.can_approve ? 1 : 0,
      obj.can_authorize ? 1 : 0,
    ];
  });
  appmdl.postusermenulistMdl(dataarr, user_id, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getusermoduleslistCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.getusermoduleslistMdl(reqdata, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.helpdeskcount = function (req, res) {
  appmdl.helpdeskcount(req.body, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.problemdone = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.problemdone(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submithelpdata = function (req, res) {
  appmdl.submithelpdata(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getdata = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var dataarr = payload;
  appmdl.getdata(dataarr, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getAllUsersCtrl = function (req, res) {
  appmdl.getAllUsersMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

const ROLE_IDS = new Set([1, 2, 3, 4, 5]);
function rolePayload(req, res) {
  try {
    const { encryptedPayload, signature } = req.body || {};
    validateSignature(encryptedPayload, signature);
    return decryptPayload(encryptedPayload);
  } catch (e) {
    res.status(400).send({ status: 400, message: "Invalid request" });
    return null;
  }
}

exports.getRolesCtrl = function (_req, res) {
  sqldb.query("SELECT id, name FROM app_roles WHERE d_in=0 ORDER BY id", function (err, rows) {
    if (err) return res.status(500).send({ status: 500, message: "Unable to load roles" });
    res.send({ status: 200, data: rows });
  });
};

exports.getRoleModulesCtrl = function (req, res) {
  const payload = rolePayload(req, res);
  if (!payload) return;
  const roleId = Number(payload.role_id);
  if (!ROLE_IDS.has(roleId)) return res.status(400).send({ status: 400, message: "Invalid role" });
  sqldb.query(`SELECT sm.id, sm.module_id, mm.title AS module_nm, sm.title, sm.path, sm.module_order,
      COALESCE(rp.can_view,0) AS check_sub_menu, COALESCE(rp.can_add,0) AS can_add,
      COALESCE(rp.can_edit,0) AS can_edit, COALESCE(rp.can_delete,0) AS can_delete,
      COALESCE(rp.can_view,0) AS can_view, COALESCE(rp.can_approve,0) AS can_approve,
      COALESCE(rp.can_authorize,0) AS can_authorize
    FROM sub_modules sm JOIN main_modules mm ON mm.id=sm.module_id
    LEFT JOIN app_role_permissions rp ON rp.role_id=? AND rp.sub_module_id=sm.id
    WHERE sm.d_in=0 AND mm.d_in=0 ORDER BY mm.order_by, sm.module_order`, [roleId], function (err, rows) {
    if (err) return res.status(500).send({ status: 500, message: "Unable to load role permissions" });
    res.send({ status: 200, data: rows });
  });
};

exports.saveRoleModulesCtrl = function (req, res) {
  const payload = rolePayload(req, res);
  if (!payload) return;
  const roleId = Number(payload.role_id);
  const modules = payload.modules;
  if (!ROLE_IDS.has(roleId) || !Array.isArray(modules)) return res.status(400).send({ status: 400, message: "Invalid role permissions" });
  const rows = modules.map((m) => [roleId, Number(m.module_id), Number(m.id), ...["can_add", "can_edit", "can_delete", "can_view", "can_approve"].map((k) => m[k] ? 1 : 0), roleId <= 2 ? 0 : (m.can_authorize ? 1 : 0)]);
  if (rows.some((r) => !Number.isSafeInteger(r[1]) || !Number.isSafeInteger(r[2]) || r[1] <= 0 || r[2] <= 0)) {
    return res.status(400).send({ status: 400, message: "Invalid module list" });
  }
  sqldb.getConnection(function (connErr, connection) {
    if (connErr) return res.status(500).send({ status: 500, message: "Unable to save role permissions" });
    connection.beginTransaction(function (txErr) {
      if (txErr) { connection.release(); return res.status(500).send({ status: 500, message: "Unable to save role permissions" }); }
      connection.query("DELETE FROM app_role_permissions WHERE role_id=?", [roleId], function (deleteErr) {
        if (deleteErr) return connection.rollback(() => { connection.release(); res.status(500).send({ status: 500, message: "Unable to save role permissions" }); });
        const insert = rows.length ? connection.query("INSERT INTO app_role_permissions (role_id,module_id,sub_module_id,can_add,can_edit,can_delete,can_view,can_approve,can_authorize) VALUES ?", [rows], function (insertErr) {
          if (insertErr) return connection.rollback(() => { connection.release(); res.status(500).send({ status: 500, message: "Unable to save role permissions" }); });
          connection.commit((commitErr) => {
            connection.release();
            if (commitErr) return res.status(500).send({ status: 500, message: "Unable to save role permissions" });
            res.send({ status: 200, message: "Role permissions saved" });
          });
        }) : null;
        if (!insert) connection.commit((commitErr) => {
          connection.release();
          if (commitErr) return res.status(500).send({ status: 500, message: "Unable to save role permissions" });
          res.send({ status: 200, message: "Role permissions saved" });
        });
      });
    });
  });
};

exports.assignUserRoleCtrl = function (req, res) {
  const payload = rolePayload(req, res);
  if (!payload) return;
  const userId = Number(payload.user_id), roleId = Number(payload.role_id);
  if (!Number.isSafeInteger(userId) || userId <= 0 || !ROLE_IDS.has(roleId)) return res.status(400).send({ status: 400, message: "Invalid user or role" });
  const actorId = Number(req.auth && req.auth.usid);
  sqldb.query("SELECT id FROM users WHERE id=? AND d_in=0", [userId], function (findErr, users) {
    if (findErr) return res.status(500).send({ status: 500, message: "Unable to assign role" });
    if (!users || !users.length) return res.status(404).send({ status: 404, message: "User not found" });
    sqldb.query("INSERT INTO app_user_roles (user_id,role_id,assigned_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role_id=VALUES(role_id), assigned_by=VALUES(assigned_by), assigned_at=CURRENT_TIMESTAMP", [userId, roleId, actorId], function (err) {
      if (err) return res.status(500).send({ status: 500, message: "Unable to assign role" });
      res.send({ status: 200, message: "Role assigned" });
    });
  });
};

exports.getUserPermissionOverridesCtrl = function (req, res) {
  const payload = rolePayload(req, res);
  if (!payload) return;
  const userId = Number(payload.user_id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return res.status(400).send({ status: 400, message: "Invalid user" });
  sqldb.query(`SELECT sm.id, sm.module_id, mm.title AS module_nm, sm.title,
      CASE WHEN ov.id IS NOT NULL THEN ov.can_view WHEN ur.user_id IS NOT NULL THEN COALESCE(rp.can_view,0) ELSE COALESCE(p.can_view,0) END AS can_view,
      CASE WHEN ov.id IS NOT NULL THEN ov.can_add WHEN ur.user_id IS NOT NULL THEN COALESCE(rp.can_add,0) ELSE COALESCE(p.can_add,0) END AS can_add,
      CASE WHEN ov.id IS NOT NULL THEN ov.can_edit WHEN ur.user_id IS NOT NULL THEN COALESCE(rp.can_edit,0) ELSE COALESCE(p.can_edit,0) END AS can_edit,
      CASE WHEN ov.id IS NOT NULL THEN ov.can_delete WHEN ur.user_id IS NOT NULL THEN COALESCE(rp.can_delete,0) ELSE COALESCE(p.can_delete,0) END AS can_delete,
      CASE WHEN ov.id IS NOT NULL THEN ov.can_approve WHEN ur.user_id IS NOT NULL THEN COALESCE(rp.can_approve,0) ELSE COALESCE(p.can_approve,0) END AS can_approve,
      CASE WHEN ov.id IS NOT NULL THEN ov.can_authorize WHEN ur.user_id IS NOT NULL THEN CASE WHEN ur.role_id IN (1,2) THEN 0 ELSE COALESCE(rp.can_authorize,0) END ELSE COALESCE(p.can_authorize,0) END AS can_authorize
    FROM sub_modules sm JOIN main_modules mm ON mm.id=sm.module_id AND mm.d_in=0
    LEFT JOIN app_user_roles ur ON ur.user_id=?
    LEFT JOIN app_role_permissions rp ON rp.role_id=ur.role_id AND rp.sub_module_id=sm.id
    LEFT JOIN permissions p ON p.user_id=? AND p.sub_module_id=sm.id AND p.d_in=0
    LEFT JOIN app_user_permission_overrides ov ON ov.user_id=? AND ov.sub_module_id=sm.id
    WHERE sm.d_in=0 ORDER BY mm.order_by, sm.module_order`, [userId, userId, userId], function (err, rows) {
    if (err) return res.status(500).send({ status: 500, message: "Unable to load user permissions" });
    res.send({ status: 200, data: rows });
  });
};

exports.saveUserPermissionOverridesCtrl = function (req, res) {
  const payload = rolePayload(req, res);
  if (!payload) return;
  const userId = Number(payload.user_id), modules = payload.modules;
  if (!Number.isSafeInteger(userId) || userId <= 0 || (!Array.isArray(modules) && payload.reset !== true)) return res.status(400).send({ status: 400, message: "Invalid user permissions" });
  if (payload.reset === true) return sqldb.query("DELETE FROM app_user_permission_overrides WHERE user_id=?", [userId], function (err) {
    if (err) return res.status(500).send({ status: 500, message: "Unable to reset user permissions" });
    res.send({ status: 200, message: "User permissions reset" });
  });
  sqldb.query("SELECT id FROM users WHERE id=? AND d_in=0", [userId], function (roleErr, users) {
    if (roleErr) return res.status(500).send({ status: 500, message: "Unable to save user permissions" });
    if (!users || !users.length) return res.status(404).send({ status: 404, message: "User not found" });
    const rows = modules.map((m) => [userId, Number(m.module_id), Number(m.id), ...["can_add", "can_edit", "can_delete", "can_view", "can_approve"].map((k) => m[k] ? 1 : 0), m.can_authorize ? 1 : 0]);
    if (rows.some((r) => !Number.isSafeInteger(r[1]) || !Number.isSafeInteger(r[2]) || r[1] <= 0 || r[2] <= 0)) return res.status(400).send({ status: 400, message: "Invalid module list" });
    sqldb.getConnection(function (connErr, connection) {
      if (connErr) return res.status(500).send({ status: 500, message: "Unable to save user permissions" });
      connection.beginTransaction(function (txErr) {
        if (txErr) { connection.release(); return res.status(500).send({ status: 500, message: "Unable to save user permissions" }); }
        connection.query("DELETE FROM app_user_permission_overrides WHERE user_id=?", [userId], function (deleteErr) {
          if (deleteErr) return connection.rollback(() => { connection.release(); res.status(500).send({ status: 500, message: "Unable to save user permissions" }); });
          const insertRows = rows;
          const finish = (insertErr) => {
            if (insertErr) return connection.rollback(() => { connection.release(); res.status(500).send({ status: 500, message: "Unable to save user permissions" }); });
            connection.commit((commitErr) => {
              connection.release();
              if (commitErr) return res.status(500).send({ status: 500, message: "Unable to save user permissions" });
              res.send({ status: 200, message: "User permissions saved" });
            });
          };
          if (!insertRows.length) return finish(null);
          connection.query("INSERT INTO app_user_permission_overrides (user_id,module_id,sub_module_id,can_add,can_edit,can_delete,can_view,can_approve,can_authorize) VALUES ?", [insertRows], function (insertErr) { finish(insertErr); });
        });
      });
    });
  });
};

// The signed-in user's current menu (modules + permitted sub-modules), in the
// same shape login returns. The app re-reads it so a permission change or a
// deactivation takes effect without signing out. The user comes from the
// token, never from the request, so nobody can read another user's menu.
exports.getMyMenuCtrl = function (req, res) {
  let usid;
  try {
    const token = String(req.headers["authorization"] || "").split(" ")[1];
    usid = Number(jwt.verify(token, JWT_SECRET).usid);
  } catch (e) {
    return res.send({ status: 401, msg: "Invalid token" });
  }
  if (!usid) return res.send({ status: 401, msg: "Invalid token" });
  appmdl.getActiveUserMdl(usid, function (err, users) {
    if (err) return res.send({ status: 500, msg: "Server Error" });
    // Deactivated since signing in: the app treats 401 as signed out.
    if (!users || !users.length) return res.send({ status: 401, msg: "User is inactive" });
    appmdl.getUserDataMdl(usid, function (err2, usrMenu) {
      if (err2) return res.send({ status: 500, msg: "Server Error" });
      usrMenu[0].forEach((mod) => {
        mod.submenu = usrMenu[1].filter((sub) => sub.module_id == mod.id);
      });
      res.send({ status: 200, data: usrMenu[0], usr_data: users });
    });
  });
};

// Edits an existing user's profile, role and (optionally) password. A blank
// password keeps the current one. The mobile number is the login, so it must
// stay unique among active users; an inactive user may share one.
exports.updateUserCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  let u;
  try {
    validateSignature(encryptedPayload, signature);
    u = decryptPayload(encryptedPayload);
  } catch (e) {
    return res.send({ status: 400, message: "Invalid request" });
  }
  const id = Number(u && u.id);
  const name = String((u && u.name) || "").trim();
  const number = String((u && u.number) || "").trim();
  const roleType = Number(u && u.role_type);
  if (!id) return res.send({ status: 400, message: "User id is required" });
  if (!name) return res.send({ status: 400, message: "Name is required" });
  if (!/^[6-9]\d{9}$/.test(number)) return res.send({ status: 400, message: "Enter a valid 10-digit mobile number" });
  if (![0, 1, 2, 3].includes(roleType)) return res.send({ status: 400, message: "Invalid role" });

  appmdl.checkUserMobileOtherMdl(number, id, function (err, dup) {
    if (err) return res.send({ status: 500, message: "Server Error" });
    if (dup && dup.length > 0) return res.send({ status: 300, message: NUMBER_IN_USE_MSG });
    appmdl.updateUserMdl({ ...u, id, name, number, role_type: roleType }, function (err2, results) {
      if (isNumberInUseError(err2)) return res.send({ status: 300, message: NUMBER_IN_USE_MSG });
      if (err2) return res.send({ status: 500, message: "Server Error" });
      if (!results || !results.affectedRows) return res.send({ status: 404, message: "User not found" });
      res.send({ status: 200, data: results });
    });
  });
};

// Active / Inactive toggle on User Management. An inactive user cannot log in,
// and one already signed in is signed out (see utils/jwtoken.js).
exports.setUserActiveCtrl = function (req, res) {
  const payload = rolePayload(req, res);
  if (!payload) return;
  const id = Number(payload.id);
  const isActive = Number(payload.is_active);
  if (!Number.isSafeInteger(id) || id <= 0 || ![0, 1].includes(isActive)) {
    return res.send({ status: 400, message: "Invalid user or status" });
  }
  if (id === Number(req.auth && req.auth.usid)) {
    return res.send({ status: 400, message: "You cannot change the status of your own account" });
  }
  const save = () => appmdl.setUserActiveMdl(id, isActive, function (err, results) {
    if (isNumberInUseError(err)) return res.send({ status: 300, message: NUMBER_IN_USE_MSG });
    if (err) return res.send({ status: 500, message: "Server Error" });
    if (!results || !results.affectedRows) return res.send({ status: 404, message: "User not found" });
    res.send({ status: 200, message: isActive ? "User is now active" : "User is now inactive" });
  });
  if (!isActive) return save();
  appmdl.checkUserCanActivateMdl(id, function (err, others) {
    if (err) return res.send({ status: 500, message: "Server Error" });
    if (others && others.length > 0) return res.send({ status: 300, message: NUMBER_IN_USE_MSG });
    save();
  });
};

exports.deleteUsersCtrl = function (req, res) {
  var ind = req.params.ind;
  appmdl.deleteUsersMdl(ind, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }

    res.send({ status: 200, data: results });
  });
};

//analysis

exports.getdepartmentDataCtrl = function (req, res) {
  appmdl.getdepartmentDataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.addNewbusnumCtrl = function (req, res) {
  //   var data = req.body;
  //   //console.log()data,491);
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  // A vehicle number is registered once. Adding it again - which the hire
  // form used to allow, leaving the vehicle twice in every list - is refused
  // and points at the existing entry; changes go through Edit.
  appmdl.findLiveBusByNumberMdl(reqdata.busno, function (dupErr, existing) {
    if (!dupErr && existing) {
      return res.send({ status: 422, message: 'Vehicle ' + existing.bus_no + ' is already registered' + (existing.bus_category === 'hire' ? ' as a hire vehicle' : '') + ' - edit it from the list instead' });
    }
    appmdl.addNewbusnumMdl(reqdata, function (err, results) {
      if (err) {
        res.status(500).send({ status: 500, message: err.sqlMessage || err.message || "Server Error" });
        return;
      }
      res.send({ status: 200, data: results });
    });
  });
};
exports.getbussesdataCtrl = function (req, res) {
  appmdl.getbussesdataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getBusHistoryCtrl = function (req, res) {
  var data = req.body;
  appmdl.getBusHistoryMdl(data, function (err, results) {
    if (err) { console.log('[getBusHistory] error:', err); return res.send({ status: 500, data: [] }); }
    res.send({ status: 200, data: results });
  });
};
exports.getTripHistoryCtrl = function (req, res) {
  var data = req.body;
  appmdl.getTripHistoryMdl(data, function (err, results) {
    if (err) { console.log('[getTripHistory] error:', err); return res.send({ status: 500, data: [] }); }
    res.send({ status: 200, data: results });
  });
};
exports.getDriverHistoryCtrl = function (req, res) {
  var data = req.body;
  appmdl.getDriverHistoryMdl(data, function (err, results) {
    if (err) { console.log('[getDriverHistory] error:', err); return res.send({ status: 500, data: [] }); }
    res.send({ status: 200, data: results });
  });
};
exports.getbussessparetankdataCtrl = function (req, res) {
  appmdl.getbussessparetankdataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addservicenumner = function (req, res) {
  //   var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.addservicenumner(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.driverone = function (req, res) {
  //   var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.driverone(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getdriveone = function (req, res) {
  appmdl.getdriveone(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// Builds a human-readable "X already exists" message by comparing the
// submitted data against whichever existing row(s) the check*Mdl duplicate
// query matched, so the frontend can show exactly which field collided
// instead of a generic "already exists".
function buildDuplicateMessage(dupRows, data, fieldMap) {
  var reasons = [];
  dupRows.forEach(function (row) {
    fieldMap.forEach(function (f) {
      var submitted = data[f.dataKey];
      if (submitted && String(row[f.dbKey]) === String(submitted) && reasons.indexOf(f.label) === -1) {
        reasons.push(f.label);
      }
    });
  });
  if (reasons.length === 0) return "A matching record already exists";
  return reasons.join(", ") + (reasons.length > 1 ? " are" : " is") + " already registered to another record";
}

exports.addstaffregisterCtrl = function (req, res) {
  var imageuploadlao = null;
  var imageuploadlaotwo = null;
  var imageuploadlaothree = null;
  var data = req.body;

  // Aadhaar Card Front
  if (data.aadhaarCardFront && data.aadhaarCardFront.reviewimg) {
    var image_url = data.aadhaarCardFront.reviewimg;
    var filetype =
      data.aadhaarCardFront.imgtype == "jfif" ||
        data.aadhaarCardFront.imgtype == "jpg"
        ? "jpeg"
        : data.aadhaarCardFront.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
        }
      }
    );
    imageuploadlao =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  // Aadhaar Card Back
  if (data.aadhaarCardBack && data.aadhaarCardBack.reviewimg) {
    var image_url = data.aadhaarCardBack.reviewimg;
    var filetype =
      data.aadhaarCardBack.imgtype == "jfif" ||
        data.aadhaarCardBack.imgtype == "jpg"
        ? "jpeg"
        : data.aadhaarCardBack.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving Aadhaar Back image:", err);
        }
      }
    );
    imageuploadlaotwo =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  // UPI Scanner
  if (data.upiScanner && data.upiScanner.reviewimg) {
    var image_url = data.upiScanner.reviewimg;
    var filetype =
      data.upiScanner.imgtype == "jfif" || data.upiScanner.imgtype == "jpg"
        ? "jpeg"
        : data.upiScanner.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving UPI Scanner image:", err);
        }
      }
    );
    imageuploadlaothree =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  console.log(imageuploadlao, imageuploadlaotwo, imageuploadlaothree);

  appmdl.checksaffnameMdl(data, function (err, results1) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }

    if (results1.length == 0) {
      appmdl.addstaffregisterMdl(
        data,
        imageuploadlao,
        imageuploadlaotwo,
        imageuploadlaothree,
        function (err, results) {
          if (err) {
            console.log(err);
            // res.send(500, "Server Error");
            res.status(500).send({ status: 500 });
            return;
          }
          res.send({ status: 200, data: results });
        }
      );
    } else {
      var msg = buildDuplicateMessage(results1, data, [
        { dataKey: "fullName", dbKey: "fullName", label: "Aadhar Name" },
        { dataKey: "mobile", dbKey: "mobile", label: "Mobile Number" },
        { dataKey: "alternativemobilenumber", dbKey: "alternativemobilenumber", label: "Alternate Mobile Number" },
        { dataKey: "aadhaar", dbKey: "aadhaar", label: "Aadhar Number" },
      ]);
      res.send({ status: 422, message: msg, data: results1 });
    }
  });
};

exports.addhelperregisterCtrl = function (req, res) {
  // var data = req.body;
  // //console.log()data, 555);

  var imageuploadlao = null; // For aadhaarCardFront
  var imageuploadlaotwo = null; // For aadhaarCardBack
  var imageuploadlaothree = null; // For upiScanner

  //   const { encryptedPayload, signature } = req.body;
  //   validateSignature(encryptedPayload, signature);
  //   const payload = decryptPayload(encryptedPayload);
  var data = req.body;

  try {
    //   console.log(data, 666)
    // Aadhaar Card Front

    if (data.adharcardfront && data.adharcardfront.reviewimg) {
      var image_url = data.adharcardfront.reviewimg;
      var filetype =
        data.adharcardfront.imgtype == "jfif" ||
          data.adharcardfront.imgtype == "jpg"
          ? "jpeg"
          : data.adharcardfront.imgtype;
      var array = image_url.split(",");
      var datetimestamp = Date.now();
      var random_number = Math.floor(100000 + Math.random() * 900000);
      var unicnumber = random_number + "" + datetimestamp;
      var base64Data = array[1];
      fs.writeFile(
        IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
        base64Data,
        "base64",
        function (err) {
          if (err) {
            //console.log()"Error saving Aadhaar Front image:", err);
          }
        }
      );
      imageuploadlao =
        getImageBaseUrl(req) + "/" +
        unicnumber +
        "." +
        filetype;
    }

    // Aadhaar Card Back
    if (data.adharcardback && data.adharcardback.reviewimg) {
      var image_url = data.adharcardback.reviewimg;
      var filetype =
        data.adharcardback.imgtype == "jfif" ||
          data.adharcardback.imgtype == "jpg"
          ? "jpeg"
          : data.adharcardback.imgtype;
      var array = image_url.split(",");
      var datetimestamp = Date.now();
      var random_number = Math.floor(100000 + Math.random() * 900000);
      var unicnumber = random_number + "" + datetimestamp;
      var base64Data = array[1];
      fs.writeFile(
        IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
        base64Data,
        "base64",
        function (err) {
          if (err) {
            //console.log()"Error saving Aadhaar Back image:", err);
          }
        }
      );
      imageuploadlaotwo =
        getImageBaseUrl(req) + "/" +
        unicnumber +
        "." +
        filetype;
    }

    // UPI Scanner
    if (data.upiscanner && data.upiscanner.reviewimg) {
      var image_url = data.upiscanner.reviewimg;
      var filetype =
        data.upiscanner.imgtype == "jfif" || data.upiscanner.imgtype == "jpg"
          ? "jpeg"
          : data.upiscanner.imgtype;
      var array = image_url.split(",");
      var datetimestamp = Date.now();
      var random_number = Math.floor(100000 + Math.random() * 900000);
      var unicnumber = random_number + "" + datetimestamp;
      var base64Data = array[1];
      fs.writeFile(
        IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
        base64Data,
        "base64",
        function (err) {
          if (err) {
            //console.log()"Error saving UPI Scanner image:", err);
          }
        }
      );
      imageuploadlaothree =
        getImageBaseUrl(req) + "/" +
        unicnumber +
        "." +
        filetype;
    }

    console.log(imageuploadlao, imageuploadlaotwo, imageuploadlaothree);

    appmdl.checkhelpername(data, function (err, results1) {
      if (err) {
        console.log("first  Modal errr");
        res.send({ status: 500, msg: "Server Error" });
        return;
      }
      console.log(results1, 755);
      if (results1.length == 0) {
        console.log("second Modal 757");
        appmdl.addhelperregisterMdl(
          data,
          imageuploadlao,
          imageuploadlaotwo,
          imageuploadlaothree,
          function (err, results) {
            if (err) {
              // res.send(500, "Server Error");
              console.log(err);
              res.status(500).send({ status: 500 });
              return;
            }
            res.send({ status: 200, data: results });
          }
        );
      } else {
        var msg = buildDuplicateMessage(results1, data, [
          { dataKey: "helper_name", dbKey: "helper_name", label: "Aadhar Name" },
          { dataKey: "mobile_number", dbKey: "mobile_number", label: "Mobile Number" },
          { dataKey: "alternate_number", dbKey: "alternate_number", label: "Alternate Mobile Number" },
          { dataKey: "adhar_number", dbKey: "adhar_number", label: "Aadhar Number" },
        ]);
        res.send({ status: 422, message: msg, data: results1 });
      }
    });
  } catch (err) {
    console.log(err);
  }
};

exports.adddriverregisterCtrl = function (req, res) {
  // var data = req.body;
  // //console.log()data, 555);
  //   const { encryptedPayload, signature } = req.body;
  //   validateSignature(encryptedPayload, signature);
  const payload = req.body;

  var data = payload;
  console.log(data, 879);
  var imageuploadlao = null; // For aadhaarCardFront
  var imageuploadlaotwo = null; // For aadhaarCardBack
  var imageuploadlaothree = null;
  var imageuploadlaofour = null;
  var imageuploadlaofive = null;

  // Aadhaar Card Front
  if (data.aadharcardfront && data.aadharcardfront.reviewimg) {
    var image_url = data.aadharcardfront.reviewimg;
    var filetype =
      data.aadharcardfront.imgtype == "jfif" ||
        data.aadharcardfront.imgtype == "jpg"
        ? "jpeg"
        : data.aadharcardfront.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving Aadhaar Front image:", err);
        }
      }
    );
    imageuploadlao =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  // Aadhaar Card Back
  if (data.aadharcardback && data.aadharcardback.reviewimg) {
    var image_url = data.aadharcardback.reviewimg;
    var filetype =
      data.aadharcardback.imgtype == "jfif" ||
        data.aadharcardback.imgtype == "jpg"
        ? "jpeg"
        : data.aadharcardback.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving Aadhaar Back image:", err);
        }
      }
    );
    imageuploadlaotwo =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  //dl front
  if (data.dlfront && data.dlfront.reviewimg) {
    var image_url = data.dlfront.reviewimg;
    var filetype =
      data.dlfront.imgtype == "jfif" || data.dlfront.imgtype == "jpg"
        ? "jpeg"
        : data.dlfront.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving UPI Scanner image:", err);
        }
      }
    );
    imageuploadlaothree =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  if (data.dlback && data.dlback.reviewimg) {
    var image_url = data.dlback.reviewimg;
    var filetype =
      data.dlback.imgtype == "jfif" || data.dlback.imgtype == "jpg"
        ? "jpeg"
        : data.dlback.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving UPI Scanner image:", err);
        }
      }
    );
    imageuploadlaofour =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  if (data.upiscanner && data.upiscanner.reviewimg) {
    var image_url = data.upiscanner.reviewimg;
    var filetype =
      data.upiscanner.imgtype == "jfif" || data.upiscanner.imgtype == "jpg"
        ? "jpeg"
        : data.upiscanner.imgtype;
    var array = image_url.split(",");
    var datetimestamp = Date.now();
    var random_number = Math.floor(100000 + Math.random() * 900000);
    var unicnumber = random_number + "" + datetimestamp;
    var base64Data = array[1];
    fs.writeFile(
      IMAGE_UPLOAD_DIR + "/" + unicnumber + "." + filetype,
      base64Data,
      "base64",
      function (err) {
        if (err) {
          //console.log()"Error saving UPI Scanner image:", err);
        }
      }
    );
    imageuploadlaofive =
      getImageBaseUrl(req) + "/" +
      unicnumber +
      "." +
      filetype;
  }

  console.log(
    imageuploadlao,
    imageuploadlaotwo,
    imageuploadlaothree,
    imageuploadlaofour,
    imageuploadlaofive,
    875
  );

  appmdl.checknameMdl(data, function (err, results1) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    if (results1.length == 0) {
      appmdl.adddriverregisterMdl(
        data,
        imageuploadlao,
        imageuploadlaotwo,
        imageuploadlaothree,
        imageuploadlaofour,
        imageuploadlaofive,
        function (err, results) {
          if (err) {
            // res.send(500, "Server Error");
            // The reason travels with the response. A bare 500 here showed up in
            // the UI as a bare "Server error", which is no way to tell a duplicate
            // key from a bad value on a column the form never even shows.
            res.status(500).send({ status: 500, message: err.sqlMessage || err.message || "Server Error" });
            return;
          }
          res.send({ status: 200, data: results });
        }
      );
    } else {
      var msg = buildDuplicateMessage(results1, data, [
        { dataKey: "driver_name", dbKey: "driver_name", label: "DL Name" },
        { dataKey: "nickname", dbKey: "nickname", label: "Aadhar Name" },
        { dataKey: "mobile_number", dbKey: "mobile_number", label: "Mobile Number" },
        { dataKey: "alternate_number", dbKey: "alternate_number", label: "Alternate Mobile Number" },
        { dataKey: "aadhar_number", dbKey: "aadhar_number", label: "Aadhar Number" },
        { dataKey: "dl_number", dbKey: "dl_number", label: "DL Number" },
      ]);
      res.send({ status: 422, message: msg, data: results1 });
    }
  });
};

exports.getservicenumberdata = function (req, res) {
  appmdl.getservicenumberdata(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getserviceforreportdropdownCtrl = function (req, res) {
  appmdl.getserviceforreportdropdownMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gethelperCtrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.gethelperMdl(reqdata, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
// ── Sold Out / Service Out ────────────────────────────────────────────────────
exports.markBusServiceOutCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.markBusServiceOutMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: results }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.reactivateBusCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.reactivateBusMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: results }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.getServiceOutBusesCtrl = function (req, res) {
  appmdl.getServiceOutBusesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
// ── Staff Types ──────────────────────────────────────────────────────────────
exports.getStaffTypesCtrl = function (req, res) {
  appmdl.getStaffTypesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addStaffTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addStaffTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteStaffTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteStaffTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.updateStaffTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.updateStaffTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Vehicle Types ────────────────────────────────────────────────────────────
exports.getVehicleTypesCtrl = function (req, res) {
  appmdl.getVehicleTypesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addVehicleTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addVehicleTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteVehicleTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteVehicleTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Vehicle Companies ────────────────────────────────────────────────────────
exports.getVehicleCompaniesCtrl = function (req, res) {
  appmdl.getVehicleCompaniesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addVehicleCompanyCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addVehicleCompanyMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteVehicleCompanyCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteVehicleCompanyMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Seating Capacities ────────────────────────────────────────────────────────
exports.getSeatingCapacitiesCtrl = function (req, res) {
  appmdl.getSeatingCapacitiesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addSeatingCapacityCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addSeatingCapacityMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteSeatingCapacityCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteSeatingCapacityMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Chassis Models ─────────────────────────────────────────────────────────────
exports.getChassisModelsCtrl = function (req, res) {
  appmdl.getChassisModelsMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addChassisModelCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addChassisModelMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteChassisModelCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteChassisModelMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Body Builders ─────────────────────────────────────────────────────────────
exports.getBodyBuildersCtrl = function (req, res) {
  appmdl.getBodyBuildersMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addBodyBuilderCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addBodyBuilderMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteBodyBuilderCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteBodyBuilderMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Luxury Types ─────────────────────────────────────────────────────────────
exports.getLuxuryTypesCtrl = function (req, res) {
  appmdl.getLuxuryTypesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addLuxuryTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addLuxuryTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteLuxuryTypeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteLuxuryTypeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Mfg Years ────────────────────────────────────────────────────────────────
exports.getMfgYearsCtrl = function (req, res) {
  appmdl.getMfgYearsMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addMfgYearCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addMfgYearMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteMfgYearCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteMfgYearMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── City List ────────────────────────────────────────────────────────────────
exports.getCityListCtrl = function (req, res) {
  appmdl.getCityListMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addCityListCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addCityListMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteCityListCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteCityListMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Boarding Points ──────────────────────────────────────────────────────────
exports.getBoardingPointsCtrl = function (req, res) {
  appmdl.getBoardingPointsMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addBoardingPointCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addBoardingPointMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteBoardingPointCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteBoardingPointMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Bus Operators ────────────────────────────────────────────────────────────
exports.getBusOperatorsCtrl = function (req, res) {
  appmdl.getBusOperatorsMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addBusOperatorCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addBusOperatorMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteBusOperatorCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteBusOperatorMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Line Codes ───────────────────────────────────────────────────────────────
exports.getLineCodesCtrl = function (req, res) {
  appmdl.getLineCodesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addLineCodeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addLineCodeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteLineCodeCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteLineCodeMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Route IDs ────────────────────────────────────────────────────────────────
exports.getRouteIdsCtrl = function (req, res) {
  appmdl.getRouteIdsMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addRouteIdCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.addRouteIdMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.deleteRouteIdCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.deleteRouteIdMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Terminate / Rejoin ───────────────────────────────────────────────────────
exports.terminateStaffCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.terminateStaffMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.rejoinStaffCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const data = decryptPayload(encryptedPayload);
  appmdl.rejoinStaffMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.getTerminatedStaffCtrl = function (req, res) {
  appmdl.getTerminatedStaffMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};

exports.deleteDriveroneCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  appmdl.deletedriveoneMdl(payload, function (err, results) {
    if (err) { res.send({ status: 500, data: results }); return; }
    res.send({ status: 200, data: results });
  });
};

exports.setServiceNoActiveCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  appmdl.setServiceNoActiveMdl(payload, function (err, results) {
    if (err) { res.send({ status: 500, data: results }); return; }
    res.send({ status: 200, data: results });
  });
};

exports.deleteservicenumber = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.deleteservicenumber(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.deletedriverdata = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.deletedriverdata(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.deletehelperdata = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.deletehelperdata(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.deletestaffdataCtrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  appmdl.deletestaffdataMdl(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

////booking module starts
exports.getaccountantsdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getaccountantsdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.accounttantscleardataCtrl = function (req, res) {
  var data = req.body;
  appmdl.accounttantscleardataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.expensessubmitCtrl = function (req, res) {
  var data = req.body;
  appmdl.expensessubmitMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.cashreceiptsubmit = function (req, res) {
  var data = req.body;
  appmdl.cashreceiptsubmit(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addtoaccountentagentCtrl = function (req, res) {
  var data = req.body;
  appmdl.addtoaccountentagentMdlInsert(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    appmdl.addtoaccountentagentMdlUpdate(data, function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      res.send({ status: 200, data: results });
    });
  });
};

exports.getaccountantanalysisdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getaccountantanalysisdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getcollectionagentCtrl = function (req, res) {
  var data = req.body;
  appmdl.getcollectionagentMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.accountanthistdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.accountanthistdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getvendordataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getvendordataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.accountanthistcheckdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.accountanthistcheckdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.totalincomesourcedataCtrl = function (req, res) {
  var data = req.body;
  appmdl.totalincomesourcedataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.chechwithadditioncountsCtrl = function (req, res) {
  var data = req.body;
  appmdl.chechwithadditioncountsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.totalexpensesdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.totalexpensesdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.chechwithexpenescountsCtrl = function (req, res) {
  var data = req.body;
  appmdl.chechwithexpenescountsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getexpensestochairmanshistoryCtrl = function (req, res) {
  appmdl.getexpensestochairmanshistoryMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.deleteincomsorcedataCtrl = function (req, res) {
  var data = req.body;
  appmdl.deleteincomsorcedataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.aditionalincomesourceCtrl = function (req, res) {
  var data = req.body;
  appmdl.aditionalincomesourceMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getincomesourceCtrl = function (req, res) {
  var data = req.body;
  appmdl.getincomesourceMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.submiteditincomesrcCtrl = function (req, res) {
  var data = req.body;
  appmdl.submiteditincomesrcMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getexpenseslist = function (req, res) {
  appmdl.getexpenseslist(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getbookingsdataCtrl = function (req, res) {
  appmdl.getbookingsdataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.assigntoagentCtrl = function (req, res) {
  var data = req.body;
  appmdl.assigntoagentMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.assigntoamountsCtrl = function (req, res) {
  var data = req.body;
  appmdl.assigntoamountsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.deletedataCtrl = function (req, res) {
  var data = req.body;
  appmdl.deletedataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.uploadexceldataCtrl = function (req, res) {
  var main_data = req.body;
  var data = main_data.masterdata;
  var cnt = 0;
  for (i = 0; i < data.length; i++) {
    appmdl.uploadexceldataMdl(data[i], function (err, results) {
      if (err) {
        res.send(500, "Server Error");
        return;
      }
      cnt++;
      if (cnt == data.length) {
        res.send({ status: 200, data: results });
      }
    });
  }
};
exports.editthedataofadminCtrl = function (req, res) {
  var data = req.body;
  appmdl.editthedataofadminMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.addSamanvidataCntrl = function (req, res) {
  var data = req.body;
  appmdl.checkAlreadyDatedatexts(data, function (err, results) {
    if (err) {
      return res.status(500).send({ status: 500, message: "Database Error" });
    }

    if (!results || results.length !== 0) {
      return res
        .status(400)
        .send({ status: 400, message: "Duplicate entry found" });
    }

    appmdl.addSamanvidataMdl(data, function (err, results) {
      if (err) {
        return res.status(500).send("Server Error / Invalid request type");
      }
      res.status(200).send({ status: 200, data: results });
    });
  });
};
exports.getbookingsdatahisdatewiseCtrl = function (req, res) {
  appmdl.getbookingsdatahisdatewiseMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getbookingselecteddateswiseCtrl = function (req, res) {
  var data = req.body;
  appmdl.getbookingselecteddateswiseMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getcollectionagentdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getcollectionagentdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getaccountantsnamesCtrl = function (req, res) {
  appmdl.getaccountantsnamesMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getcollectionagenanalysisdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getcollectionagenanalysisdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getcollectiondatadatewiseCtrl = function (req, res) {
  var data = req.body;

  appmdl.getcollectiondatadatewiseMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getcollectiondataondatesCtrl = function (req, res) {
  var data = req.body;
  appmdl.getcollectiondataondatesMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getexpensesCtrl = function (req, res) {
  var data = req.body;
  appmdl.getexpensesMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getexpensesreportCtrl = function (req, res) {
  var data = req.body;
  appmdl.getexpensesreportMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.deleteexpensesdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.deleteexpensesdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// Trip numbers whose expense is being filed right now (see addexpensesdetails).
var expenseFilingsInFlight = new Set();

// exports.addexpensesdetails = function (req, res) {
//   appmdl.adddiagnoptntDtsmmdl(req.body, function (err, results) {
//     if (err || !results || !results.insertId) {
//       return res.status(500).send({
//         status: 500,
//         message: "Failed to add diagnostic patient details.",
//       });
//     }
//     appmdl.adddiagnoptntTstdtsmmdl(
//       results.insertId,
//       req.body,
//       function (err, testDetails) {
//         if (err || !testDetails) {
//           return res.status(500).send({
//             status: 500,
//             message: "Failed to add diagnostic test details.",
//           });
//         }
//         appmdl.adddingcreditmmdl(
//       results.insertId,
//       req.body,
//       function (err, testDetails) {
//         if (err || !testDetails) {
//           return res.status(500).send({
//             status: 500,
//             message: "Failed to add diagnostic test details.",
//           });
//         }
//         appmdl.updatefunction(req.body, function (err, updateResult) {
//           if (err || !updateResult) {
//             return res
//               .status(500)
//               .send({ status: 500, message: "Failed to update function." });
//           }
//           // Send final success response
//           return res.status(200).send({
//             status: 200,
//             message: "Successfully added and updated expenses.",
//             data: updateResult,
//           });
//         });
//       }
//     );
//   });
//     });
// };

exports.addexpensesdetails = function (req, res) {
  // appmdl.maintripexpenseuniquenoMdl(async function (err, cresults1) {
  //   if (err) {
  //     //console.log()"err " + err);
  //     res.status(500).send("Server Error");
  //     return;
  //   }
  //   let c_id = cresults1[0] ? cresults1[0].c_id : 0;
  //   c_id = c_id * 1 + 1;
  //   const c_number = "TRIP00" + c_id;
  var data = req.body;
  let c_id = data.c_id;
  const c_number = data.c_number;
  console.log(data, c_id, c_number, "addc_number");
  // One filing per trip. A double click (or a retry while the first request
  // was still running) used to insert the ledger lines twice. The in-memory
  // set covers two requests arriving together; the DB check covers the rest.
  var filingKey = String(c_number || '');
  if (!filingKey) return res.send({ status: 400, message: "Trip number missing" });
  if (expenseFilingsInFlight.has(filingKey)) {
    return res.send({ status: 409, message: "This expense is already being saved" });
  }
  expenseFilingsInFlight.add(filingKey);
  res.on('finish', function () { expenseFilingsInFlight.delete(filingKey); });
  res.on('close', function () { expenseFilingsInFlight.delete(filingKey); });
  appmdl.tripExpenseAlreadyFiledMdl(filingKey, function (dupErr, alreadyFiled) {
  if (dupErr) { res.status(500).send("Server Error"); return; }
  if (alreadyFiled) {
    return res.send({ status: 409, message: "The expense for trip " + filingKey + " is already filed. Use Edit to change it." });
  }
  // Filing comes after authorization (Trip Approvals).
  appmdl.tripAwaitingAuthorizationMdl(filingKey, function (waitErr, waiting) {
  if (waitErr) { res.status(500).send("Server Error"); return; }
  if (waiting) return res.send({ status: 409, message: "This trip has to be authorized in Trip Approvals before its expense can be filed" });
  appmdl.adddiagnoptntDtsmmdl(
    c_id,
    c_number,
    req.body,
    function (err, results) {
      if (err || !results || !results.insertId) {
        // The cause used to be swallowed entirely, so a failed filing gave the
        // user (and the log) nothing but "Failed to add...". Surface it.
        console.error('[addexpensesdetails] tripexpenses_data insert failed for ' + c_number + ':', err && (err.sqlMessage || err.message));
        return res.status(500).send({
          status: 500,
          message: "Failed to add diagnostic patient details.",
          detail: err && (err.sqlMessage || err.message) || 'no insertId returned',
        });
      }
      appmdl.adddiagnoptntTstdtsmmdl(
        c_id,
        c_number,
        results.insertId,
        req.body,
        function (err, testDetails) {
          if (err || !testDetails) {
            console.error('[addexpensesdetails] debit rows failed for ' + c_number + ':', err && (err.sqlMessage || err.message));
            return res.status(500).send({
              status: 500,
              message: "Failed to add diagnostic test details.",
              detail: err && (err.sqlMessage || err.message) || 'no result returned',
            });
          }
          appmdl.adddingcreditmmdl(
            c_id,
            c_number,
            results.insertId,
            req.body,
            function (err, testDetails) {
              if (err || !testDetails) {
                console.error('[addexpensesdetails] credit rows failed for ' + c_number + ':', err && (err.sqlMessage || err.message));
                return res.status(500).send({
                  status: 500,
                  message: "Failed to add diagnostic test details.",
                  detail: err && (err.sqlMessage || err.message) || 'no result returned',
                });
              }
              appmdl.updatefunction(
                c_id,
                c_number,
                req.body,
                function (err, updateResult) {
                  if (err || !updateResult) {
                    console.error('[addexpensesdetails] trip_created update failed for ' + c_number + ':', err && (err.sqlMessage || err.message));
                    return res
                      .status(500)
                      .send({
                        status: 500,
                        message: "Failed to update function.",
                        detail: err && (err.sqlMessage || err.message) || 'no result returned',
                      });
                  }
                  // No voucher is posted: the debit/credit lines written to
                  // expensive_details above ARE the trip's ledger entries, the
                  // way a fuel entry's lines are in fuelentry_subt. They reach
                  // Ledger Wise, Day Book and Payables once the trip is
                  // approved (Authorize -> Approve on Trip Approvals).
                  return res.status(200).send({
                    status: 200,
                    message: "Successfully added and updated expenses.",
                    data: updateResult,
                  });
                }
              );
            }
          );
        }
      );
    }
  );
  });
  });
  // });
};

exports.updateexpensesdetailsCtrl = function (req, res) {
  // An approved trip, or a trip whose voucher is already approved in Voucher
  // Approvals, is on the books: re-filing replaced the voucher's lines with
  // pending ones under a header still marked approved, and the payable
  // silently dropped out of Ledger Wise. Checked before anything is touched.
  tripExpenseLock(req, req.body.c_number, function (lockErr, lockMsg) {
  if (lockErr) { res.status(500).send("Server Error"); return; }
  if (lockMsg) { res.send({ status: 409, message: lockMsg }); return; }
  // The expense of a trip comes after its authorization (Trip Approvals).
  appmdl.tripAwaitingAuthorizationMdl(req.body.c_number, function (authErr, waiting) {
  if (authErr) { res.status(500).send("Server Error"); return; }
  if (waiting) { res.send({ status: 409, message: "This trip has to be authorized in Trip Approvals before its expense can be filed" }); return; }
  appmdl.deletetripexpensesMdl(req.body, function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    // The expense rows keep the trip's own number (the model reads it off the
    // body); nothing new is minted on an update.
    let c_id = req.body.c_id;
    const c_number = req.body.c_number;
    appmdl.updateadddiagnoptntDtsmmdl(
      c_id,
      c_number,
      req.body,
      function (err, results) {
        if (err || !results || !results.insertId) {
          return res.status(500).send({
            status: 500,
            message: "Failed to add diagnostic patient details.",
          });
        }
        appmdl.updateadddiagnoptntTstdtsmmdl(
          c_id,
          c_number,
          results.insertId,
          req.body,
          function (err, testDetails) {
            if (err || !testDetails) {
              return res.status(500).send({
                status: 500,
                message: "Failed to add diagnostic test details.",
              });
            }
            appmdl.updateadddingcreditmmdl(
              c_id,
              c_number,
              results.insertId,
              req.body,
              function (err, testDetails) {
                if (err || !testDetails) {
                  return res.status(500).send({
                    status: 500,
                    message: "Failed to add diagnostic test details.",
                  });
                }
                appmdl.editupdatefunction(
                  c_id,
                  c_number,
                  req.body,
                  function (err, updateResult) {
                    if (err || !updateResult) {
                      return res
                        .status(500)
                        .send({
                          status: 500,
                          message: "Failed to update function.",
                        });
                    }
                    var finish = function () {
                      return res.status(200).send({
                        status: 200,
                        message: "Successfully added and updated expenses.",
                        data: updateResult,
                      });
                    };
                    // The trip's lines live in expensive_details (rewritten
                    // above), so a trip filed before this change that still
                    // carries a voucher has it retired here - otherwise the
                    // books would read the old voucher and ignore the edit
                    // (tripRowsWithoutVoucher hides the trip's own lines while
                    // a voucher exists). tripExpenseLockMdl has already
                    // refused an approved voucher, so only a pending one is
                    // ever voided. A re-filed trip is also no longer the
                    // thing that was authorized, so authorization is cleared.
                    var tripCNumber = req.body.c_number;
                    appmdl.getTripVoucherNumberMdl(tripCNumber, function (vErr, vRows) {
                      var existingVoucher = (!vErr && vRows && vRows[0] && vRows[0].voucher_number) || null;
                      var clearAuth = function () {
                        appmdl.resetTripApprovalMdl(tripCNumber, function (aErr) {
                          if (aErr) console.error('[resetTripApprovalMdl] failed for trip ' + tripCNumber + ':', aErr.message);
                          finish();
                        });
                      };
                      if (!existingVoucher) return clearAuth();
                      appmdl.voidTripVoucherMdl(existingVoucher, tripCNumber, function (vdErr) {
                        if (vdErr) console.error('[voidTripVoucherMdl] failed for trip ' + tripCNumber + ':', vdErr.message);
                        clearAuth();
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
  });
  });
  });
};


exports.deleteexpenseCtrl = function (req, res) {
  var data = req.body;
  // Same lock as editing: an approved expense or voucher is not deleted.
  tripExpenseLock(req, data.c_number, function (lockErr, lockMsg) {
    if (lockErr) { res.send(500, "Server Error"); return; }
    if (lockMsg) { res.send({ status: 409, message: lockMsg }); return; }
    // Read before the delete: deleteexpenseMdl soft-deletes the trip row, after
    // which its voucher link can no longer be looked up.
    appmdl.getTripVoucherNumberMdl(data.c_number, function (vErr, vRows) {
      var legacyVoucher = (!vErr && vRows && vRows[0] && vRows[0].voucher_number) || null;
      appmdl.deleteexpenseMdl(data, function (err, results) {
        if (err) {
          res.send(500, "Server Error");
          return;
        }
        // A deleted expense deletes the trip, so its authorization goes with it, and a voucher
        // posted for it before trips stopped posting one (never approved - the
        // lock above) must not be left behind in Voucher Approvals.
        appmdl.clearTripAuthorizationMdl(data.c_number, function (aErr) {
          if (aErr) console.error('[clearTripAuthorizationMdl] failed for trip ' + data.c_number + ':', aErr.message);
          if (!legacyVoucher) return res.send({ status: 200, data: results });
          appmdl.voidTripVoucherMdl(legacyVoucher, data.c_number, function (vdErr) {
            if (vdErr) console.error('[voidTripVoucherMdl] failed for trip ' + data.c_number + ':', vdErr.message);
            res.send({ status: 200, data: results });
          });
        });
      });
    });
  });
};

exports.getexpensesfiltere = function (req, res) {
  var data = req.body;
  appmdl.getexpensesfiltere(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getexpensesreportsfiltereCtrl = function (req, res) {
  var data = req.body;
  appmdl.getexpensesreportsfiltereMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getfuelentrysearchdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getfuelentrysearchdataMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getbusseraching = function (req, res) {
  var data = req.body;
  appmdl.getbusseraching(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getaccountantanalysisdatas = function (req, res) {
  var data = req.body;
  appmdl.getaccountantanalysisdatas(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getserviceseraching = function (req, res) {
  var data = req.body;
  appmdl.getserviceseraching(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getpatientDiagnosticTestsCtrl = function (req, res) {
  appmdl.getpatientDiagnosticTestsmmdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addledgerpostdataCtrl = function (req, res) {
  var data = req.body;
  //console.log()data, 1319);
  // const { encryptedPayload, signature } = req.body;
  // validateSignature(encryptedPayload, signature);
  // const payload = decryptPayload(encryptedPayload);
  // var reqdata = payload;
  // //console.log()reqdata,497)
  appmdl.addledgerpostmaindataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    var p_id = results.insertId;
    appmdl.addledgerpostsubdataMdl(data, p_id, function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      res.send({ status: 200, data: results });
    });
  });
};
exports.addprofitlosspostdataCtrl = function (req, res) {
  var data = req.body;
  //console.log()data, 1375);

  // Check if childdata is NULL or undefined or empty
  if (
    data.childdata === "NULL" ||
    data.childdata === "null" ||
    data.childdata === "" ||
    data.childdata === "undefined" ||
    data.childdata === undefined
  ) {
    // If no child data, proceed with the main data insertion
    //console.log()data, 1319);

    // Add main profit loss data
    appmdl.addprofitlosspostmaindataMdl(data, function (err, results) {
      if (err) {
        res.send({ status: 500, data: err });
        return;
      }

      // On successful insertion, retrieve the inserted main ID (p_id)
      var p_id = results.insertId;

      // Insert the sub data related to the main data
      appmdl.addprofitlosspostsubdataMdl(data, p_id, function (err, results) {
        if (err) {
          res.send({ status: 500, data: err });
          return;
        }

        // Respond with a success status and the inserted sub-data results
        res.send({ status: 200, data: results });
      });
    });
  } else {
    // If childdata is provided, insert sub data first
    var p_id = data.main_id || null; // Retrieve p_id from main_id or set to null if not present
    // Insert child data after sub data is inserted
    appmdl.addprofitlosspostsubdatachildMdl(
      data,
      p_id,
      function (err, results) {
        if (err) {
          res.send({ status: 500, data: err });
          return;
        }
        // Send the success response for child data insertion
        res.send({ status: 200, data: results });
      }
    );
  }
};

exports.getassetsdropdownCtrl = function (req, res) {
  var data = req.body;
  appmdl.getassetsdropdownMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addassetpostdataCtrl = function (req, res) {
  //   var data = req.body;
  //   //console.log()data,491);
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  // //console.log()reqdata,497)
  appmdl.addassetpostdataMdl(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.selectedassetdropdowndataCtrl = function (req, res) {
  var data = req.body;
  appmdl.selectedassetdropdowndataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getliablitiesdropdownCtrl = function (req, res) {
  appmdl.getliablitiesdropdownMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addliablitypostdataCtrl = function (req, res) {
  //   var data = req.body;
  //   //console.log()data,491);
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  // //console.log()reqdata,497)
  appmdl.addliablitypostdataMdl(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.addincomepostdataCtrl = function (req, res) {
  //   var data = req.body;
  //   //console.log()data,491);
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  // //console.log()reqdata,497)
  appmdl.addincomepostdataMdl(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.addexpensepostdataCtrl = function (req, res) {
  //   var data = req.body;
  //   //console.log()data,491);
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var reqdata = payload;
  // //console.log()reqdata,497)
  appmdl.addexpensepostdataMdl(reqdata, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getincomedropdownCtrl = function (req, res) {
  var data = req.body;
  appmdl.getincomedropdownMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.selectedprofitsdropdowndataCtrl = function (req, res) {
  var data = req.body;
  appmdl.selectedprofitsdropdowndataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.selectedprofitsdropdownmaindatagetchildCtrl = function (req, res) {
  var data = req.body;
  appmdl.selectedprofitsdropdownmaindatagetchildMdl(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      res.send({ status: 200, data: results });
    }
  );
};
exports.subchildselectedprofitsdropdownmaindatagetchildCtrl = function (
  req,
  res
) {
  var data = req.body;
  appmdl.subchildselectedprofitsdropdownmaindatagetchildMdl(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      res.send({ status: 200, data: results });
    }
  );
};
exports.getexpensesdropdownCtrl = function (req, res) {
  appmdl.getexpensesdropdownMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getallstfdrivhelpCtrl = function (req, res) {
  appmdl.getallstfdrivhelpMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.alldistrictsgetctrl = function (req, res) {
  appmdl.alldistrictsgetmdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.postdistrictsdatactrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatecheckdistrictsmdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    if (results.length == 0) {
      appmdl.postdistrictsdatamdl(data, function (err, results) {
        if (err) {
          res.send({ status: 500, data: results });
          return;
        }
        res.send({ status: 200, data: results });
      });
    } else {
      res.send({ status: 250, message: "This Master Name Already Existed" });
    }
  });
};

exports.dltdistrictsdatactrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.dltdistrictsdatamdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.editdistrictsdatactrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try { validateSignature(encryptedPayload, signature); } catch (e) {
    return res.send({ status: 400, msg: "Invalid request signature" });
  }
  let data;
  try { data = decryptPayload(encryptedPayload); } catch (e) {
    return res.send({ status: 400, msg: "Invalid payload" });
  }
  appmdl.editdistrictsdatamdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submitMandalsDataCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.DuplicatecheckMandalsmdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    if (results.length == 0) {
      appmdl.submitMandalsDataMdl(data, function (err, results) {
        if (err) {
          res.send({ status: 500, msg: "Server Error" });
          return;
        }
        res.send({ status: 200, data: results });
      });
    } else {
      res.send({ status: 250, message: "This Master Group Already Existed" });
    }
  });
};
exports.getallmandaldataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getallmandaldataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.editmandalsctrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.editmandalsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.deletemandalsCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.deletemandalsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getallchilddatadataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getallchilddatadataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
//Villages

exports.submitVillagesDataCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatecheckvillagesmdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    if (results.length == 0) {
      appmdl.submitVillagesDataMdl(data, function (err, results) {
        if (err) {
          res.send({ status: 500, msg: "Server Error" });
          return;
        }
        res.send({ status: 200, data: results });
      });
    } else {
      res.send({
        status: 250,
        message: "This Master Sub Type Already Existed",
      });
    }
  });
};
exports.getallvillagedataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getallvillagedataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.editvillagesctrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.editvillagesmdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.deletevillagesCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.deletevillagesMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getallTemplesdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getallTemplesdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.editTemplesCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.editTemplesMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.submitTemplesCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatechecktemplesmdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    if (results.length == 0) {
      appmdl.submitTemplesMdl(data, function (err, results) {
        if (err) {
          res.send({ status: 500, msg: "Server Error" });
          return;
        }
        res.send({ status: 200, data: results });
      });
    } else {
      res.send({
        status: 250,
        message: "This Master Sub Child Already Existed",
      });
    }
  });
};

exports.deletetempleCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.deletetempleMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.submitfinaldataCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.submitfinaldataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getmainallchilddatadataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getmainallchilddatadataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getmainmasterchildsubseconddataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getmainmasterchildsubseconddataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submitsubchildtwomainmastersCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatechecksubchildtwomainmastermdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    if (results.length == 0) {
      appmdl.submitsubchildtwomainmastersMdl(data, function (err, results) {
        if (err) {
          res.send({ status: 500, msg: "Server Error" });
          return;
        }
        res.send({ status: 200, data: results });
      });
    } else {
      res.send({ status: 250, message: "This Ledger Name Already Existed" });
    }
  });
};
exports.getsubchildtworeportdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getsubchildtworeportdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getledgerdatadropdownCtrl = function (req, res) {
  appmdl.getledgerdatadropdownMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getexpensetripledgerdataCtrl = function (req, res) {
  appmdl.getexpensetripledgerdataMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.SelectdatagetfinaltranscationsreportCtrl = function (req, res) {
  // The app sends this report's filter encrypted (securePayload). The wrapper
  // used to be handed to the model as-is, so fromdate / todate were never
  // seen and every caller - Balance Sheet, Group Wise, Profit & Loss - got
  // all-time totals whatever range it asked for. Decrypt when the wrapper is
  // present; a plain body is accepted as before.
  var data = req.body;
  if (data && data.encryptedPayload) {
    try {
      validateSignature(data.encryptedPayload, data.signature);
      data = decryptPayload(data.encryptedPayload);
    } catch (e) {
      console.error('[transactions report] bad payload:', e.message);
      return res.send({ status: 400, msg: 'Invalid request payload' });
    }
  }
  appmdl.SelectdatagetfinaltranscationsreportMdl(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getLedgerWiseReportCtrl = function (req, res) {
  var data = req.body;
  appmdl.getLedgerWiseReportMdl(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getallemployeesdropdownvoucherentryCtrl = function (req, res) {
  appmdl.getallemployeesdropdownvoucherentryMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

///sudheer code starts
exports.driverdata = function (req, res) {
  appmdl.driverdata(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.tripcreated = function (req, res) {
  var data = req.body;
  console.log(data, data.id, "id check");
  // An authorized (or approved/rejected) trip is locked in Trip Creation; only
  // the approved editors may change it, the same people who may revise approved
  // records elsewhere.
  if (data.type == "edit") {
    return isApprovedEditor(req.auth && req.auth.usid, function (ok) {
      if (ok) return tripcreatedNow(req, res, data);
      sqldb.query("SELECT t.admin_status, t.status, (SELECT COUNT(*) FROM trip_authorizations ta WHERE ta.c_number = t.c_number) AS authorized FROM trip_created t WHERE t.c_number = ? AND t.d_in = 0 ORDER BY t.id DESC LIMIT 1", [String(data.c_number || '')], function (lockErr, lockRows) {
        // Trip Expenses saves the trip's details just before it files or
        // updates the expense (source 'expense'). Its trips are authorized by
        // definition - the expense step comes after authorization - so the
        // authorization lock would make the expense impossible to file for
        // anyone but an approved editor. Only approved/rejected trips stay
        // locked here; Trip Expenses refuses those on its own.
        var fromExpense = data.source === 'expense';
        // trip_authorizations may not exist yet on an older database; fall back to the status alone.
        if (lockErr) return sqldb.query("SELECT admin_status, status FROM trip_created WHERE c_number = ? AND d_in = 0 ORDER BY id DESC LIMIT 1", [String(data.c_number || '')], function (e2, r2) {
          var fallbackRow = r2 && r2[0];
          if (!e2 && fallbackRow && fromExpense && Number(fallbackRow.admin_status) === 0) return tripcreatedNow(req, res, data);
          if (!e2 && fallbackRow && (Number(fallbackRow.status) === 1 || Number(fallbackRow.admin_status) === 1 || Number(fallbackRow.admin_status) === 2)) return res.send({ status: 403, msg: "This trip is authorized or approved and can only be changed by an authorised user" });
          tripcreatedNow(req, res, data);
        });
        var row = lockRows && lockRows[0];
        if (fromExpense && row && Number(row.admin_status) === 0) return tripcreatedNow(req, res, data);
        if (row && (Number(row.authorized) > 0 || Number(row.admin_status) === 1 || Number(row.admin_status) === 2)) {
          return res.send({ status: 403, msg: "This trip is authorized or approved and can only be changed by an authorised user" });
        }
        // Its expense is filed: the trip has moved on from creation.
        if (row && Number(row.status) === 1) {
          return res.send({ status: 403, msg: "This trip's expense is already filed, so the trip can only be changed by a Super Admin" });
        }
        tripcreatedNow(req, res, data);
      });
    });
  }
  tripcreatedNow(req, res, data);
};
function tripcreatedNow(req, res, data) {
  // An edit keeps the number the trip already has, so it skips both lookups
  // that only a new trip needs.
  var isEdit = data.type == "edit";
  var lastId = isEdit ? function (cb) { cb(null, []); } : appmdl.maintripexpenseuniquenoMdl;
  var mintNumber = isEdit ? function (_date, cb) { cb(null, null); } : appmdl.nextTripNumberMdl;

  lastId(async function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    let c_id = cresults1[0] ? cresults1[0].c_id : 0;
    c_id = c_id * 1 + 1;
    // T<yymmdd><nnn> for the trip's date (utils/refnumber); an edit never mints,
    // it keeps the number the trip already has.
    mintNumber(data.trip_date, function (numErr, minted) {
    if (numErr) { console.log(numErr); res.send({ status: 500, data: null }); return; }
    const c_number = data.type == "edit" ? data.c_number : minted;

    appmdl.tripcreated(c_id, c_number, data, function (err, results) {
      if (err) {
        console.log(err);
        // The screen reads .msg, so the MySQL reason (an unknown column on this
        // server, a bad value) has to travel back with the 500. "data: null" on
        // its own left nothing to act on.
        res.send({ status: 500, data: results, msg: err.sqlMessage || err.message || "Server error" });
        return;
      }
      // The model answers a bus already out that day as a conflict, not an
      // error, and nothing was written, so the expense-row cascade below must
      // not run either; the screen names the trip that has the bus.
      if (results && results.conflict) { res.send({ status: 409, msg: results.conflict }); return; }
      // A van service moved off its trip, or a trip that joined the driver's
      // other trip on that van: unfiled trips, so no expense rows to carry it.
      if (results && results.regrouped) { res.send({ status: 200, data: results, msg: results.msg }); return; }
      if (data.type == "edit") {
        console.log("edited Stareted");
        appmdl.updatetripcreated(data, function (err, results) {
          if (err) {
            // res.send(500, "Server Error");
            res.status(500).send(err);
            return;
          }
          res.send({ status: 200, data: results });
        });
      } else {
        res.send({ status: 200, data: results });
      }
    });
    });
  });
};

exports.bulkCreateTripsCtrl = function (req, res) {
  var data = req.body;
  appmdl.bulkCreateTripsMdl(data.trip_date, data.rows, data.user_id, data.usr_nm, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, data: null });
      return;
    }

    // A trip's voucher - the hire charge on a hired van, the crew's pay - is
    // filed from Trip Expenses, never at creation: the sheet only records the
    // trip. (It used to post the hire Journal here, which then sat on the
    // expense screen as "already posted" with nothing left to file.)
    res.send({ status: 200, data: results });
  });
};

exports.deletetripcreatedCtrl = function (req, res) {
  appmdl.deletetripcreatedMdl(Object.assign({}, req.body, { auth_user_id: req.auth && req.auth.usid }), function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    if (results && results.refused) return res.send({ status: 400, msg: results.refused });
    res.send({ status: 200, data: results });
  });
};

exports.gettripceated = function (req, res) {
  appmdl.gettripceated(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettripceated1Ctrl = function (req, res) {
  appmdl.gettripceated1Mdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getvoucherentrydataCtrl = function (req, res) {
  appmdl.getvoucherentrydataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submitvoucherentrydataCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  const data = decryptPayload(encryptedPayload);
  const voucherDate = data.expensedetails?.voucherdate || moment().format('YYYY-MM-DD');
  appmdl.voucherCountByDateMdl(voucherDate, async function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    const todayCount = cresults1[0] ? cresults1[0].cnt * 1 : 0;
    const datePart = moment(voucherDate, 'YYYY-MM-DD').format('YYMMDD');
    const c_number = `V${datePart}${String(todayCount + 1).padStart(3, '0')}`;
    const c_id = todayCount + 1;
    // Step 1: Insert into main table
    appmdl.submitvoucherentrymaindata(
      c_number,
      c_id,
      data,
      function (err, results) {
        if (err) {
          console.error("Main insert failed:", err);
          return res
            .status(500)
            .json({ status: false, message: "Failed to insert main data" });
        }
        var p_id = results.insertId;
        // Step 2: Insert into sub table
        //for adding credit rows of data
        appmdl.submitvoucherentrysubtable(
          c_number,
          c_id,
          data,
          p_id,
          function (err, results) {
            if (err) {
              console.error("Sub insert failed:", err);
              return res
                .status(500)
                .json({ status: false, message: "Failed to insert sub data" });
            }
            //for adding debit rows of data
            appmdl.submitvoucherentrysubtableseconddata(
              c_number,
              c_id,
              data,
              p_id,
              function (err, results) {
                if (err) {
                  console.error("Sub insert failed:", err);
                  return res
                    .status(500)
                    .json({
                      status: false,
                      message: "Failed to insert sub data",
                    });
                }
                appmdl.insertVoucherAuditMdl({
                  c_number: c_number,
                  action: 'created',
                  action_by_id: data.user_id || '',
                  action_by_name: data.named || '',
                  changes_note: `Voucher created: ${data.expensedetails?.vouchertype?.voucher_type || ''}, Date: ${data.expensedetails?.voucherdate || ''}`
                }, function() {});
                res.send({ status: 200, data: results });
              }
            );
          }
        );
      }
    );
  });
  //   });
  // });
};

// Deletes a voucher (soft: d_in = 1). Pending and rejected vouchers can be
// deleted with the Delete right; an approved one only by an approved-voucher
// editor (DSP / Super Admin), as with revert/edit. Refused when the voucher's
// own lines were already paid in Payables, or when it belongs to a trip (it is
// handled from the trip). A payment voucher hands back what it had settled.
exports.deletevoucherentryCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  let data;
  try {
    validateSignature(encryptedPayload, signature);
    data = decryptPayload(encryptedPayload);
  } catch (e) {
    return res.send({ status: 400, msg: 'Invalid request' });
  }
  const c_number = String((data && data.c_number) || '').trim();
  if (!c_number) return res.send({ status: 400, msg: 'Voucher number missing' });
  const db = require('../config/dbconnect');
  guardApprovedVoucher(req.auth && req.auth.usid, c_number, function (denied) {
    if (denied) return res.send({ status: denied.code, msg: 'Approved vouchers can only be deleted by DSP' });
    db.query(
      "SELECT COUNT(*) AS n FROM mainvoucher_subt WHERE c_number = ? AND d_in = 0 AND (COALESCE(payment, 0) > 0 OR COALESCE(payables_settled_by, '') <> '');" +
      " SELECT c_number FROM trip_created WHERE voucher_number = ? AND d_in = 0 LIMIT 1;" +
      " SELECT trip_c_number FROM mainvoucher_t WHERE c_number = ? AND d_in = 0 LIMIT 1",
      [c_number, c_number, c_number], function (qErr, r) {
        if (qErr) return res.send({ status: 500, msg: 'Could not check the voucher' });
        if (Number(r[0][0] && r[0][0].n) > 0) return res.send({ status: 409, msg: 'This voucher is already paid in Payables. Undo that payment first.' });
        const trip = (r[1][0] && r[1][0].c_number) || (r[2][0] && r[2][0].trip_c_number);
        if (trip) return res.send({ status: 409, msg: 'This voucher belongs to trip ' + trip + '. Change it from the trip.' });
        require('../utils/tripActionActor').tripActionData(db, req.auth, {}, function (aErr, actor) {
          const byId = String((actor && (actor.user_id || actor.usid)) || (req.auth && req.auth.usid) || '');
          const byName = String((actor && (actor.user_name || actor.named || actor.usr_nm)) || '');
          appmdl.unsettlePayablesRowsMdl(c_number, byId, byName, function (uErr) {
            if (uErr) { console.error('[deletevoucherentry] unsettle failed:', uErr); return res.send({ status: 500, msg: 'Could not undo the payments this voucher made' }); }
            const now = require('moment')().utcOffset('+05:30').format('YYYY-MM-DD HH:mm:ss');
            db.query("UPDATE mainvoucher_t SET d_in = 1, deleted_by_id = ?, deleted_by_name = ?, deleted_by_date = ? WHERE c_number = ? AND d_in = 0; UPDATE mainvoucher_subt SET d_in = 1 WHERE c_number = ? AND d_in = 0",
              [byId, byName, now, c_number, c_number], function (dErr) {
                if (dErr) { console.error('[deletevoucherentry]', dErr); return res.send({ status: 500, msg: 'Server error' }); }
                appmdl.insertVoucherAuditMdl({ c_number: c_number, action: 'deleted', action_by_id: byId, action_by_name: byName, action_at: now, changes_note: data.reason || '' }, function () {});
                res.send({ status: 200 });
              });
          });
        });
      });
  });
};

exports.updatevoucherentryCtrl = function (req, res) {
  try {
    const { encryptedPayload, signature } = req.body;
    const data = decryptPayload(encryptedPayload);
    const c_number = data.c_number;
    const c_id = parseInt((c_number || '').replace(/\D/g, '')) || 0;
    console.log('[updatevoucherentry] c_number:', c_number, '| vouchertype:', data.expensedetails?.vouchertype?.voucher_type);
    guardApprovedVoucher(req.auth && req.auth.usid, c_number, function (denied) {
    if (denied) return res.status(denied.code).json({ status: denied.code, message: denied.message });
    appmdl.deletevouchertypebill(data, function (err) {
      if (err) {
        console.error('[updatevoucherentry] deletevouchertypebill failed:', err);
        return res.status(500).json({ status: 500, message: err.message || 'Delete step failed' });
      }
      appmdl.updatesubmitvoucherentrymaindata(c_number, c_id, data, function (err, results) {
        if (err) {
          console.error('[updatevoucherentry] main insert failed:', err);
          return res.status(500).json({ status: 500, message: err.message || 'Main insert failed' });
        }
        var p_id = results.insertId;
        appmdl.updatesubmitvoucherentrysubtable(c_number, c_id, data, p_id, function (err) {
          if (err) {
            console.error('[updatevoucherentry] sub table failed:', err);
            return res.status(500).json({ status: 500, message: err.message || 'Sub table insert failed' });
          }
          appmdl.updatesubmitvoucherentrysubtableseconddata(c_number, c_id, data, p_id, function (err, results) {
            if (err) {
              console.error('[updatevoucherentry] sub table 2 failed:', err);
              return res.status(500).json({ status: 500, message: err.message || 'Sub table 2 insert failed' });
            }
            const changesNote = data.changes_note || `Voucher updated by ${data.named || ''}`;
            appmdl.insertVoucherAuditMdl({
              c_number, action: 'edited',
              action_by_id: data.user_id || '', action_by_name: data.named || '',
              changes_note: changesNote
            }, function () {});
            res.send({ status: 200, data: results });
          });
        });
      });
    });
    });
  } catch (e) {
    console.error('[updatevoucherentry] exception:', e.message);
    res.status(500).json({ status: 500, message: e.message });
  }
};

exports.getvouchertypedatactrl = function (req, res) {
  appmdl.getvouchertypedatamdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submitvouchertypectrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  // appmdl.Duplicatecheckdistrictsmdl(data, function (err, results) {
  //   if (err) {
  //     res.send({ status: 500, data: results });
  //     return;
  //   }
  //   if (results.length == 0) {
  appmdl.submitvouchertypemdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
  // } else {
  //   res.send({ status: 250, message: "This Master Name Already Existed" });
  // }

  // });
};

exports.editvouchernamectrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.editvouchernamemdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.deletevouchernamectrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.deletevouchernamemdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updatevoucherentrystatusCtrl = function (req, res) {
  try {
    const { encryptedPayload, signature } = req.body;
    let data = decryptPayload(encryptedPayload);
    if (!data.voucherdata || !data.voucherdata.c_number) {
      return res.status(400).json({ status: 400, message: 'Missing voucherdata.c_number' });
    }
    require('../utils/tripActionActor').tripActionData(require('../config/dbconnect'), req.auth, data, function (actorError, recorded) {
      if (actorError) return res.status(500).send({ status: 500, message: 'Could not record action details' });
      data = recorded;
    // Approving is open to approvers; taking an approved voucher back out of
    // 'approved' (reopen/reject) is limited to the authorised users.
    const guard = data.vouchervalue == '1'
      ? function (cb) { cb(null); }
      : function (cb) { guardApprovedVoucher(req.auth && req.auth.usid, data.voucherdata.c_number, cb); };
    guard(function (denied) {
    if (denied) return res.status(denied.code).json({ status: denied.code, message: denied.message });
    appmdl.updatevoucherentrystatusMdl(data, function (err, results) {
      if (err) {
        console.error('updatevoucherentrystatusMdl db error:', err);
        return res.status(500).json({ status: 500, message: 'DB error' });
      }
      const action = data.vouchervalue == '1' ? 'approved' : data.vouchervalue == '0' ? 'reopened' : 'rejected';
      const changesNote = action === 'rejected' && data.rejection_reason
        ? `Rejection reason: ${data.rejection_reason}`
        : '';
      const finish = () => {
        appmdl.insertVoucherAuditMdl({
          c_number: data.voucherdata.c_number,
          action: action,
          action_by_id: data.admin_status_by_id || '',
          action_by_name: data.admin_status_by_name || '',
          action_at: data.admin_status_by_date,
          changes_note: changesNote
        }, function() {});
        res.send({ status: 200, data: results });
      };
      if (action === 'rejected') {
        // A rejected voucher never took effect, so any payables transactions
        // it had settled (payment/balance/payables_settled_by) need to revert
        // to unpaid — otherwise those amounts stay marked as paid forever even
        // though the payment voucher that "paid" them was rejected. No-ops
        // harmlessly for non-payables vouchers (nothing to match).
        appmdl.unsettlePayablesRowsMdl(data.voucherdata.c_number, data.admin_status_by_id, data.admin_status_by_name, function (err) {
          if (err) console.error('[updatevoucherentrystatus] unsettlePayablesRowsMdl failed:', err);
          finish();
        });
      } else {
        finish();
      }
    });
    });
    });
  } catch (e) {
    console.error('updatevoucherentrystatusCtrl exception:', e.message);
    res.status(500).json({ status: 500, message: e.message });
  }
};

exports.getVoucherAuditCtrl = function (req, res) {
  const c_number = req.params.c_number;
  appmdl.getVoucherAuditMdl(c_number, function (err, results) {
    if (err) {
      return res.status(500).json({ status: 500, message: 'DB error' });
    }
    res.send({ status: 200, data: results });
  });
};

exports.updatelaundrybillCtrl = function (req, res) {
  const data = req.body;
  console.log(data, data[0].c_number, "data");
  const c_number = data[0].c_number;
  const c_id = data[0].c_id;

  // Step 1: Set d_in = 1 for all matching main records
  appmdl.setLaundrybillMainInactive(c_number, function (err, mainUpdateResult) {
    if (err)
      return res
        .status(500)
        .json({ status: false, message: "Failed to update main d_in" });

    // Step 2: Set d_in = 1 for all matching sub records
    appmdl.setLaundrySubbillMainInactive(
      c_number,
      function (err, subUpdateResult) {
        if (err)
          return res
            .status(500)
            .json({ status: false, message: "Failed to update sub d_in" });

        // Step 3: Insert new records (like submit)
        appmdl.updatelaundrybillmaindata(
          c_number,
          c_id,
          data,
          function (err, insertMainRes) {
            if (err)
              return res
                .status(500)
                .json({ status: false, message: "Failed to insert main data" });
            var p_id = insertMainRes.insertId;

            appmdl.updatelaundrybillsubtable(
              c_number,
              c_id,
              data,
              p_id,
              function (err, insertSubRes) {
                if (err)
                  return res
                    .status(500)
                    .json({
                      status: false,
                      message: "Failed to insert sub data",
                    });

                appmdl.updatelaundrysubtableseconddata(
                  c_number,
                  c_id,
                  data,
                  p_id,
                  function (err, insertSecSubRes) {
                    if (err)
                      return res
                        .status(500)
                        .json({
                          status: false,
                          message: "Failed to insert second sub data",
                        });
                    res.send({ status: 200, data: insertSecSubRes });
                  }
                );
              }
            );
          }
        );
      }
    );
  });
};

exports.authorizeTripCtrl = function (req, res) {
  require('../utils/tripActionActor').tripActionData(require('../config/dbconnect'), req.auth, req.body, function (actorError, data) {
    if (actorError) return res.status(500).send({ status: 500, message: 'Could not record action details' });
  appmdl.authorizeTripMdl(data, function (err, results) {
    if (err) return res.send({ status: 500, data: null });
    res.send({ status: results && results.ok ? 200 : 400, data: results });
  });
  });
};
exports.getTripAuditCtrl = function (req, res) {
  appmdl.getTripAuditMdl(req.body, function (err, results) {
    if (err) return res.send({ status: 500, data: null });
    res.send({ status: 200, data: results });
  });
};
exports.getReferenceAuditCtrl = function (req, res) {
  const reference = String(req.body.c_number || '').trim();
  if (!reference || reference.length > 100) return res.status(400).send({ status: 400, message: 'Invalid reference' });
  require('../utils/referenceAudit').loadReferenceAudit(require('../config/dbconnect'), reference, appmdl.getTripAuditMdl)
    .then(data => res.send({ status: 200, data }))
    .catch(() => res.status(500).send({ status: 500, message: 'Could not load reference details' }));
};
exports.updatetripadminstatusCtrl = function (req, res) {
  require('../utils/tripActionActor').tripActionData(require('../config/dbconnect'), req.auth, req.body, function (actorError, data) {
    if (actorError) return res.status(500).send({ status: 500, message: 'Could not record action details' });
  // An approved trip is in the books: only a Super Admin (or DSP) takes it back.
  var tripNo = String(data.voucherdata && data.voucherdata.c_number || '');
  sqldb.query("SELECT admin_status FROM trip_created WHERE c_number = ? AND d_in = 0 ORDER BY id DESC LIMIT 1", [tripNo], function (sErr, sRows) {
  if (sErr) return res.send({ status: 500, data: null });
  var leavesApproved = sRows && sRows[0] && Number(sRows[0].admin_status) === 1 && Number(data.vouchervalue) !== 1;
  (leavesApproved ? isApprovedEditor.bind(null, req.auth && req.auth.usid) : function (cb) { cb(true); })(function (allowed) {
  if (!allowed) return res.send({ status: 403, message: 'This trip is approved. Only a Super Admin can reopen it' });
  appmdl.updatetripadminstatusMdl(data, function (err, results) {
    if (results === 'NOT_AUTHORIZED') {
      res.send({ status: 409, data: 'This trip has not been authorized yet' });
      return;
    }
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
  });
  });
  });
};
exports.updatefueladminstatusCtrl = function (req, res) {
  appmdl.updatefueladminstatusMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.updatelaundryadminstatusCtrl = function (req, res) {
  appmdl.updatelaundryadminstatusMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.deletelaundrybillCtrl = function (req, res) {
  appmdl.deletelaundrybillMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getbetaCtrl = function (req, res) {
  var data = req.body;
  appmdl.getbetaMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// Halt Beta is one company-wide amount (app_settings.halt_beta), applied to
// every crew member on any service marked Halt.
exports.gethaltbetaCtrl = function (req, res) {
  appmdl.gethaltbetaMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: { halt_beta: (results && results[0] && results[0].setting_value) || "" } });
  });
};

exports.savehaltbetaCtrl = function (req, res) {
  appmdl.savehaltbetaMdl(req.body, function (err) {
    if (err) {
      res.send({ status: 500, msg: err.message || "Server Error" });
      return;
    }
    res.send({ status: 200, msg: "Halt beta saved" });
  });
};

// Payroll duty rates (Main Masters > Duty Rates): driver / helper amount per duty.
exports.getdutyratesCtrl = function (req, res) {
  appmdl.getdutyratesMdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.savedutyratesCtrl = function (req, res) {
  appmdl.savedutyratesMdl(req.body || {}, function (err) {
    if (err) {
      res.send({ status: 500, msg: err.message || "Server Error" });
      return;
    }
    res.send({ status: 200, msg: "Duty rates saved" });
  });
};

exports.getmodaldataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getmodaldataMdl(data, function (err, results) {
    if (err) {
      console.log(err, "err");

      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettripdeletedmodaldataCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettripdeletedmodaldataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submitlaundrytypemainmastersCtrl = function (req, res) {
  // var data = req.body;
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);
  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.submitlaundrytypemainmastersMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getlaundrytypemainmastersCtrl = function (req, res) {
  appmdl.getlaundrytypemainmastersMdl(req.body, function (err, results) {
  if (err) {
  res.send({ status: 500, data: results });
  return;
  }
  res.send({ status: 200, data: results });
  });
};

// Laundry products live in laundryproduct_t, NOT voucher_type. These two used to
// share editvouchernamectrl / deletevouchernamectrl, which renamed and
// soft-deleted rows in voucher_type - see the note on the models.
exports.editlaundrytypemainmastersCtrl = function (req, res) {
  try {
    const { encryptedPayload, signature } = req.body;
    validateSignature(encryptedPayload, signature);
    const data = decryptPayload(encryptedPayload);
    appmdl.editlaundrytypemainmastersMdl(data, function (err, results) {
      if (err) {
        res.status(500).send({ status: 500, message: err.sqlMessage || err.message || "Server Error" });
        return;
      }
      res.send({ status: 200, data: results });
    });
  } catch (e) {
    res.status(400).send({ status: 400, message: e.message || "Invalid request" });
  }
};
exports.dellaundrytypemainmastersCtrl = function (req, res) {
  try {
    const { encryptedPayload, signature } = req.body;
    validateSignature(encryptedPayload, signature);
    const data = decryptPayload(encryptedPayload);
    appmdl.dellaundrytypemainmastersMdl(data, function (err, results) {
      if (err) {
        res.status(500).send({ status: 500, message: err.sqlMessage || err.message || "Server Error" });
        return;
      }
      res.send({ status: 200, data: results });
    });
  } catch (e) {
    res.status(400).send({ status: 400, message: e.message || "Invalid request" });
  }
};

exports.deletefueldataCtrl1 = function (req, res) {
  // console.log(req.body,2570)
  appmdl.deletefueldataMdl1(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.submitlaundrydataCtrl = function (req, res) {
  var data = req.body;
  appmdl.submitlaundrydataMdlreferencenumber(async function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    let c_id = cresults1[0] ? cresults1[0].c_id : 0;
    c_id = c_id * 1 + 1;
    const c_number = "REF00" + c_id;
    // Step 1: Insert into main table
    appmdl.submitlaundrymaindata(c_number, c_id, data, function (err, results) {
      if (err) {
        console.error("Main insert failed:", err);
        return res
          .status(500)
          .json({ status: false, message: "Failed to insert main data" });
      }
      var p_id = results.insertId;
      // Step 2: Insert into sub table
      appmdl.submitlaundrysubtable(
        c_number,
        c_id,
        data,
        p_id,
        function (err, results) {
          if (err) {
            console.error("Sub insert failed:", err);
            return res
              .status(500)
              .json({ status: false, message: "Failed to insert sub data" });
          }

          res.send({ status: 200, data: results });
        }
      );
    });
  });
  // });
  //   });
  // });
};

exports.submitfuelentrydataCtrl = function (req, res) {
  var data = req.body;
  appmdl.mainfuelticketMdl(async function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    let c_id = cresults1[0] ? cresults1[0].c_id : 0;
    c_id = c_id * 1 + 1;
    const c_number = "FUEL00" + c_id;
    // Step 1: Insert into main table
    appmdl.submitfuelentrymaindata(
      c_number,
      c_id,
      data,
      function (err, results) {
        if (err) {
          console.error("Main insert failed:", err);
          return res
            .status(500)
            .json({ status: false, message: "Failed to insert main data" });
        }
        var p_id = results.insertId;
        // Step 2: Insert into sub table
        appmdl.submitfuelentrysubtable(
          c_number,
          c_id,
          data,
          p_id,
          function (err, results) {
            if (err) {
              console.error("Sub insert failed:", err);
              return res
                .status(500)
                .json({ status: false, message: "Failed to insert sub data" });
            }
            appmdl.submitfuelentrysubtableseconddata(
              c_number,
              c_id,
              data,
              p_id,
              function (err, results) {
                if (err) {
                  console.error("Sub insert failed:", err);
                  return res
                    .status(500)
                    .json({
                      status: false,
                      message: "Failed to insert sub data",
                    });
                }
                // appmdl.updatemaintablesubtableMdl(c_number, c_id, data, function (err, results) {
                //   if (err) {
                //     console.error("Main insert failed:", err);
                //     return res.status(500).json({ status: false, message: "Failed to insert main data" });
                //   }
                appmdl.setpreviousodometerMdl(
                  data,
                  async function (err, cresults1) {
                    if (err) {
                      //console.log()"err " + err);
                      res.status(500).send("Server Error");
                      return;
                    }
                    res.send({ status: 200, data: results });
                  }
                );
              }
            );
          }
        );
      }
    );
  });
  //   });
};

exports.updatefuelenterydataCtrl = function (req, res) {
  const data = req.body;

  //   console.log(data,2)
  appmdl.updatemaintablesubtableMdl(data, function (err, cresults1) {
    if (err) {
      console.error("Error in mainfuelticketMdl:", err);
      return res
        .status(500)
        .send({
          status: false,
          message: "Error fetching fuel ticket ID",
          error: err,
        });
    }
    // let c_id = cresults1[0] ? cresults1[0].c_id : 0;
    // c_id = Number(c_id) + 1;
    // const c_number = "REF00" + c_id;
 let c_id =data.refid
 const c_number=data.c_number
    // Step 2: Insert into main table
    appmdl.submitfuelentryupdatemaindata(
      c_number,
      c_id,
      data,
      function (err, mainResults) {
        if (err) {
          console.error("Error in submitfuelentryupdatemaindata:", err);
          return res
            .status(500)
            .json({
              status: false,
              message: "Failed to insert main fuel entry",
              error: err,
            });
        }
        const p_id = mainResults.insertId;
        // Step 3: Insert into first sub table
        appmdl.editsubmitfuelentrysubtable(
          c_number,
          c_id,
          data,
          p_id,
          function (err, sub1Results) {
            if (err) {
              console.error("Error in submitfuelentrysubtable:", err);
              return res
                .status(500)
                .json({
                  status: false,
                  message: "Failed to insert first subtable",
                  error: err,
                });
            }
            // Step 4: Insert into second sub table
            appmdl.editsubmitfuelentrysubtableseconddata(
              c_number,
              c_id,
              data,
              p_id,
              function (err, sub2Results) {
                if (err) {
                  console.error(
                    "Error in submitfuelentrysubtableseconddata:",
                    err
                  );
                  return res
                    .status(500)
                    .json({
                      status: false,
                      message: "Failed to insert second subtable",
                      error: err,
                    });
                }
                appmdl.setpreviousodometerMdl(data, function (err, odoResults) {
                  if (err) {
                    console.error("Error in setpreviousodometerMdl:", err);
                    return res
                      .status(500)
                      .send({
                        status: false,
                        message: "Failed to update previous odometer",
                        error: err,
                      });
                  }
                  //console.log()"Previous Odometer Updated");
                  return res
                    .status(200)
                    .json({
                      status: 200,
                      message: "Fuel entry submitted successfully",
                      data: odoResults,
                    });
                });
              }
            );
          }
        );
      }
    );
  });
};

exports.getVehicleDetailsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getVehicleDetailsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.Selectdatagetfinaltranscationsreport1Ctrl = function (req, res) {
  var data = req.body;
  appmdl.Selectdatagetfinaltranscationsreport1Mdl(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, msg: "Server Error" });
        return;
      }
      res.send({ status: 200, data: results });
    }
  );
};

exports.getlaundryreportdataCtrl = function (req, res) {
  appmdl.getlaundryreportdataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getvendorlistlaundrydropdownCtrl = function (req, res) {
  appmdl.getvendorlistlaundrydropdownMdl(function (err, results) {
    if (err) {
      console.log(err,results,111111111111111111)
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.SelectedvendordropdownoptionCtrl = function (req, res) {
  var data = req.body;
  appmdl.SelectedvendordropdownoptionMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updateLaundryDataCtrl = function (req, res) {
  var data = req.body;

  // console.log(data)

  appmdl.updateLaundryDataMdl(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    const c_id = results[0].c_id;
    const c_number = results[0].c_number;
    appmdl.updateLaundryDataMdl1(
      data,
      c_id,
      c_number,
      function (err, results1) {
        if (err) {
          console.log(err);
          res.send({ status: 500, msg: "Server Error" });
          return;
        }
        res.send({ status: 200, data: results1 });
      }
    );
  });
};

exports.getsearchdataCtrl = function (req, res) {
  var data = req.body;
  //
  appmdl.getsearchdataMdl(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// exports.submitlaundryaddbillCtrl = function (req, res) {
//   var data = req.body;
//   appmdl.laundrybillrefMdl(async function (err, cresults1) {
//     if (err) {
//       //console.log()"err " + err);
//       res.status(500).send("Server Error");
//       return;
//     }
//     let c_id = cresults1[0] ? cresults1[0].c_id : 0;
//     c_id = c_id * 1 + 1;
//     const c_number = "REF00" + c_id;
//     // Step 1: Insert into main table
//     appmdl.submitlaundrybillmaindata(c_number, c_id, data, function (err, results) {
//       if (err) {
//         console.error("Main insert failed:", err);
//         return res.status(500).json({ status: false, message: "Failed to insert main data" });
//       }
//       var p_id = results.insertId;
//       // Step 2: Insert into sub table
//       appmdl.submitlaundrybillsubtable(c_number, c_id, data, p_id, function (err, results) {
//         if (err) {
//           console.error("Sub insert failed:", err);
//           return res.status(500).json({ status: false, message: "Failed to insert sub data" });
//         }
//         appmdl.submitlaundrysubtableseconddata(c_number, c_id, data, p_id, function (err, results) {
//           if (err) {
//             console.error("Sub insert failed:", err);
//             return res.status(500).json({ status: false, message: "Failed to insert sub data" });
//           }
//           res.send({ status: 200, data: results });
//         });
//       });
//     });
//   });
// };

exports.submitlaundryaddbillCtrl = function (req, res) {
  var data = req.body;
  console.log(data, "service number", data.service_no, 2739);
  appmdl.laundrybillrefMdl(function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    console.log(cresults1);
    let c_id = cresults1.length > 0 ? cresults1[0].c_id : 0;
    c_id = c_id * 1 + 1;
    const c_number = "LAUN00" + c_id;

    // Step 1: Insert into main table
    appmdl.submitlaundrybillmaindata(
      c_number,
      c_id,
      data,
      function (err, results) {
        if (err) {
          console.error("Main insert failed:", err);
          return res
            .status(500)
            .json({ status: false, message: "Failed to insert main data" });
        }
        var p_id = results.insertId;
        // Step 2: Insert into sub table
        appmdl.submitlaundrybillsubtable(
          c_number,
          c_id,
          data,
          p_id,
          function (err, results) {
            if (err) {
              console.error("Sub insert failed:", err);
              return res
                .status(500)
                .json({ status: false, message: "Failed to insert sub data" });
            }
            appmdl.submitlaundrysubtableseconddata(
              c_number,
              c_id,
              data,
              p_id,
              function (err, results) {
                if (err) {
                  console.error("Sub insert failed:", err);
                  return res
                    .status(500)
                    .json({
                      status: false,
                      message: "Failed to insert sub data",
                    });
                }
                res.send({ status: 200, data: results });
              }
            );
          }
        );
      }
    );
  });
};

exports.getledgernameCtrl = function (req, res) {
  appmdl.getledgernameMdl(function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    // console.log(results,2795)
    res.send({ status: 200, data: results });
  });
};

exports.getmainmasterssubgroupCtrl = function (req, res) {
  appmdl.getmainmasterssubgroupMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getmainmasterssubchildCtrl = function (req, res) {
  appmdl.getmainmasterssubchildMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getfuelledgernameCtrl = function (req, res) {
  appmdl.getfuelledgernameMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// july 24
exports.submittargetCtrl = function (req, res) {
  var data = req.body;

  appmdl.checktargetMdl(data, function (err, results1) {
    //console.log()results1,2345);

    if (results1.length == 0) {
      appmdl.submittargetMdl(data, function (err, results) {
        if (err) {
          return res.status(500).json({ status: false, message: "DB Error" });
        }
        res.send({ status: 200, data: results });
      });
    } else {
      res.send({ status: 202, message: "Servie Number Already Exist" });
    }
  });
};

exports.gettargetdataCtrl = function (req, res) {
  appmdl.gettargetdataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// Get Daywise Report
exports.getdaywisereportCtrl = function (req, res) {
  var data = req.body;
  appmdl.getdaywisereportMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// Get Station Wise
exports.getstationwisereportCtrl = function (req, res) {
  var data = req.body;
  appmdl.getstationwisereportMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// busnumber
exports.getbusnumberCtrl = function (req, res) {
  appmdl.getbusnumberMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getbuswisewisereportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getbuswisewisereportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getbusperormancereportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getbusperormancereportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// july 25 get driver name
exports.getdrivernameCtrl = function (req, res) {
  appmdl.getdrivernameMdl(function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getdriverperormancereportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getdriverperormancereportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettargetreportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettargetreportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettopperormancereportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettopperormancereportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getfueltargetdatactrl = function (req, res) {
  appmdl.getfueltargetdatamdl(req.body, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getdaybookreportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getdaybookreportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.gettrialbalancereportsCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettrialbalancereportsMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getsalarychangesCtrl = function (req, res) {
  appmdl.getsalarychangesMdl(req.body, function (err, results) {
    if (err) return res.send({ status: 500, msg: "Server Error" });
    res.send({ status: 200, data: results });
  });
};
exports.getsalarymonthlyCtrl = function (req, res) {
  appmdl.getsalarymonthlyMdl(req.body, function (err, results) {
    if (err) return res.send({ status: 500, msg: "Server Error" });
    res.send({ status: 200, data: results });
  });
};
exports.getsalarypersondutiesCtrl = function (req, res) {
  appmdl.getsalarypersondutiesMdl(req.body || {}, function (err, results) {
    if (err) return res.send({ status: 400, message: err.message || 'Server Error' });
    res.send({ status: 200, data: results });
  });
};
exports.getsalaryreportCtrl = function (req, res) {
  var data = req.body;
  appmdl.getsalaryreportMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
// salary payment
// exports.savePaymentsCtrl = function (req, res) {
//   appmdl.mainsalaryuniquenoMdl(async function (err, cresults1) {
//     if (err) {
//       //console.log()"err " + err);
//       res.status(500).send("Server Error");
//       return;
//     }
//     let c_id = cresults1[0] ? cresults1[0].c_id : 0;
//     c_id = c_id * 1 + 1;
//     const c_number = "SAL00" + c_id;
//     appmdl.addsalarypaymentmdl(c_id, c_number, req.body, function (err, results) {
//       if (err || !results || !results.insertId) {
//         return res.status(500).send({
//           status: 500,
//           message: "Failed to add diagnostic patient details.",
//         });
//       }

//       appmdl.addsalarydebitmdl(c_id, c_number,
//         results.insertId,
//         req.body,
//         function (err, testDetails) {
//           if (err || !testDetails) {
//             return res.status(500).send({
//               status: 500,
//               message: "Failed to add diagnostic1 test details.",
//             });
//           }

//             appmdl.updatepaymentadvanceMdl(c_id, c_number,
//             results.insertId,
//             req.body,
//             function (err, testDetails) {
//               if (err || !testDetails) {
//                 return res.status(500).send({
//                   status: 500,
//                   message: "Failed to add diagnostic1 test details.",
//                 });
//               }
//           appmdl.adddsalarycreditmdl(c_id, c_number,
//             results.insertId,
//             req.body,
//             function (err, testDetails) {
//               if (err || !testDetails) {
//                 return res.status(500).send({
//                   status: 500,
//                   message: "Failed to add diagnostic2 test details.",
//                 });
//               }
//               // appmdl.updatefunction(c_id,c_number,req.body, function (err, updateResult) {
//               //   if (err || !updateResult) {
//               //     return res
//               //       .status(500)
//               //       .send({ status: 500, message: "Failed to update function." });
//               //   }
//                 // Send final success response
//                 return res.status(200).send({
//                   status: 200,
//                   message: "Successfully added and updated expenses.",

//                 });
//               });
//             }
//           );
//         });
//     // });
//   });
//   });
// };

exports.savePaymentsCtrl = function (req, res) {
  appmdl.mainsalaryuniquenoMdl(async function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    let c_id = cresults1[0] ? cresults1[0].c_id : 0;
    c_id = c_id * 1 + 1;
    const c_number = "SAL00" + c_id;
    appmdl.addsalarypaymentmdl(
      c_id,
      c_number,
      req.body,
      function (err, results) {
        if (err || !results || !results.insertId) {
          return res.status(500).send({
            status: 500,
            message: "Failed to add diagnostic patient details.",
          });
        }

        appmdl.addsalarydebitmdl(
          c_id,
          c_number,
          results.insertId,
          req.body,
          function (err, testDetails) {
            if (err || !testDetails) {
              return res.status(500).send({
                status: 500,
                message: "Failed to add diagnostic1 test details.",
              });
            }
            // appmdl.updatepaymentadvanceMdl(c_id, c_number,
            //   results.insertId,
            //   req.body,
            //   function (err, testDetails) {
            //     if (err || !testDetails) {
            //       return res.status(500).send({
            //         status: 500,
            //         message: "Failed to Update Advance details.",
            //       });
            //     }

            appmdl.updatepaymentadvanceMdl(
              c_id,
              c_number,
              results.insertId,
              req.body,
              function (err, testDetails) {
                if (err || !testDetails) {
                  return res.status(500).send({
                    status: 500,
                    message: "Failed to Update Payment Advance test details.",
                  });
                }
                appmdl.updatesalarypaidtowhom(
                  c_id,
                  c_number,
                  results.insertId,
                  req.body,
                  function (err, testDetails) {
                    if (err || !testDetails) {
                      return res.status(500).send({
                        status: 500,
                        message: "Failed to Update Advance details.",
                      });
                    }

                    appmdl.adddsalarycreditmdl(
                      c_id,
                      c_number,
                      results.insertId,
                      req.body,
                      function (err, testDetails) {
                        if (err || !testDetails) {
                          return res.status(500).send({
                            status: 500,
                            message: "Failed to add diagnostic2 test details.",
                          });
                        }
                        // appmdl.updatefunction(c_id,c_number,req.body, function (err, updateResult) {
                        //   if (err || !updateResult) {
                        //     return res
                        //       .status(500)
                        //       .send({ status: 500, message: "Failed to update function." });
                        //   }
                        // Send final success response
                        return res.status(200).send({
                          status: 200,
                          message: "Successfully added and updated expenses.",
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
    );
  });
};

exports.getoldBalanceCtrl = function (req, res) {
  var data = req.body;
  //console.log()data,2622);

  appmdl.getoldBalanceMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getadvanceCtrl = function (req, res) {
  var data = req.body;
  //console.log()data,2622);

  appmdl.getadvanceMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.sudCtrl = function (req, res) {
  var data = req.body;
  //console.log()data,2622);

  appmdl.sudMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getfuelentrydataCtrl = function (req, res) {
  appmdl.getfuelentrydataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getfuelentryapproveddataCtrl = function (req, res) {
  appmdl.getfuelentryapproveddataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getfuelaccountsdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getfuelaccountsdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getlaundrybilldataCtrl = function (req, res) {
  appmdl.getlaundrybilldataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getlaundrybillsubdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getlaundrybillsubdataMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, msg: "Server Error" });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.updatebusnumber = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try {
    validateSignature(encryptedPayload, signature);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid request signature" });
    return;
  }
  let data;
  try {
    data = decryptPayload(encryptedPayload);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid payload" });
    return;
  }
  // The same one-number-one-vehicle rule the Add form enforces: renaming a
  // vehicle onto a number another live row already holds would put two of them
  // in every list, and the boot migration would then retire one of the pair.
  // The row's own id is excluded, so saving an unchanged number is fine.
  appmdl.findLiveBusByNumberMdl(data.busnumber || data.busno, function (dupErr, existing) {
    if (!dupErr && existing) {
      return res.send({ status: 422, message: 'Vehicle ' + existing.bus_no + ' is already registered - use that entry instead' });
    }
    appmdl.updatebusnumber(data, function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      res.send({ status: 200, data: results });
    });
  }, data.id);
};

exports.updateBusValidityDateCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try {
    validateSignature(encryptedPayload, signature);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid request signature" });
    return;
  }
  let data;
  try {
    data = decryptPayload(encryptedPayload);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid payload" });
    return;
  }
  appmdl.updateBusValidityDateMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updateDriverValidityDateCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  let data;
  try {
    validateSignature(encryptedPayload, signature);
    data = decryptPayload(encryptedPayload);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid request" });
    return;
  }
  appmdl.updateDriverValidityDateMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updateservicenumber = function (req, res) {
  var data = req.body;
  appmdl.updateservicenumber(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.updateservicenoCtrl = function (req, res) {
  var data = req.body;
  appmdl.updateservicenoMdl(data, function (err, results) {
    if (err) {
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.adddrivereditCtrl = function (req, res) {
  try {
    // const { encryptedPayload, signature } = req.body;

    // // Your signature validation & payload decryption functions
    // validateSignature(encryptedPayload, signature);
    const data = req.body;

    console.log(data, 3258);

    // Hold URLs for new images, or fallback to existing ones
    let imageuploadlao =
      data.aadharcardfront && data.aadharcardfront.reviewimg
        ? saveImage(data.aadharcardfront, req)
        : data.aadharcardfront || null;

    let imageuploadlaotwo =
      data.aadharcardback && data.aadharcardback.reviewimg
        ? saveImage(data.aadharcardback, req)
        : data.aadharcardback || null;

    let imageuploadlaothree =
      data.dlfront && data.dlfront.reviewimg
        ? saveImage(data.dlfront, req)
        : data.dlfront || null;

    let imageuploadlaofour =
      data.dlback && data.dlback.reviewimg
        ? saveImage(data.dlback, req)
        : data.dlback || null;

    let imageuploadlaofive =
      data.upiscanner && data.upiscanner.reviewimg
        ? saveImage(data.upiscanner, req)
        : data.upiscanner || null;

    // Call model to update driver info
    appmdl.adddrivereditMdl(
      data,
      imageuploadlao,
      imageuploadlaotwo,
      imageuploadlaothree,
      imageuploadlaofour,
      imageuploadlaofive,
      function (err, results) {
        if (err) {
          console.error("DB Error:", err);
          return res.status(500).send({ status: 500, message: "Server Error" });
        }
        return res.send({ status: 200, data: results });
      }
    );
  } catch (error) {
    console.error("Unexpected Error:", error);
    res.status(500).send({ status: 500, message: "Internal Server Error" });
  }
};

// Helper function to save base64 image and return public URL
function saveImage(fileObj, req) {
  const image_url = fileObj.reviewimg;
  const imgTypeRaw = fileObj.imgtype.toLowerCase();
  const filetype =
    imgTypeRaw === "jfif" || imgTypeRaw === "jpg" ? "jpeg" : imgTypeRaw;
  const base64Data = image_url.split(",")[1];

  const datetimestamp = Date.now();
  const random_number = Math.floor(100000 + Math.random() * 900000);
  const unicnumber = `${random_number}${datetimestamp}`;
  const filename = `${unicnumber}.${filetype}`;
  const filepath = `${IMAGE_UPLOAD_DIR}/${filename}`;

  // Write file synchronously to avoid race conditions in this example
  try {
    fs.writeFileSync(filepath, base64Data, "base64");
    //console.log()`Image saved: ${filename}`);
  } catch (err) {
    console.error("Error saving image:", err);
  }

  return `${getImageBaseUrl(req)}/${filename}`;
}

exports.edithelperregisterCtrl = function (req, res) {
  //   const { encryptedPayload, signature } = req.body;

  //   validateSignature(encryptedPayload, signature);
  //   const payload = decryptPayload(encryptedPayload);
  const data = req.body;

  const processImage = (imgData) => {
    if (!imgData || !imgData.reviewimg) return null;

    if (imgData.reviewimg.startsWith("data")) {
      const base64 = imgData.reviewimg;
      const filetype =
        imgData.imgtype === "jfif" || imgData.imgtype === "jpg"
          ? "jpeg"
          : imgData.imgtype;
      const base64Content = base64.split(",")[1];
      const filename = `${Math.floor(
        100000 + Math.random() * 900000
      )}${Date.now()}.${filetype}`;
      const filepath = `${IMAGE_UPLOAD_DIR}/${filename}`;
      const fullurl = `${getImageBaseUrl(req)}/${filename}`;

      fs.writeFile(filepath, base64Content, "base64", (err) => {
        if (err) {
          console.error(`Error saving image ${filename}:`, err);
        }
      });

      return fullurl;
    } else {
      return imgData.reviewimg;
    }
  };

  const adharFrontImage = processImage(data.adharcardfront);
  const adharBackImage = processImage(data.adharcardback);
  const upiScannerImage = processImage(data.upiscanner);

  appmdl.edithelperregisterMdl(
    data,
    adharFrontImage,
    adharBackImage,
    upiScannerImage,
    function (err, results) {
      if (err) {
        return res.status(500).send({ status: 500 });
      }
      res.send({ status: 200, data: results });
    }
  );
};

// Util to check if string is base64 image
function isBase64Image(str) {
  return typeof str === "string" && str.startsWith("data:image/");
}

exports.addstaffeditCtrl = function (req, res) {
  try {
    // const { encryptedPayload, signature } = req.body;

    // // Security: Validate + Decrypt
    // validateSignature(encryptedPayload, signature);
    // const payload = decryptPayload(encryptedPayload);
    const data = req.body;

    // Default image URLs — either existing or to be updated
    let imageuploadlao = data.aadhaarCardFront?.reviewimg || null; // Aadhaar Front
    let imageuploadlaotwo = data.aadhaarCardBack?.reviewimg || null; // Aadhaar Back
    let imageuploadlaothree = data.upiScanner?.reviewimg || null; // UPI Scanner

    // Aadhaar Front
    if (
      data.aadhaarCardFront &&
      isBase64Image(data.aadhaarCardFront.reviewimg)
    ) {
      const [meta, base64Data] = data.aadhaarCardFront.reviewimg.split(",");
      const filetype =
        data.aadhaarCardFront.imgtype === "jfif" ||
          data.aadhaarCardFront.imgtype === "jpg"
          ? "jpeg"
          : data.aadhaarCardFront.imgtype;
      const filename = `${Math.floor(
        100000 + Math.random() * 900000
      )}${Date.now()}.${filetype}`;
      const filepath = `${IMAGE_UPLOAD_DIR}/${filename}`;
      fs.writeFile(filepath, base64Data, "base64", function (err) {
        if (err) console.error("Error saving Aadhaar Front image:", err);
      });
      imageuploadlao = `${getImageBaseUrl(req)}/${filename}`;
    }

    // Aadhaar Back
    if (data.aadhaarCardBack && isBase64Image(data.aadhaarCardBack.reviewimg)) {
      const [meta, base64Data] = data.aadhaarCardBack.reviewimg.split(",");
      const filetype =
        data.aadhaarCardBack.imgtype === "jfif" ||
          data.aadhaarCardBack.imgtype === "jpg"
          ? "jpeg"
          : data.aadhaarCardBack.imgtype;
      const filename = `${Math.floor(
        100000 + Math.random() * 900000
      )}${Date.now()}.${filetype}`;
      const filepath = `${IMAGE_UPLOAD_DIR}/${filename}`;
      fs.writeFile(filepath, base64Data, "base64", function (err) {
        if (err) console.error("Error saving Aadhaar Back image:", err);
      });
      imageuploadlaotwo = `${getImageBaseUrl(req)}/${filename}`;
    }

    // UPI Scanner
    if (data.upiScanner && isBase64Image(data.upiScanner.reviewimg)) {
      const [meta, base64Data] = data.upiScanner.reviewimg.split(",");
      const filetype =
        data.upiScanner.imgtype === "jfif" || data.upiScanner.imgtype === "jpg"
          ? "jpeg"
          : data.upiScanner.imgtype;
      const filename = `${Math.floor(
        100000 + Math.random() * 900000
      )}${Date.now()}.${filetype}`;
      const filepath = `${IMAGE_UPLOAD_DIR}/${filename}`;
      fs.writeFile(filepath, base64Data, "base64", function (err) {
        if (err) console.error("Error saving UPI Scanner image:", err);
      });
      imageuploadlaothree = `${getImageBaseUrl(req)}/${filename}`;
    }

    // Call model to update DB
    appmdl.addstaffeditMdl(
      data,
      imageuploadlao,
      imageuploadlaotwo,
      imageuploadlaothree,
      function (err, results) {
        if (err) {
          console.error("DB Error:", err);
          return res.status(500).send({ status: 500, error: "Server Error" });
        }
        res.send({ status: 200, data: results });
      }
    );
  } catch (e) {
    console.error("Unexpected Error in addstaffeditCtrl:", e);
    res.status(500).send({ status: 500, error: "Unexpected Error" });
  }
};

exports.AddledgersingleinbalancesheetCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatechecksubchildtwomainmastermdlbalancesheet(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      if (results.length == 0) {
        appmdl.AddledgersingleinbalancesheetMdl(data, function (err, results) {
          if (err) {
            res.send({ status: 500, msg: "Server Error" });
            return;
          }
          res.send({ status: 200, data: results });
        });
      } else {
        res.send({ status: 250, message: "This Ledger Name Already Existed" });
      }
    }
  );
};
exports.equilitiessingleinbalancesheetCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatechecksubchildtwomainmastermdlequlilties(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      if (results.length == 0) {
        appmdl.equilitiessingleinbalancesheetMdl(data, function (err, results) {
          if (err) {
            res.send({ status: 500, msg: "Server Error" });
            return;
          }
          res.send({ status: 200, data: results });
        });
      } else {
        res.send({ status: 250, message: "This Ledger Name Already Existed" });
      }
    }
  );
};

exports.AddledgersingleinprofitandlossCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatechecksubchildtwomainmastermdlprofitandloss(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      if (results.length == 0) {
        appmdl.AddledgersingleinprofitandlossMdl(data, function (err, results) {
          if (err) {
            res.send({ status: 500, msg: "Server Error" });
            return;
          }
          res.send({ status: 200, data: results });
        });
      } else {
        res.send({ status: 250, message: "This Ledger Name Already Existed" });
      }
    }
  );
};
exports.incomesingleinprofitandlossCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  validateSignature(encryptedPayload, signature);

  const payload = decryptPayload(encryptedPayload);
  var data = payload;
  appmdl.Duplicatechecksubchildtwomainmastermdlexpenses(
    data,
    function (err, results) {
      if (err) {
        res.send({ status: 500, data: results });
        return;
      }
      if (results.length == 0) {
        appmdl.incomesingleinprofitandlossMdl(data, function (err, results) {
          if (err) {
            res.send({ status: 500, msg: "Server Error" });
            return;
          }
          res.send({ status: 200, data: results });
        });
      } else {
        res.send({ status: 250, message: "This Ledger Name Already Existed" });
      }
    }
  );
};

exports.editfueltargetCtrl = function (req, res) {
  var data = req.body;
  appmdl.editfueltargetMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addmastergroupdataCtrl = function (req, res) {
  var data = req.body;
  // console.log(data,3679)
  appmdl.addmastergroupdataMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send({ status: 500, msg: err });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addsubgroupdataCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.addsubgroupdataMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send({ status: 500, msg: err });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addchilddataCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.addchilddataMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send({ status: 500, msg: err });
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addInfiniteGroupCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.addInfiniteGroupMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updateGroupNameCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.updateGroupNameMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.deleteGroupCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.deleteGroupMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updateLedgerNameCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.updateLedgerNameMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.moveLedgerCtrl = function (req, res) {
  var data = req.body;
  appmdl.moveLedgerMdl(data, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};

exports.deleteLedgerCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.deleteLedgerMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.updateGroupFlagsCtrl = function (req, res) {
  var data = req.body;
  appmdl.updateGroupFlagsMdl(data, function (err, results) {
    if (err) { res.send({ status: 500, msg: err }); return; }
    res.send({ status: 200, data: results });
  });
};

exports.getRefDetailsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getRefDetailsMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addledgerdataCtrl = function (req, res) {
  var data = req.body;
  // console.log(data, 3679)
  appmdl.addledgerdataMdl(data, function (err, results) {
    if (err) {
      //console.log()"err " + err);
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
    // if (data.parent_level == 2 || data.parent_level == 1) {
    //   appmdl.updateledgerflagMdl2(data, function (err, results) {
    //     if (err) {
    //       console.log(err)
    //       res.send(500, "Server Error");
    //       return;
    //     }
    //     res.send({ "status": 200, "data": results });
    //   });
    // }
    // else if (data.parent_level == 3) {
    //   appmdl.updateledgerflagMdl(data, function (err, results) {
    //     if (err) {
    //       console.log(err)
    //       res.send(500, "Server Error");
    //       return;
    //     }
    //     res.send({ "status": 200, "data": results });
    //   });
    // }
    // else {
    //   appmdl.updateledgerflagMdl1(data, function (err, results) {
    //     if (err) {
    //       console.log(err)
    //       res.send(500, "Server Error");
    //       return;
    //     }
    //     res.send({ "status": 200, "data": results });
    //   });
    // }
  });
};

exports.getalldrivers = function (req, res) {
  appmdl.getalldrivers(function (err, results) {
    if (err) {
      console.error("Error in getalldrivers controller:", err);
      res.status(500).send("Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettriplogscountCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettriplogscountMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettripupdatedmodaldataCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettripupdatedmodaldataMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettripupdatedlogsCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettripupdatedlogsMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.gettripdeletedlogsCtrl = function (req, res) {
  var data = req.body;
  appmdl.gettripdeletedlogsMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// admin approval

exports.getadminstatuscountCtrl = function (req, res) {
  var data = req.body;
  appmdl.getadminstatuscountMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getadminapprovedCtrl = function (req, res) {
  var data = req.body;
  appmdl.getadminapprovedMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getadminrejectedCtrl = function (req, res) {
  var data = req.body;
  appmdl.getadminrejectedMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getBusLastTripCtrl = function (req, res) {
  var data = req.body;
  appmdl.getBusLastTripMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
exports.getpdfpatchdata1Ctrl = function (req, res) {
  var data = req.body;
  appmdl.getpdfpatchdata1Mdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getbetadataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getbetadataMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};
//payables ctrls---------------

// Refuses a voucher that would pay a row already marked as Already Paid.
function alreadyPaidGuard(res, selected, held, next) {
  require('../utils/alreadyPaid').overpaidRow(sqldb, selected, held).then(
    ref => ref
      ? res.send({ status: 409, message: `${ref} was marked as already paid. Refresh and try again.` })
      : next(),
    err => {
      console.error('[already paid] voucher check:', err.message);
      res.status(500).json({ status: 500, message: 'Server Error' });
    });
}

exports.submitpayablesvoucherentryCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  const data = decryptPayload(encryptedPayload);

  alreadyPaidGuard(res, data.selectedledgerdata, null, function () {
  appmdl.todayVoucherCountMdl(async function (err, cresults1) {
    if (err) {
      //console.log()"err " + err);
      res.status(500).send("Server Error");
      return;
    }
    const todayCount = cresults1[0] ? cresults1[0].cnt * 1 : 0;
    const c_number = `V${moment().format('YYMMDD')}${String(todayCount + 1).padStart(3, '0')}`;
    const c_id = todayCount + 1;
    console.log(c_id,c_number,11111111)
    // Step 1: Insert into main table
    appmdl.payablessubmitvoucherentrymaindata(
      c_number,
      c_id,
      data,
      function (err, results) {
        if (err) {
          console.error("Main insert failed:", err);
          return res
            .status(500)
            .json({ status: false, message: "Failed to insert main data" });
        }
        var p_id = results.insertId;
        // Step 2: Insert into sub table
        //for adding credit rows of data
        appmdl.payablessubmitvoucherentrysubtable(
          c_number,
          c_id,
          data,
          p_id,
          function (err, results) {
            if (err) {
              console.error("Sub insert failed:", err);
              return res
                .status(500)
                .json({ status: false, message: "Failed to insert sub data" });
            }
            //for adding debit rows of data
            appmdl.payablessubmitvoucherentrysubtableseconddata(
              c_number,
              c_id,
              data,
              p_id,
              function (err, results) {
                if (err) {
                  console.error("Sub insert failed:", err);
                  return res
                    .status(500)
                    .json({
                      status: false,
                      message: "Failed to insert sub data",
                    });
                }
                appmdl.payablesledgerupdate(data, c_number,
                  function (err, results) {
                    if (err) {
                      console.error("ledger update insert failed:", err);
                      return res
                        .status(500)
                        .json({
                          status: false,
                          message: "Failed to update ledger",
                        });
                    }

                    const historyEntries = (data.selectedledgerdata || []).map(r => ({
                      source_table: r.source_table, source_id: r.id, c_number,
                      payment: r.payment, balance_after: r.balance, action: 'settled',
                      actor_id: data.user_id, actor_name: data.named,
                    }));
                    appmdl.insertPayablesPaymentHistoryMdl(historyEntries, function () {});

                    res.send({ status: 200, data: results });
                  });
              });
          });
      });
  });
  });
};

// Edits an existing payables voucher in place — same soft-versioning pattern
// as updatevoucherentryCtrl (old mainvoucher_t/mainvoucher_subt rows marked
// d_in=2, a fresh row inserted under the SAME c_number) instead of
// submitpayablesvoucherentryCtrl's always-new-c_number insert, which was
// creating a duplicate voucher on every edit. Also re-settles the (possibly
// changed) selected transactions and writes a voucher_audit 'edited' entry
// so the edit shows up in the same history trail as ordinary voucher edits.
exports.updatepayablesvoucherentryCtrl = function (req, res) {
  try {
    const { encryptedPayload, signature } = req.body;
    const data = decryptPayload(encryptedPayload);
    const c_number = data.c_number;
    if (!c_number) {
      return res.status(400).json({ status: 400, message: 'Missing c_number' });
    }
    const c_id = parseInt((c_number || '').replace(/\D/g, '')) || 0;
    // updatesubmitvoucherentrymaindata/updatesubmitvoucherentrysubtable(seconddata)
    // all read c_id/c_number/is_payable off `data` directly (the c_number/c_id
    // function params are unused) — without these, c_id comes through NULL
    // (insert fails) and is_payable comes through 0 (voucher silently loses
    // its Payable classification on every edit).
    data.c_id = c_id;
    data.c_number = c_number;
    data.is_payable = 1;

    guardApprovedVoucher(req.auth && req.auth.usid, c_number, function (denied) {
    if (denied) return res.status(denied.code).json({ status: denied.code, message: denied.message });
    appmdl.getpayablessettledrowsMdl({ c_number }, function (heldErr, held) {
    if (heldErr) return res.status(500).json({ status: 500, message: 'Server Error' });
    alreadyPaidGuard(res, data.selectedledgerdata, held, function () {
    appmdl.deletevouchertypebill(data, function (err) {
      if (err) {
        console.error('[updatepayablesvoucherentry] deletevouchertypebill failed:', err);
        return res.status(500).json({ status: 500, message: err.message || 'Delete step failed' });
      }
      appmdl.unsettlePayablesRowsMdl(c_number, data.user_id, data.named, function (err) {
        if (err) {
          console.error('[updatepayablesvoucherentry] unsettlePayablesRowsMdl failed:', err);
          return res.status(500).json({ status: 500, message: err.message || 'Unsettle step failed' });
        }
        appmdl.updatesubmitvoucherentrymaindata(c_number, c_id, data, function (err, results) {
          if (err) {
            console.error('[updatepayablesvoucherentry] main insert failed:', err);
            return res.status(500).json({ status: 500, message: err.message || 'Main insert failed' });
          }
          var p_id = results.insertId;
          appmdl.updatesubmitvoucherentrysubtable(c_number, c_id, data, p_id, function (err) {
            if (err) {
              console.error('[updatepayablesvoucherentry] sub table failed:', err);
              return res.status(500).json({ status: 500, message: err.message || 'Sub table insert failed' });
            }
            appmdl.updatesubmitvoucherentrysubtableseconddata(c_number, c_id, data, p_id, function (err) {
              if (err) {
                console.error('[updatepayablesvoucherentry] sub table 2 failed:', err);
                return res.status(500).json({ status: 500, message: err.message || 'Sub table 2 insert failed' });
              }
              appmdl.payablesledgerupdate(data, c_number, function (err, results) {
                if (err) {
                  console.error('[updatepayablesvoucherentry] ledger update failed:', err);
                  return res.status(500).json({ status: 500, message: err.message || 'Failed to update ledger' });
                }
                const historyEntries = (data.selectedledgerdata || []).map(r => ({
                  source_table: r.source_table, source_id: r.id, c_number,
                  payment: r.payment, balance_after: r.balance, action: 'settled',
                  actor_id: data.user_id, actor_name: data.named,
                }));
                appmdl.insertPayablesPaymentHistoryMdl(historyEntries, function () {});

                const changesNote = data.changes_note || `Payables voucher updated by ${data.named || ''}`;
                appmdl.insertVoucherAuditMdl({
                  c_number, action: 'edited',
                  action_by_id: data.user_id || '', action_by_name: data.named || '',
                  changes_note: changesNote
                }, function () {});
                res.send({ status: 200, data: results });
              });
            });
          });
        });
      });
    });
    });
    });
    });
  } catch (e) {
    console.error('[updatepayablesvoucherentry] exception:', e.message);
    res.status(500).json({ status: 500, message: e.message });
  }
};

exports.getpayablessettledrowsCtrl = function (req, res) {
  var data = req.body;
  appmdl.getpayablessettledrowsMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

const alreadyPaid = require('../utils/alreadyPaid');
const alreadyPaidReply = (res, work, done) => work.then(
  out => res.send({ status: 200, ...done(out) }),
  err => {
    if (!err.refuse) console.error('[already paid]', err.message);
    res.send({ status: err.refuse ? 409 : 500, message: err.refuse ? err.message : 'Server Error' });
  });
exports.markPayablesAlreadyPaidCtrl = (req, res) => alreadyPaidReply(res, alreadyPaid.mark(sqldb, req.auth, req.body || {}),
  out => ({ data: out, message: `${out.count} transaction${out.count === 1 ? '' : 's'} marked as already paid` }));
exports.undoPayablesAlreadyPaidCtrl = (req, res) => alreadyPaidReply(res, alreadyPaid.undo(sqldb, req.auth, req.body || {}),
  () => ({ message: 'Undone. The amount is due again' }));
exports.getPayablesAlreadyPaidCtrl = (req, res) => alreadyPaidReply(res, alreadyPaid.list(sqldb, (req.body || {}).ledger_id), out => ({ data: out }));

exports.getPayablesPaymentHistoryCtrl = function (req, res) {
  var data = req.body;
  if (!data.source_table || !data.source_id) {
    return res.status(400).json({ status: 400, message: 'Missing source_table or source_id' });
  }
  appmdl.getPayablesPaymentHistoryMdl(data.source_table, data.source_id, function (err, results) {
    if (err) {
      return res.status(500).json({ status: 500, message: 'DB error' });
    }
    res.send({ status: 200, data: results });
  });
};

exports.getvouchersearchdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getvouchersearchdataMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getvoucherapproveddataCtrl= function (req, res) {
  appmdl.getvoucherapproveddataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};


// Garage  Modules Controllers ------------------------------------------------------------------------------------------------------------------------


exports.getrepairentryCtrl = function (req, res) {
  var data = req.body;
  appmdl.getrepairentryMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.postrepairentryCtrl = function (req, res) {
  var data = req.body;
  appmdl.postrepairentryMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getstaffdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getstaffdataMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getallrepairCategoryCtrl = function (req, res) {
  var data = req.body;
  appmdl.getallrepairCategoryMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addrepaircategoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.addrepaircategoryMdl); };
exports.editrepaircategoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.editrepaircategoryMdl); };
exports.deleterepaircategoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleterepaircategoryMdl); };

exports.getallrepairpartsCtrl = function (req, res) {
  var data = req.body;
  // console.log(data)
  appmdl.getallrepairpartsMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.addrepairpartsCtrl = function (req, res) { decryptedBody(req, res, appmdl.addrepairpaMdl); };
exports.editrepairpartsCtrl = function (req, res) { decryptedBody(req, res, appmdl.editrepairpartsMdl); };
exports.deleterepairpartsCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleterepairpartsMdl); };
exports.editPartPriceCtrl = function (req, res) { decryptedBody(req, res, appmdl.editPartPriceMdl); };
exports.getPartPriceHistoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.getPartPriceHistoryMdl); };

exports.addrepairentryCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }

  const jobRows = (data.job_rows || []).filter(function(r) { return r.category; });
  if (!jobRows.length) {
    return res.send({ status: 400, msg: 'No category provided' });
  }

  appmdl.todayJobCountMdl(function (err, cresults1) {
    if (err) { res.status(500).send("Server Error"); return; }
    const todayCount = cresults1[0] ? cresults1[0].cnt * 1 : 0;

    const createdJobs = [];
    let idx = 0;

    function insertNext() {
      if (idx >= jobRows.length) {
        return res.send({ status: 200, data: createdJobs });
      }
      const row = jobRows[idx];
      const seqNum = todayCount + idx + 1;
      const c_number = `J${moment().format('YYMMDD')}${String(seqNum).padStart(3, '0')}`;
      const c_id = seqNum;
      const rowData = Object.assign({}, data, { job_rows: [row] });

      appmdl.addrepairentryMdl(c_id, c_number, rowData, function (err2, result2) {
        if (err2) {
          console.log(err2);
          return res.send({ status: 500, data: null });
        }
        createdJobs.push({ job_card_number: c_number, id: result2.insertId });
        idx++;
        insertNext();
      });
    }

    insertNext();
  });
};

exports.editrepairentryCtrl = function (req, res) {
  var data = req.body;
  appmdl.editrepairentryMdl(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};




exports.getpartsentryCtrl = function (req, res) {
  var data = req.body;
  appmdl.getpartsentryMdl(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, data: results });
      return;
    }
    res.send({ status: 200, data: results });
  });
};




exports.getJobCategoriesCtrl = function (req, res) { decryptedBody(req, res, appmdl.getJobCategoriesMdl); };
exports.editJobCtrl = function (req, res) { decryptedBody(req, res, appmdl.editJobMdl); };

exports.submitrepairtrackingCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }
  require('../utils/tripActionActor').tripActionData(require('../config/dbconnect'), req.auth, data, function (actorError, recorded) {
      if (actorError) return res.status(500).send({ status: 500, message: 'Could not record action details' });
      data = recorded;

  if (data.quick_complete) {
    appmdl.quickCompleteJobMdl(data, function (err) {
      if (err) { console.log(err); return res.send({ status: 500 }); }
      res.send({ status: 200, voucher_numbers: [] });
    });
    return;
  }

  var blocks = data.voucher_blocks || [];
  var targetState = (data.target_state || 'CLOSED').toUpperCase();
  // The job's lines are booked when it is approved. Completing only books
  // them for a job that has none yet (and no old voucher), BEFORE closing it.
  var ledgerFirst = function (then) {
    if (targetState !== 'CLOSED' || blocks.length === 0) return then();
    appmdl.jobSheetRowsMdl(data.job_card_number, function (fErr, rows) {
      if (fErr) return res.send({ status: 500, msg: 'Could not check the job\'s ledger entries' });
      if (rows && rows.length) return then();
      appmdl.postJobLedgerMdl(data, function (err2) {
        if (err2) { console.log(err2); return res.send({ status: 500, msg: (err2.userMessage || ('Ledger entries could not be saved: ' + (err2.sqlMessage || err2.message))) + ' The job was not completed.' }); }
        then();
      });
    });
  };
  ledgerFirst(function () {
    appmdl.submitrepairtrackingMdl(data, function (err) {
      if (err) { console.log(err); return res.send({ status: 500, msg: 'Job could not be completed' }); }
      res.send({ status: 200, voucher_numbers: [] });
    });
  });
  });
};



exports.getScheduledJobsCtrl = function (req, res) {
  var data = {};
  appmdl.getScheduledJobsMdl(data, function (err, results) {
    if (err) { console.log(err); return res.send({ status: 500, data: [] }); }
    res.send({ status: 200, data: results });
  });
};

exports.getRepeatJobsCtrl = function (req, res) {
  appmdl.getRepeatJobsMdl({}, function (err, results) {
    if (err) { console.log('[getRepeatJobs] error:', err); return res.send({ status: 500, data: [] }); }
    res.send({ status: 200, data: results });
  });
};

exports.updateJobVoucherCtrl = function (req, res) {
  try {
    var data = decryptPayload(req.body.encryptedPayload);
    appmdl.updateJobVoucherMdl(data, function (err) {
      if (err) { console.error('[updateJobVoucher] error:', err); return res.status(500).json({ status: 500 }); }
      res.send({ status: 200 });
    });
  } catch (e) {
    res.status(500).json({ status: 500, message: e.message });
  }
};

exports.changeJobSatusCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }
  const stage = String(data.state || '').toUpperCase();
  const subs = stage === 'APPROVED' || stage === 'REJECTED' ? [200]
    : stage === 'CLOSED' || stage === 'COMPLETED' ? [201] : [63];
  const rule = { subs, ...(subs[0] !== 63 ? { adminFallback: [63] } : {}) };
  // Marking a job Finished is the technician's step: the same Repair Tracking
  // Edit right that shows the "Mark as Finished" button. Approve/Close keep
  // requiring the Approve grant.
  const action = stage === 'FINISHED' ? 'edit' : 'approve';
  require('../utils/permissions').requirePermission(rule, action)(req, res, () => {
    require('../utils/tripActionActor').tripActionData(require('../config/dbconnect'), req.auth, data, function (actorError, recorded) {
      if (actorError) return res.status(500).send({ status: 500, message: 'Could not record action details' });
      data = recorded;
    console.log('[changeJobSatus] id:', data.id, '| state:', data.state);
    // Approval books the job's Debit / Credit lines to the ledgers first (the
    // way trips and fuel are booked - no voucher); if they don't balance or
    // can't be saved the job is not marked approved.
    var postFirst = stage === 'APPROVED'
      ? function (then) {
          appmdl.postJobLedgerMdl(data, function (vErr, posted) {
            if (vErr) {
              console.log('[changeJobSatus] ledger error:', vErr);
              return res.status(400).send({ status: 400, msg: vErr.userMessage || ('Ledger entries could not be saved: ' + (vErr.sqlMessage || vErr.message)) });
            }
            then(posted || {});
          });
        }
      : function (then) { then({}); };
    postFirst(function (posted) {
    appmdl.changeJobSatusMdl(data, function (err, results) {
      if (err) {
        console.log('[changeJobSatus] DB error:', err);
        res.send({ status: 500, data: results });
        return;
      }
      console.log('[changeJobSatus] affectedRows:', results && results.affectedRows);
      res.send({ status: 200, data: results, ledger_lines: posted.posted || 0 });
    });
    });
    });
  });
};

exports.getJobStageDataCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }
  console.log('[getJobStageData] job id:', data.id);
  appmdl.getJobStageDataMdl(data, function (err, result) {
    if (err) { console.log('[getJobStageData] error:', err); return res.send({ status: 500 }); }
    console.log('[getJobStageData] parts found:', result.parts.length, '| ledgers found:', result.ledgers.length);
    res.send({ status: 200, parts: result.parts, ledgers: result.ledgers });
  });
};

exports.checkJobPermissionCtrl = function (req, res) {
  const data = { user_id: req.auth.usid };
  appmdl.checkJobPermissionMdl(data, function (err, results) {
    if (err) { console.log(err); res.send({ status: 500 }); return; }
    var row = (results && results[0]) || { can_approve: 0, can_complete: 0 };
    res.send({ status: 200, can_approve: row.can_approve ? 1 : 0, can_complete: row.can_complete ? 1 : 0 });
  });
};

exports.jobWorkflowActionCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }
  const approval = data.action === 'approve' || data.action === 'reject';
  const rule = approval ? { subs: [200], adminFallback: [63] } : { subs: [63] };
  require('../utils/permissions').requirePermission(rule, 'approve')(req, res, () => {
    require('../utils/tripActionActor').tripActionData(require('../config/dbconnect'), req.auth, data, function (actorError, recorded) {
      if (actorError) return res.status(500).send({ status: 500, message: 'Could not record action details' });
      data = recorded;
    appmdl.jobWorkflowActionMdl(data, function (err, results) {
      if (err) { console.log(err); res.send({ status: 500 }); return; }
      res.send({ status: 200, data: results });
    });
    });
  });
};

exports.getJobApprovalHistoryCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }
  appmdl.getJobApprovalHistoryMdl(data, function (err, results) {
    if (err) { console.log(err); res.send({ status: 500 }); return; }
    res.send({ status: 200, data: results });
  });
};

exports.getJobFullHistoryCtrl = function (req, res) {
  var data;
  try { data = decryptPayload(req.body.encryptedPayload); } catch (e) { data = req.body; }
  appmdl.getJobFullHistoryMdl(data, function (err, result) {
    if (err) { console.log('[getJobFullHistory] error:', err); res.send({ status: 500 }); return; }
    res.send({ status: 200, job: result.job, stages: result.stages, parts: result.parts, ledgers: result.ledgers });
  });
};

// Garage Extension Controllers: Service Reminders, Tyre Management, Battery Management -------------------------------------------------------------------

function decryptedBody(req, res, modelFn) {
  const { encryptedPayload, signature } = req.body;
  try {
    validateSignature(encryptedPayload, signature);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid request signature" });
    return;
  }
  let data;
  try {
    data = decryptPayload(encryptedPayload);
  } catch (e) {
    res.send({ status: 400, msg: "Invalid payload" });
    return;
  }
  modelFn(data, function (err, results) {
    if (err) {
      console.log(err);
      res.send({ status: 500, data: results, msg: err.userMessage });
      return;
    }
    res.send({ status: 200, data: results });
  });
}

// ── Service Reminders ───────────────────────────────────────────────────────

// Generates `count` sequential "S<YYMMDD><3-digit seq>" reference numbers,
// mirroring the J/V numbering scheme used for job cards & vouchers.
function genReminderRefNumbers(count, callback) {
  appmdl.todayReminderCountMdl(function (err, cresults) {
    if (err) { callback(err); return; }
    var todayCount = cresults[0] ? cresults[0].cnt * 1 : 0;
    var datePart = moment().format('YYMMDD');
    var refs = [];
    for (var i = 0; i < count; i++) {
      refs.push('S' + datePart + String(todayCount + i + 1).padStart(3, '0'));
    }
    callback(null, refs);
  });
}

exports.getServiceRemindersCtrl = function (req, res) {
  appmdl.getServiceRemindersMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addServiceReminderCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try { validateSignature(encryptedPayload, signature); } catch (e) {
    return res.send({ status: 400, msg: "Invalid request signature" });
  }
  let data;
  try { data = decryptPayload(encryptedPayload); } catch (e) {
    return res.send({ status: 400, msg: "Invalid payload" });
  }
  genReminderRefNumbers(1, function (err, refs) {
    if (err) { res.send({ status: 500, data: null }); return; }
    appmdl.addServiceReminderMdl(Object.assign({}, data, { ref_number: refs[0] }), function (err2, results) {
      if (err2) { console.log(err2); res.send({ status: 500, data: results }); return; }
      res.send({ status: 200, data: results, ref_number: refs[0] });
    });
  });
};

// Creates one reminder per row in `reminders`, with race-free sequential ref
// numbers computed from a single count query (same pattern as addrepairentryCtrl).
exports.addServiceRemindersBulkCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try { validateSignature(encryptedPayload, signature); } catch (e) {
    return res.send({ status: 400, msg: "Invalid request signature" });
  }
  let data;
  try { data = decryptPayload(encryptedPayload); } catch (e) {
    return res.send({ status: 400, msg: "Invalid payload" });
  }

  const rows = data.reminders || [];
  if (!rows.length) return res.send({ status: 400, msg: 'No reminders provided' });

  genReminderRefNumbers(rows.length, function (err, refs) {
    if (err) { res.send({ status: 500, data: null }); return; }

    const created = [];
    let idx = 0;

    function insertNext() {
      if (idx >= rows.length) {
        return res.send({ status: 200, data: created });
      }
      const row = rows[idx];
      appmdl.addServiceReminderMdl(Object.assign({}, row, {
        ref_number: refs[idx],
        user_id: data.user_id,
        usr_nm: data.usr_nm,
      }), function (err2, result2) {
        if (err2) { console.log(err2); return res.send({ status: 500, data: null }); }
        created.push({ ref_number: refs[idx], id: result2.insertId });
        idx++;
        insertNext();
      });
    }
    insertNext();
  });
};

exports.editServiceReminderCtrl = function (req, res) { decryptedBody(req, res, appmdl.editServiceReminderMdl); };

const REPEAT_UNIT_TO_MOMENT = { Days: 'days', Weeks: 'weeks', Months: 'months', Years: 'years' };

exports.completeServiceReminderCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try { validateSignature(encryptedPayload, signature); } catch (e) {
    return res.send({ status: 400, msg: "Invalid request signature" });
  }
  let data;
  try { data = decryptPayload(encryptedPayload); } catch (e) {
    return res.send({ status: 400, msg: "Invalid payload" });
  }

  appmdl.getServiceReminderByIdMdl(data.id, function (err, rows) {
    if (err) { res.send({ status: 500, data: null }); return; }
    var reminder = rows && rows[0];

    appmdl.completeServiceReminderMdl(data, function (err2, results) {
      if (err2) { res.send({ status: 500, data: results }); return; }

      if (reminder && reminder.is_repeating) {
        var unit = REPEAT_UNIT_TO_MOMENT[reminder.repeat_unit] || 'months';
        var nextDue = moment(data.last_done_date || new Date()).add(reminder.repeat_interval || 1, unit).format('YYYY-MM-DD');
        genReminderRefNumbers(1, function (refErr, refs) {
          appmdl.addServiceReminderMdl({
            ref_number: refErr ? null : refs[0],
            vehicle_number: reminder.vehicle_number,
            reminder_type: reminder.reminder_type,
            due_date: nextDue,
            due_odometer: null,
            remarks: reminder.remarks,
            is_repeating: 1,
            repeat_interval: reminder.repeat_interval,
            repeat_unit: reminder.repeat_unit,
            user_id: reminder.created_by_id,
            usr_nm: reminder.created_by_name,
          }, function () {
            res.send({ status: 200, data: results });
          });
        });
      } else {
        res.send({ status: 200, data: results });
      }
    });
  });
};

exports.deleteServiceReminderCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteServiceReminderMdl); };
exports.linkJobCardToReminderCtrl = function (req, res) { decryptedBody(req, res, appmdl.linkJobCardToReminderMdl); };

// ── Tyre Inventory ───────────────────────────────────────────────────────────
exports.getTyreInventoryCtrl = function (req, res) {
  appmdl.getTyreInventoryMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyreInventoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyreInventoryMdl); };
exports.editTyreInventoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.editTyreInventoryMdl); };
exports.deleteTyreInventoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyreInventoryMdl); };
exports.sellTyresCtrl = function (req, res) { decryptedBody(req, res, appmdl.sellTyresMdl); };

// ── Tyre Position ────────────────────────────────────────────────────────────
exports.getTyrePositionsCtrl = function (req, res) {
  appmdl.getTyrePositionsMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.assignTyrePositionCtrl = function (req, res) { decryptedBody(req, res, appmdl.assignTyrePositionMdl); };
exports.removeTyrePositionCtrl = function (req, res) { decryptedBody(req, res, appmdl.removeTyrePositionMdl); };
exports.moveTyreStockCtrl = function (req, res) { decryptedBody(req, res, appmdl.moveTyreStockMdl); };
exports.getTyrePositionHistoryCtrl = function (req, res) {
  appmdl.getTyrePositionHistoryMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};

// ── Tyre Vendors ─────────────────────────────────────────────────────────────
exports.getTyreVendorsCtrl = function (req, res) {
  appmdl.getTyreVendorsMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyreVendorCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyreVendorMdl); };
exports.editTyreVendorCtrl = function (req, res) { decryptedBody(req, res, appmdl.editTyreVendorMdl); };
exports.deleteTyreVendorCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyreVendorMdl); };

// ── Vendors (Main Masters) ───────────────────────────────────────────────────
exports.getVendorsCtrl = function (req, res) {
  appmdl.getVendorsMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
// A validation failure comes back as status 400 with its message, not a bare 500.
function vendorWrite(modelFn) {
  return function (req, res) {
    decryptedBody(req, { send: function (out) { if (out && out.status === 500 && out.data && out.data.msg) out = { status: 400, msg: out.data.msg }; res.send(out); } }, modelFn);
  };
}
exports.addVendorCtrl = vendorWrite(appmdl.addVendorMdl);
exports.editVendorCtrl = vendorWrite(appmdl.editVendorMdl);
exports.deleteVendorCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteVendorMdl); };

// ── Tyre Sizes ───────────────────────────────────────────────────────────────
exports.getTyreSizesCtrl = function (req, res) {
  appmdl.getTyreSizesMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyreSizeCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyreSizeMdl); };
exports.editTyreSizeCtrl = function (req, res) { decryptedBody(req, res, appmdl.editTyreSizeMdl); };
exports.deleteTyreSizeCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyreSizeMdl); };

// ── Tyre Makes ─────────────────────────────────────────────────────────────
exports.getTyreMakesCtrl = function (req, res) {
  appmdl.getTyreMakesMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyreMakeCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyreMakeMdl); };
exports.editTyreMakeCtrl = function (req, res) { decryptedBody(req, res, appmdl.editTyreMakeMdl); };
exports.deleteTyreMakeCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyreMakeMdl); };

// ── Tyre Retread Entry ───────────────────────────────────────────────────────
exports.getTyreRetreadsCtrl = function (req, res) {
  appmdl.getTyreRetreadsMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyreRetreadCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyreRetreadMdl); };
exports.deleteTyreRetreadCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyreRetreadMdl); };

// ── Tyre Repair ──────────────────────────────────────────────────────────────
exports.getTyreRepairsCtrl = function (req, res) {
  appmdl.getTyreRepairsMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyreRepairCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyreRepairMdl); };
exports.deleteTyreRepairCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyreRepairMdl); };

// ── Battery Management ───────────────────────────────────────────────────────
exports.getBatteriesCtrl = function (req, res) {
  appmdl.getBatteriesMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addBatteryCtrl = function (req, res) { decryptedBody(req, res, appmdl.addBatteryMdl); };
exports.editBatteryCtrl = function (req, res) { decryptedBody(req, res, appmdl.editBatteryMdl); };
exports.deleteBatteryCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteBatteryMdl); };
exports.getBatteryLedgersCtrl = function (req, res) { decryptedBody(req, res, appmdl.getBatteryLedgersMdl); };
exports.getBatteryHistoryCtrl = function (req, res) { decryptedBody(req, res, appmdl.getBatteryHistoryMdl); };

// ── Battery Brands (Main Masters) ───────────────────────────────────────────
exports.getBatteryBrandsCtrl = function (req, res) {
  appmdl.getBatteryBrandsMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addBatteryBrandCtrl = function (req, res) { decryptedBody(req, res, appmdl.addBatteryBrandMdl); };
exports.deleteBatteryBrandCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteBatteryBrandMdl); };

// ── Battery Capacities (Main Masters) ───────────────────────────────────────
exports.getBatteryCapacitiesCtrl = function (req, res) {
  appmdl.getBatteryCapacitiesMdl(function (err, results) {
    if (err) { res.send({ status: 500, data: null }); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addBatteryCapacityCtrl = function (req, res) { decryptedBody(req, res, appmdl.addBatteryCapacityMdl); };
exports.deleteBatteryCapacityCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteBatteryCapacityMdl); };

// ── Garage Type Masters (managed from Main Masters) ──────────────────────────
exports.getServiceReminderTypesCtrl = function (req, res) {
  appmdl.getServiceReminderTypesMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addServiceReminderTypeCtrl = function (req, res) { decryptedBody(req, res, appmdl.addServiceReminderTypeMdl); };
exports.editServiceReminderTypeCtrl = function (req, res) { decryptedBody(req, res, appmdl.editServiceReminderTypeMdl); };
exports.deleteServiceReminderTypeCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteServiceReminderTypeMdl); };

// ── Service Schedules ─────────────────────────────────────────────────────────
exports.getServiceSchedulesCtrl = function (req, res) {
  appmdl.getServiceSchedulesMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addServiceScheduleCtrl = function (req, res) { decryptedBody(req, res, appmdl.addServiceScheduleMdl); };
exports.editServiceScheduleCtrl = function (req, res) { decryptedBody(req, res, appmdl.editServiceScheduleMdl); };
exports.deleteServiceScheduleCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteServiceScheduleMdl); };

// ── Lubricant / Fluid Schedules ───────────────────────────────────────────────
exports.getLubricantSchedulesCtrl = function (req, res) {
  appmdl.getLubricantSchedulesMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addLubricantScheduleCtrl = function (req, res) { decryptedBody(req, res, appmdl.addLubricantScheduleMdl); };
exports.editLubricantScheduleCtrl = function (req, res) { decryptedBody(req, res, appmdl.editLubricantScheduleMdl); };
exports.deleteLubricantScheduleCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteLubricantScheduleMdl); };

exports.getTyrePositionsMasterCtrl = function (req, res) {
  appmdl.getTyrePositionsMasterMdl(req.body, function (err, results) {
    if (err) { res.send(500, "Server Error"); return; }
    res.send({ status: 200, data: results });
  });
};
exports.addTyrePositionMasterCtrl = function (req, res) { decryptedBody(req, res, appmdl.addTyrePositionMasterMdl); };
exports.editTyrePositionMasterCtrl = function (req, res) { decryptedBody(req, res, appmdl.editTyrePositionMasterMdl); };
exports.deleteTyrePositionMasterCtrl = function (req, res) { decryptedBody(req, res, appmdl.deleteTyrePositionMasterMdl); };


exports.getlaundryapproveddataCtrl = function (req, res) {
  appmdl.getlaundryapproveddataMdl(function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

exports.getlaundrysearchdataCtrl = function (req, res) {
  var data = req.body;
  appmdl.getlaundrysearchdataMdl(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};

// exports.addsparetankbusno = function (req, res) {
//   //   var data = req.body;
//   const { encryptedPayload, signature } = req.body;
//   validateSignature(encryptedPayload, signature);
//   const payload = decryptPayload(encryptedPayload);
//   var reqdata = payload;
//   appmdl.addsparetankbusno(reqdata, function (err, results) {
//     if (err) {
//       res.send({ status: 500, data: results });
//       return;
//     }
//     res.send({ status: 200, data: results });
//   });
// };

exports.addsparetankbusno = function (req, res) {
  var data = req.body;
  appmdl.addsparetankbusno(data, function (err, results) {
    if (err) {
      res.send(500, "Server Error");
      return;
    }
    res.send({ status: 200, data: results });
  });
};



// ---------------------------------------------------------------Cron Jobs Code --------------------------------------------

exports.handleRepeatedJobs = async () => {
  console.log("[RepeatJobs] Checking repeat jobs due in next 2 days...");
  try {
    const jobs = await appmdl.getDueRepeatedJobs();
    if (!jobs || jobs.length === 0) {
      console.log("[RepeatJobs] No repeat jobs pending.");
      return { created: 0 };
    }
    console.log(`[RepeatJobs] Found ${jobs.length} job(s) needing a Service Reminder.`);

    const refs = await new Promise((resolve, reject) => {
      genReminderRefNumbers(jobs.length, (err, r) => { if (err) reject(err); else resolve(r); });
    });

    const created = [];
    for (let i = 0; i < jobs.length; i++) {
      try {
        await new Promise((resolve, reject) => {
          appmdl.createReminderFromRepeatedJobMdl({
            ref_number: refs[i],
            vehicle_number: jobs[i].vehicle_number,
            reminder_type: jobs[i].repair_category_name ? `${jobs[i].repair_category_name} - Repeat Service` : 'Repeat Service',
            due_date: jobs[i].next_job_date,
            source_job_card_id: jobs[i].id,
            source_job_card_number: jobs[i].job_card_number,
          }, (err) => { if (err) reject(err); else resolve(); });
        });
        created.push(refs[i]);
        console.log(`[RepeatJobs] Created reminder ${refs[i]} from parent ${jobs[i].job_card_number}`);
      } catch (jobErr) {
        console.log(`[RepeatJobs] Failed to create reminder for ${jobs[i].job_card_number}:`, jobErr.message);
      }
    }
    console.log(`[RepeatJobs] Done. Created ${created.length} new reminder(s).`);
    return { created: created.length, reminders: created };
  } catch (error) {
    console.log("[RepeatJobs] Error:", error.message);
    return { created: 0, error: error.message };
  }
};

exports.triggerRepeatJobsCtrl = async (req, res) => {
  try {
    const result = await exports.handleRepeatedJobs();
    res.send({ status: 200, data: result });
  } catch (e) {
    res.send({ status: 500, msg: e.message });
  }
};

// ── Bulk Upload Controllers ────────────────────────────────────────────────────
exports.bulkUploadBusesCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try {
    validateSignature(encryptedPayload, signature);
    const payload = decryptPayload(encryptedPayload);
    appmdl.bulkUploadBusesMdl(payload.rows, payload.user_id, payload.usr_nm, function (err, result) {
      if (err) return res.send({ status: 500, msg: 'Server Error' });
      res.send({ status: 200, data: result });
    });
  } catch (e) {
    res.send({ status: 400, msg: 'Invalid request' });
  }
};

exports.bulkUploadServiceRoutesCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try {
    validateSignature(encryptedPayload, signature);
    const payload = decryptPayload(encryptedPayload);
    appmdl.bulkUploadServiceRoutesMdl(payload.rows, payload.user_id, payload.usr_nm, function (err, result) {
      if (err) return res.send({ status: 500, msg: 'Server Error' });
      res.send({ status: 200, data: result });
    });
  } catch (e) {
    res.send({ status: 400, msg: 'Invalid request' });
  }
};

exports.bulkUploadStaffCtrl = function (req, res) {
  const { encryptedPayload, signature } = req.body;
  try {
    validateSignature(encryptedPayload, signature);
    const payload = decryptPayload(encryptedPayload);
    appmdl.bulkUploadStaffMdl(payload.type, payload.rows, payload.user_id, payload.usr_nm, function (err, result) {
      if (err) return res.send({ status: 500, msg: 'Server Error' });
      res.send({ status: 200, data: result });
    });
  } catch (e) {
    res.send({ status: 400, msg: 'Invalid request' });
  }
};
