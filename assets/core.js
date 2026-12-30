/* =====================================================================
   Novarea Canteen — CORE LOGIC (pure, dependency-free, fully testable)
   ---------------------------------------------------------------------
   Everything security- or money-sensitive lives here as pure functions so
   it can be unit-tested in isolation (see assets/tests.js). Attached to
   window.CanteenCore in the browser; also exported for Node if ever needed.
   ===================================================================== */
(function (root) {
  'use strict';

  // ---- Enumerations --------------------------------------------------
  var CATEGORY = { AGENT: 'Agent', ANPE: 'ANPE', STAFF: 'Staff', PSIE: 'PSIE' };
  var ACCESS = { AUTO: 'AUTO', ALLOWED: 'ALLOWED', BLOCKED: 'BLOCKED' };
  var STATUS = { ACTIVE: 'Active', INACTIVE: 'Inactive', EXITED: 'Exited' };
  var SCAN_METHOD = { QR: 'QR', MANUAL: 'MANUAL_ID' };
  var MEAL_STATUS = { VALID: 'VALID', CANCELLED: 'CANCELLED', PENDING: 'PENDING' };
  // PENDING: a provider's manual entry that HR has not confirmed yet; it blocks a second meal but is not billed.

  // ---- Eligibility reason codes -> human readable --------------------
  var REASON_TEXT = {
    ELIGIBLE_AGENT: 'Eligible — Agent, active',
    ALLOWED_OVERRIDE: 'Eligible — manually allowed',
    SPECIAL_EVENT: 'Eligible — special meal open to all',
    NOT_AGENT: 'Not eligible — category is not Agent',
    EMPLOYEE_INACTIVE: 'Not eligible — employee is inactive',
    EMPLOYEE_EXITED: 'Not eligible — employee has left the company',
    ACCESS_BLOCKED: 'Not eligible — access manually blocked',
    INVALID_EMPLOYEE_RECORD: 'Not eligible — incomplete employee record'
  };

  function result(eligible, code) {
    return { eligible: eligible, reasonCode: code, reason: REASON_TEXT[code] || code };
  }

  /**
   * Eligibility engine — the single source of truth.
   * emp: { sourceCategory, employmentStatus, accessOverride, valid, archived }
   */
  function computeEligibility(emp) {
    emp = emp || {};
    var cat = (emp.sourceCategory || '').trim();
    var status = (emp.employmentStatus || STATUS.ACTIVE).trim();
    var override = (emp.accessOverride || ACCESS.AUTO).toString().toUpperCase();
    var exited = status === STATUS.EXITED || emp.archived === true;
    var active = status === STATUS.ACTIVE;

    if (emp.valid === false) return result(false, 'INVALID_EMPLOYEE_RECORD');
    if (override === ACCESS.BLOCKED) return result(false, 'ACCESS_BLOCKED');
    if (exited) return result(false, 'EMPLOYEE_EXITED');
    if (override === ACCESS.ALLOWED) return result(true, 'ALLOWED_OVERRIDE');
    // AUTO path: eligibility follows the Agent category + active status.
    if (cat !== CATEGORY.AGENT) return result(false, 'NOT_AGENT');
    if (!active) return result(false, 'EMPLOYEE_INACTIVE');
    return result(true, 'ELIGIBLE_AGENT');
  }

  /**
   * One-meal-per-employee-per-service-per-day rule.
   * existing: array of meal records already stored (any employee).
   * Returns { allowed, reasonCode, firstRecord }.
   * A CANCELLED record does NOT block a new meal (the slot is free again).
   */
  function canServeMeal(existing, employeeId, mealDate, mealServiceId) {
    var prior = (existing || []).filter(function (m) {
      return String(m.employeeId) === String(employeeId) &&
             m.mealDate === mealDate &&
             String(m.mealServiceId) === String(mealServiceId) &&
             m.status !== MEAL_STATUS.CANCELLED;
    });
    if (prior.length > 0) {
      // earliest passage first
      prior.sort(function (a, b) { return (a.scannedAt || '').localeCompare(b.scannedAt || ''); });
      return { allowed: false, reasonCode: 'ALREADY_SERVED', firstRecord: prior[0] };
    }
    return { allowed: true, reasonCode: 'OK', firstRecord: null };
  }

  // ---- Special event meals (one day only) ----------------------------
  /** Meal services that can be served on a day: the usual one, unless a special meal replaces it. */
  function servicesForDay(services, day) {
    var list = services || [];
    var specials = list.filter(function (s) { return s.onlyDate === day; });
    if (specials.some(function (s) { return s.replacesRegular; })) return specials;
    var regulars = list.filter(function (s) { return !s.onlyDate; });
    var usual = regulars.filter(function (s) { return s.isActive; })[0] ||
                regulars.filter(function (s) { return s.id === 'lunch'; })[0] ||
                { id: 'lunch', label: 'Lunch' };
    return [usual].concat(specials);
  }

  /** The usual lunch is over from 2 p.m. (the latest passages are recorded before that), and on every past day. */
  var SERVICE_END_HOUR = 14;
  function serviceOver(day, today, hour) {
    return day < today || (day === today && hour >= SERVICE_END_HOUR);
  }

  /** A meal open to all serves every active employee; other meals follow the usual rule. */
  function computeServiceEligibility(emp, service) {
    if (!service || !service.openToAll) return computeEligibility(emp);
    emp = emp || {};
    var status = (emp.employmentStatus || STATUS.ACTIVE).trim();
    if (emp.valid === false) return result(false, 'INVALID_EMPLOYEE_RECORD');
    if (status === STATUS.EXITED || emp.archived === true) return result(false, 'EMPLOYEE_EXITED');
    if (status !== STATUS.ACTIVE) return result(false, 'EMPLOYEE_INACTIVE');
    return result(true, 'SPECIAL_EVENT');
  }

  /** A special service is served on one date only (Cultural Night, Christmas meal...): reported apart from the usual lunch. */
  function isSpecialService(services, id) {
    var s = (services || []).filter(function (x) { return x.id === id; })[0];
    return !!(s && s.onlyDate);
  }

  /**
   * Meals given to people who have no badge and are not in the staff list (cleaners, security guards)
   * are recorded by HR under a code: SB-ENTRETIEN-01, SB-SECURITE-01... Returns null for an employee.
   */
  function guestOf(id) {
    var m = /^SB-(ENTRETIEN|SECURITE)-(\d+)$/.exec(String(id == null ? '' : id));
    return m ? { group: m[1], n: Number(m[2]) } : null;
  }

  /** The meals of the usual services (regular) and of the special ones (special). */
  function splitSpecial(meals, services) {
    var out = { regular: [], special: [] };
    (meals || []).forEach(function (m) { (isSpecialService(services, m.mealServiceId) ? out.special : out.regular).push(m); });
    return out;
  }

  /**
   * One block per special event: meals served, amount, manual entries, entries waiting for HR,
   * cancelled ones, and meals per department. Valid meals only count towards the amount.
   * A catch-up service (excludesServiceId = the original service) is reported together with the
   * service it replaces: one block, with one line per day in parts.
   * deptOf: employeeId -> department name.
   */
  function specialReport(meals, services, providers, deptOf) {
    var blocks = {}, groupOf = {};
    var specials = (services || []).filter(function (s) { return s.onlyDate; });
    specials.forEach(function (s) {
      var parent = s.excludesServiceId && specials.filter(function (x) { return x.id === s.excludesServiceId; })[0];
      groupOf[s.id] = parent ? parent.id : s.id;
    });
    specials.forEach(function (s) {
      var g = groupOf[s.id], root = specials.filter(function (x) { return x.id === g; })[0] || s;
      var b = blocks[g];
      if (!b) {
        var p = (providers || []).filter(function (x) { return String(x.id) === String(root.providerId); })[0];
        b = blocks[g] = { serviceId: g, label: root.label, date: s.onlyDate, dates: [], provider: p ? p.name : '',
          served: 0, manual: 0, noBadge: 0, pending: 0, cancelled: 0, amount: 0, prices: {}, depts: {}, groups: {}, parts: {} };
      }
      if (s.onlyDate < b.date) b.date = s.onlyDate;
      if (b.dates.indexOf(s.onlyDate) < 0) b.dates.push(s.onlyDate);
      b.parts[s.id] = { serviceId: s.id, label: s.label, date: s.onlyDate, served: 0, manual: 0, amount: 0 };
    });
    (meals || []).forEach(function (m) {
      var g = groupOf[m.mealServiceId], b = blocks[g]; if (!b) return;
      if (m.status === MEAL_STATUS.CANCELLED) { b.cancelled++; return; }
      if (m.status === MEAL_STATUS.PENDING) { b.pending++; return; }
      var price = Number(m.unitPrice) || 0;
      b.served++; b.amount += price; b.prices[price] = (b.prices[price] || 0) + 1;
      b.parts[m.mealServiceId].served++; b.parts[m.mealServiceId].amount += price;
      var guest = guestOf(m.employeeId);
      if (guest) { b.noBadge++; b.groups[guest.group] = (b.groups[guest.group] || 0) + 1; }
      else if (m.scanMethod === SCAN_METHOD.MANUAL) { b.manual++; b.parts[m.mealServiceId].manual++; }
      var d = (deptOf && deptOf(m.employeeId)) || '—';
      b.depts[d] = (b.depts[d] || 0) + 1;
    });
    return Object.keys(blocks).map(function (k) {
      var b = blocks[k];
      b.rates = Object.keys(b.prices).map(Number).sort(function (a, c) { return c - a; }).map(function (pr) { return { price: pr, served: b.prices[pr] }; });
      b.byDept = Object.keys(b.depts).map(function (d) { return { dept: d, served: b.depts[d] }; })
        .sort(function (a, c) { return c.served - a.served || (a.dept < c.dept ? -1 : 1); });
      b.dates.sort();
      b.parts = Object.keys(b.parts).map(function (id) { return b.parts[id]; })
        .sort(function (a, c) { return a.date < c.date ? -1 : a.date > c.date ? 1 : 0; });
      b.guests = Object.keys(b.groups).sort().map(function (g) { return { group: g, served: b.groups[g] }; });
      delete b.prices; delete b.depts; delete b.groups;
      return b;
    }).sort(function (a, c) {
      var x = a.dates[a.dates.length - 1], y = c.dates[c.dates.length - 1];
      return x < y ? 1 : x > y ? -1 : 0;
    });
  }

  /** Meals and amount owed to each provider, for the valid meals of the given days. */
  function amountByProvider(meals, services, providers, days) {
    var wanted = {}, rows = {};
    (days || []).forEach(function (d) { wanted[d] = true; });
    (meals || []).forEach(function (m) {
      if (m.status === MEAL_STATUS.CANCELLED || m.status === MEAL_STATUS.PENDING || !wanted[m.mealDate]) return;
      var svc = (services || []).filter(function (s) { return s.id === m.mealServiceId; })[0] || {};
      var p = (providers || []).filter(function (x) { return String(x.id) === String(svc.providerId); })[0];
      var name = p ? p.name : '';
      var row = rows[name] || (rows[name] = { name: name, served: 0, amount: 0, rates: {} });
      var price = Number(m.unitPrice) || 0;
      row.served++; row.amount += price;
      row.rates[price] = (row.rates[price] || 0) + 1;
    });
    return Object.keys(rows).sort().map(function (k) {
      var r = rows[k];
      r.rates = Object.keys(r.rates).map(function (price) { return { price: Number(price), served: r.rates[price] }; });
      return r;
    });
  }

  /** label of a catch-up service -> label of the service it replaces (to report them under one name). */
  function catchupLabels(services) {
    var specials = (services || []).filter(function (s) { return s.onlyDate; }), map = {};
    specials.forEach(function (s) {
      var par = s.excludesServiceId && specials.filter(function (x) { return x.id === s.excludesServiceId; })[0];
      if (par) map[s.label] = par.label;
    });
    return map;
  }

  /**
   * Statement rows of a catch-up service are joined to the rows of the service it replaces:
   * one row per event, price and provider, dated from the first day, with every day in days.
   * rows: {date, service (label), provider, price, served, special}.
   */
  function mergeCatchupRows(rows, services) {
    var specials = (services || []).filter(function (s) { return s.onlyDate; });
    var parentLabel = {}, hasChild = {};
    specials.forEach(function (s) {
      var par = s.excludesServiceId && specials.filter(function (x) { return x.id === s.excludesServiceId; })[0];
      if (par) { parentLabel[s.label] = par.label; hasChild[par.label] = true; }
    });
    var out = [], index = {};
    (rows || []).forEach(function (r) {
      var joined = r.special && (parentLabel[r.service] || (hasChild[r.service] ? r.service : null));
      if (!joined) { out.push(r); return; }
      var label = joined;
      var key = [label, r.provider || '', r.price].join('|');
      var m = index[key];
      if (!m) {
        m = index[key] = { date: r.date, service: label, provider: r.provider, price: r.price, special: r.special, served: 0, days: [] };
        out.push(m);
      }
      m.served += Number(r.served) || 0;
      if (r.date < m.date) m.date = r.date;
      if (m.days.indexOf(r.date) < 0) m.days.push(r.date);
      m.days.sort();
    });
    return out;
  }

  /** Totals of the Finance / provider statement. rows: {date, service, provider, price, served}. */
  function statementTotals(rows) {
    var total = { served: 0, amount: 0 }, providers = {}, lines = {};
    (rows || []).forEach(function (r) {
      var served = Number(r.served) || 0, amount = served * (Number(r.price) || 0), name = r.provider || '';
      total.served += served; total.amount += amount;
      var p = providers[name] || (providers[name] = { name: name, served: 0, amount: 0 });
      p.served += served; p.amount += amount;
      var key = [r.date, name, r.service, r.price].join('|');
      var l = lines[key] || (lines[key] = { date: r.date, service: r.service, provider: name, price: Number(r.price) || 0, served: 0, amount: 0 });
      l.served += served; l.amount += amount;
      if (r.days && r.days.length > 1) l.days = r.days;
    });
    var sorted = function (o) { return Object.keys(o).sort().map(function (k) { return o[k]; }); };
    return { total: total, providers: sorted(providers), lines: sorted(lines) };
  }

  /** Finance meal log: totals and one line per employee. Cancelled meals are counted apart. */
  function journalSummary(rows) {
    var total = { served: 0, amount: 0, manual: 0, cancelled: 0 }, people = {};
    (rows || []).forEach(function (r) {
      if (r.status === MEAL_STATUS.CANCELLED) { total.cancelled++; return; }
      if (r.status === MEAL_STATUS.PENDING) return;
      var price = Number(r.price) || 0;
      total.served++; total.amount += price;
      if (r.method === SCAN_METHOD.MANUAL) total.manual++;
      var p = people[r.employeeId] || (people[r.employeeId] = { employeeId: r.employeeId, name: r.name || '', department: r.department || '', served: 0, amount: 0 });
      p.served++; p.amount += price;
    });
    return { total: total, employees: Object.keys(people).sort().map(function (k) { return people[k]; }) };
  }

  /** Paid and balance per provider; cancelled payments do not count. */
  function paymentBalances(providers, payments) {
    return (providers || []).map(function (p) {
      var paid = (payments || []).reduce(function (sum, y) {
        return !y.cancelled && String(y.providerId) === String(p.id) ? sum + (Number(y.amount) || 0) : sum;
      }, 0);
      var due = Number(p.due) || 0;
      return { id: p.id, name: p.name, due: due, paid: paid, balance: due - paid };
    });
  }

  /** Billable amount = sum of unit prices of VALID (non-cancelled) meals. */
  function billableSum(records) {
    return (records || []).reduce(function (sum, m) {
      if (m.status === MEAL_STATUS.CANCELLED || m.status === MEAL_STATUS.PENDING) return sum;
      return sum + (Number(m.unitPrice) || 0);
    }, 0);
  }

  /** Utilization rate = served eligible / total eligible * 100 (rounded 0.1). */
  function utilizationRate(eligibleCount, servedEligibleCount) {
    if (!eligibleCount) return 0;
    return Math.round((servedEligibleCount / eligibleCount) * 1000) / 10;
  }

  // ---- Excel header mapping (tolerant) -------------------------------
  function normalizeHeader(s) {
    return (s == null ? '' : String(s))
      .toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '') // strip accents
      .replace(/[^a-z0-9]/g, '');                        // strip spaces/punct
  }

  // canonical field -> list of accepted header variants (normalized on compare)
  var HEADER_ALIASES = {
    employeeId: ['employeeid', 'employeeidno', 'empid', 'matricule', 'idemploye', 'staffid'],
    fullName: ['fullname', 'name', 'nomcomplet', 'employeename'],
    lastName: ['lastname', 'nom', 'surname'],
    firstName: ['firstname', 'prenom', 'prenoms'],
    sourceCategory: ['staffanpepsie', 'category1', 'staffanpe', 'anpepsie', 'catégorie', 'staffanpepsiecategory'],
    department: ['department', 'departement', 'dept', 'service'],
    position: ['position', 'poste', 'jobtitle', 'fonction'],
    gender: ['gender', 'sexe', 'genre'],
    joiningDate: ['joiningdate', 'datejoining', 'dateembauche', 'hiredate', 'datedentree'],
    contractType: ['contrattype', 'contracttype', 'typecontrat'],
    contractStart: ['contractstart', 'debutcontrat', 'probationend'],
    contractEnd: ['contractend', 'contratend', 'fincontrat', 'contratendtracker'],
    grade: ['grade'],
    email: ['emailadress', 'email', 'emailaddress', 'mail']
  };

  /** Build { field: 0-based column index } from a header row array. */
  function buildColumnMap(headerRow) {
    var map = {};
    var normed = (headerRow || []).map(normalizeHeader);
    Object.keys(HEADER_ALIASES).forEach(function (field) {
      var variants = HEADER_ALIASES[field];
      for (var i = 0; i < normed.length; i++) {
        if (variants.indexOf(normed[i]) !== -1) { map[field] = i; break; }
      }
      // fallback: substring match for a couple of forgiving fields
      if (map[field] === undefined && (field === 'employeeId' || field === 'sourceCategory')) {
        for (var j = 0; j < normed.length; j++) {
          if (variants.some(function (v) { return normed[j].indexOf(v) !== -1; })) { map[field] = j; break; }
        }
      }
    });
    return map;
  }

  /** A sheet is the staff sheet if its header row maps both employeeId and sourceCategory. */
  function isStaffHeader(headerRow) {
    var m = buildColumnMap(headerRow);
    return m.employeeId !== undefined && m.sourceCategory !== undefined;
  }

  /**
   * Pick the staff sheet from a list of { name, headerRow }.
   * Returns { name, headerRow, colMap } or null.
   */
  function detectStaffSheet(sheets) {
    for (var i = 0; i < (sheets || []).length; i++) {
      if (isStaffHeader(sheets[i].headerRow)) {
        return { name: sheets[i].name, headerRow: sheets[i].headerRow, colMap: buildColumnMap(sheets[i].headerRow) };
      }
    }
    return null;
  }

  // ---- Excel date serial -> ISO (YYYY-MM-DD) -------------------------
  function excelSerialToISO(serial) {
    if (serial == null || serial === '') return null;
    if (typeof serial === 'string') {
      // already a date-ish string? return trimmed
      var t = serial.trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
      var n = Number(t);
      if (isNaN(n)) return t; // leave as-is (e.g. free text)
      serial = n;
    }
    if (typeof serial !== 'number' || !isFinite(serial)) return null;
    // Excel epoch 1899-12-30 (accounts for the 1900 leap-year bug)
    var ms = Math.round((serial - 25569) * 86400 * 1000);
    var d = new Date(ms);
    if (isNaN(d.getTime())) return null;
    var mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    var dd = String(d.getUTCDate()).padStart(2, '0');
    return d.getUTCFullYear() + '-' + mm + '-' + dd;
  }

  /**
   * Map a raw row (array of cell values) to a normalized employee object.
   * Marks valid=false when the Employee ID is missing (invalid record).
   */
  function parseEmployeeRow(rowValues, colMap) {
    function get(field) {
      var idx = colMap[field];
      if (idx === undefined) return '';
      var v = rowValues[idx];
      return v == null ? '' : v;
    }
    var empId = String(get('employeeId')).trim();
    var last = String(get('lastName')).trim();
    var first = String(get('firstName')).trim();
    var full = String(get('fullName')).trim() || (last + ' ' + first).trim();
    var cat = String(get('sourceCategory')).trim();
    var emp = {
      employeeId: empId,
      fullName: full,
      sourceCategory: cat,
      department: String(get('department')).trim(),
      position: String(get('position')).trim(),
      gender: String(get('gender')).trim(),
      joiningDate: excelSerialToISO(get('joiningDate')),
      contractType: String(get('contractType')).trim(),
      contractStart: excelSerialToISO(get('contractStart')),
      contractEnd: excelSerialToISO(get('contractEnd')),
      email: String(get('email')).trim(),
      employmentStatus: STATUS.ACTIVE,
      accessOverride: ACCESS.AUTO,
      // A matricule is a short code (letters, digits, . _ -). Anything else is refused: it ends up in buttons and QR codes.
      valid: /^[A-Za-z0-9._-]{1,30}$/.test(empId) && full !== ''
    };
    return emp;
  }

  /**
   * Import preview diff. existing/incoming are arrays of employee objects.
   * exitedIds: set/array of Employee IDs found on Exit sheets (marked Exited).
   * Returns preview stats + the reconciled rows (not yet persisted).
   */
  function diffImport(existing, incoming, exitedIds) {
    existing = existing || [];
    incoming = incoming || [];
    var exited = {};
    (exitedIds || []).forEach(function (id) { exited[String(id).trim()] = true; });

    var byId = {};
    existing.forEach(function (e) { byId[String(e.employeeId).trim()] = e; });

    var seen = {};
    var stats = {
      totalRows: incoming.length,
      newEmployees: 0, updated: 0, unchanged: 0,
      eligibleAgents: 0, newlyEligible: 0, lostEligibility: 0,
      duplicatesInFile: 0, invalidRows: 0, warnings: []
    };
    var duplicateIds = [];
    var invalidRows = [];
    var rows = [];
    var incomingIds = {};

    incoming.forEach(function (emp, i) {
      if (!emp.valid) {
        stats.invalidRows++;
        invalidRows.push({ index: i, employeeId: emp.employeeId, fullName: emp.fullName });
        return;
      }
      var id = String(emp.employeeId).trim();
      if (seen[id]) {
        stats.duplicatesInFile++;
        duplicateIds.push(id);
        return; // keep the first occurrence only
      }
      seen[id] = true;
      incomingIds[id] = true;

      // apply exit status from Exit sheets
      if (exited[id]) emp.employmentStatus = STATUS.EXITED;

      var prev = byId[id];
      var wasEligible = prev ? computeEligibility(prev).eligible : false;
      // carry over the manual override & status from the existing record
      if (prev) {
        emp.accessOverride = prev.accessOverride || ACCESS.AUTO;
        if (!exited[id] && prev.employmentStatus) emp.employmentStatus = prev.employmentStatus === STATUS.EXITED ? STATUS.ACTIVE : prev.employmentStatus;
      }
      var elig = computeEligibility(emp);
      if (elig.eligible) stats.eligibleAgents += (emp.sourceCategory === CATEGORY.AGENT ? 1 : 0);

      var kind;
      if (!prev) { stats.newEmployees++; kind = 'new'; }
      else {
        var changed = ['fullName', 'sourceCategory', 'department', 'position', 'employmentStatus', 'contractEnd']
          .some(function (f) { return String(prev[f] || '') !== String(emp[f] || ''); });
        if (changed) { stats.updated++; kind = 'updated'; } else { stats.unchanged++; kind = 'unchanged'; }
      }
      if (elig.eligible && !wasEligible) stats.newlyEligible++;
      if (!elig.eligible && wasEligible) stats.lostEligibility++;

      rows.push({ kind: kind, employee: emp, eligibility: elig });
    });

    // employees present before but absent now -> missing from latest import
    var missing = existing.filter(function (e) {
      return !incomingIds[String(e.employeeId).trim()] && !e.archivedAt;
    }).map(function (e) { return e.employeeId; });
    stats.missingFromImport = missing.length;

    return {
      stats: stats,
      rows: rows,
      duplicateIds: duplicateIds,
      invalidRows: invalidRows,
      missingIds: missing
    };
  }

  // ---- Meal coupons (paper tickets) ----------------------------------
  // Serial: NTB-YYMMDD-<employee id>-<4 control characters>. The ticket is
  // valid on that one day, for that one employee, and can be presented once.
  // Authenticity = the serial is in the list of issued tickets.

  /**
   * Turn what was typed into a full serial, or null if it is incomplete.
   * Accepts the full serial (dashes, spaces or nothing between the parts) or,
   * when serviceDate (YYYY-MM-DD) is given, just "<employee id> <code>".
   */
  function parseCouponSerial(input, serviceDate) {
    var up = String(input == null ? '' : input).toUpperCase().trim();
    var m = up.match(/^NTB[^A-Z0-9]*(\d{6})[^A-Z0-9]+(\d+)[^A-Z0-9]+([A-Z0-9]{4})$/);
    if (m) return 'NTB-' + m[1] + '-' + m[2] + '-' + m[3];
    var s = up.replace(/[^A-Z0-9]/g, '').replace(/^NTB/, '');
    m = s.match(/^(\d{6})(\d{6})([A-Z0-9]{4})$/);
    if (m) return 'NTB-' + m[1] + '-' + m[2] + '-' + m[3];
    m = s.match(/^(\d{6})([A-Z0-9]{4})$/);
    if (m && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate || '')) {
      return 'NTB-' + serviceDate.slice(2).replace(/-/g, '') + '-' + m[1] + '-' + m[2];
    }
    return null;
  }

  /** Verdict for one presentation. coupon is undefined when never issued. */
  function couponVerdict(coupon, serviceDate) {
    if (!coupon) return 'UNKNOWN';
    if (coupon.presentedAt) return 'DUPLICATE';
    if (coupon.validDate !== serviceDate) return 'WRONG_DAY';
    return 'VALID';
  }

  /**
   * Read the table of issued serials (register sheet or generator CSV).
   * table: array of rows (arrays). The header row is searched in the first
   * 10 rows. A row is rejected if its serial contradicts its date or ID.
   */
  function parseCouponRows(table) {
    var cols = null, start = 0;
    for (var h = 0; h < Math.min(table.length, 10) && !cols; h++) {
      var names = Array.from(table[h] || [], normalizeHeader);
      var pick = function (list) {
        for (var i = 0; i < names.length; i++) if (list.indexOf(names[i]) !== -1) return i;
        return -1;
      };
      var c = {
        date: pick(['date']),
        employeeId: pick(['matricule', 'employeeid']),
        serial: pick(['numerodeserie', 'numeroserie', 'serialnumber', 'serial']),
        value: pick(['valeurfcfa', 'valeur', 'value']),
        color: pick(['couleurdujour', 'couleur', 'color'])
      };
      if (c.date >= 0 && c.employeeId >= 0 && c.serial >= 0) { cols = c; start = h + 1; }
    }
    if (!cols) return null;
    var coupons = [], invalid = 0, seen = {};
    var text = function (v) { return v == null ? '' : String(v).trim(); };
    table.slice(start).forEach(function (row) {
      if (!row || !Array.from(row).some(function (v) { return text(v) !== ''; })) return;
      var serial = parseCouponSerial(row[cols.serial]);
      var date = excelSerialToISO(row[cols.date]);
      var id = text(row[cols.employeeId]);
      if (!serial || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !id ||
          serial.indexOf('NTB-' + date.slice(2).replace(/-/g, '') + '-' + id + '-') !== 0 || seen[serial]) {
        invalid++; return;
      }
      seen[serial] = true;
      var value = Number(cols.value >= 0 ? row[cols.value] : 300);
      coupons.push({ serial: serial, employeeId: id, validDate: date,
        value: value > 0 ? value : 300, color: cols.color >= 0 ? text(row[cols.color]) : '' });
    });
    return { coupons: coupons, invalid: invalid };
  }

  // ---- Opaque QR token ----------------------------------------------
  function randToken4() {
    var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0/O/1/I
    var out = '';
    var arr;
    if (root.crypto && root.crypto.getRandomValues) {
      arr = new Uint32Array(4);
      root.crypto.getRandomValues(arr);
    } else {
      arr = [0, 0, 0, 0].map(function () { return Math.floor(Math.random() * 4294967296); });
    }
    for (var i = 0; i < 4; i++) out += alphabet[arr[i] % alphabet.length];
    return out;
  }
  function genQrToken() {
    return 'NTB-CAN-' + randToken4() + '-' + randToken4() + '-' + randToken4();
  }

  // A short, non-reversible reference of a token for display/audit (not the token).
  function tokenReference(token) {
    if (!token) return '';
    var parts = String(token).split('-');
    return parts.length >= 5 ? (parts[0] + '-' + parts[1] + '-••••-••••-' + parts[parts.length - 1]) : token;
  }

  // Meals served per day and per week (Monday to Sunday, cut at the month's edges).
  // month: 'YYYY-MM'; upTo: last day to include, so that days to come are not shown as zero.
  function monthReport(meals, couponsByDay, month, upTo) {
    var y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
    var last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    var days = [], byDay = {}, week = 0;
    (meals || []).forEach(function (r) {
      if (r.status !== 'VALID') return;
      var d = byDay[r.mealDate] || (byDay[r.mealDate] = { served: 0, manual: 0, amount: 0, prices: {} });
      d.served++;
      // each meal is billed at the price in force when it was served
      var price = Number(r.unitPrice) || 0;
      d.amount += price;
      d.prices[price] = (d.prices[price] || 0) + 1;
      if (r.scanMethod === 'MANUAL_ID') d.manual++;
    });
    for (var n = 1; n <= last; n++) {
      var date = month + '-' + (n < 10 ? '0' : '') + n;
      if (upTo && date > upTo) break;
      if (!week || new Date(Date.UTC(y, m - 1, n)).getUTCDay() === 1) week++;
      var found = byDay[date] || { served: 0, manual: 0, amount: 0, prices: {} };
      days.push({ date: date, week: week, served: found.served, manual: found.manual, amount: found.amount,
        prices: found.prices, coupons: Number((couponsByDay || {})[date]) || 0 });
    }
    return summarizeDays(month, days);
  }

  // Totals, weeks and meals per price for a list of days. Weeks keep their number within the month.
  function summarizeDays(month, days) {
    var weeks = [], byPrice = {};
    var total = { served: 0, manual: 0, coupons: 0, amount: 0, serviceDays: 0 };
    days.forEach(function (day) {
      var w = weeks[weeks.length - 1];
      if (!w || w.n !== day.week) {
        w = { n: day.week, from: day.date, to: day.date, served: 0, manual: 0, amount: 0, coupons: 0 };
        weeks.push(w);
      }
      w.to = day.date;
      ['served', 'manual', 'amount', 'coupons'].forEach(function (k) { w[k] += day[k]; total[k] += day[k]; });
      if (day.served) total.serviceDays++;
      Object.keys(day.prices).forEach(function (p) { byPrice[p] = (byPrice[p] || 0) + day.prices[p]; });
    });
    total.average = total.serviceDays ? Math.round(total.served / total.serviceDays * 10) / 10 : 0;
    var rates = Object.keys(byPrice).map(Number).sort(function (a, b) { return b - a; })
      .map(function (p) { return { price: p, served: byPrice[p] }; });
    return { month: month, days: days, weeks: weeks, total: total, rates: rates };
  }

  // The report limited to chosen days. skipped: Set of dates left out by the user.
  // Once something is left out, only days with a meal or a coupon are kept, so that
  // the weeks and dates shown are exactly those that were chosen.
  function pickDays(report, skipped) {
    var active = report.days.filter(function (d) { return d.served || d.coupons; });
    var kept = active.filter(function (d) { return !skipped.has(d.date); });
    if (kept.length === active.length) return report;
    var picked = summarizeDays(report.month, kept);
    picked.partial = true;
    return picked;
  }

  // Period of an export: put in order, kept between min and max, at most limit days.
  function checkPeriod(a, b, o) {
    var day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(a || '') || !day.test(b || '')) return { error: 'MISSING' };
    var from = a <= b ? a : b, to = a <= b ? b : a;
    if (o && o.min && from < o.min) from = o.min;
    if (o && o.max && to > o.max) to = o.max;
    if (from > to) return { error: 'OUTSIDE' };
    var days = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
    return o && o.limit && days > o.limit ? { error: 'TOO_LONG' } : { from: from, to: to, days: days };
  }
  // 'YYYY-MM' of every month touched by the period
  function monthsBetween(from, to) {
    var out = [], y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7)), last = to.slice(0, 7);
    for (;;) {
      var k = y + '-' + (m < 10 ? '0' : '') + m;
      if (k > last) return out;
      out.push(k); if (++m > 12) { m = 1; y++; }
    }
  }

  // ---------- users: permissions, account state, devices ----------
  // One line per permission: key, letters of the original roles that hold it (A admin, S canteen, F finance, P provider), 1 = allowed for a provider role.
  // The server decides (table app_permissions); this list draws the screens and covers a device that has not yet received its own list.
  var PERMISSIONS = [
    ['dashboard.view','AF'],['dashboard.export','A'],['scanner.view','ASP',1],['meals.scan','ASP',1],['meals.manual','ASP',1],['meals.confirm','A'],['meals.cancel','A'],
    ['journal.view','ASFP',1],['journal.export','ASFP',1],['journal.amounts','F'],['special.view','ASFP',1],['special.export','ASFP',1],
    ['coupons.view','ASP',1],['coupons.check','ASP',1],['coupons.create','A'],['monthly.view','ASP',1],['monthly.export','ASP',1],
    ['payments.view','AFP',1],['payments.create','F'],['payments.cancel','F'],['payments.export','AFP',1],['statement.view','FP',1],['statement.export','FP',1],
    ['employees.view','AF'],['employees.edit','A'],['employees.eligibility','A'],['employees.export','A'],['badges.view','A'],['badges.create','A'],['badges.revoke','A'],['badges.print','A'],
    ['imports.view','A'],['imports.create','A'],['reports.view','A'],['reports.export','A'],['settings.view','ASFP',1],['settings.edit','A'],['prices.edit','A'],['settings.backup','A'],
    ['users.view','A'],['users.create','A'],['users.edit','A'],['users.open','A'],['users.suspend','A'],['users.revoke','A'],['users.sessions','A'],['users.custom','A'],['users.export','A'],
    ['roles.view','A'],['roles.create','A'],['roles.edit','A'],['roles.delete','A'],['audit.view','A'],['audit.export','A'],['tests.view','A']
  ];
  var ROLE_LETTER = { HR_ADMIN: 'A', SCANNER: 'S', FINANCE_VIEWER: 'F', PROVIDER_VIEWER: 'P' };
  function rolePerms(role) {
    var l = ROLE_LETTER[role];
    return l ? PERMISSIONS.filter(function (p) { return p[1].indexOf(l) >= 0; }).map(function (p) { return p[0]; }) : [];
  }
  // the permission without which another one is of no use (the screen that carries the button)
  function permNeeds(perm) {
    var own = { 'meals.scan': 'scanner.view', 'meals.manual': 'scanner.view', 'meals.confirm': 'dashboard.view', 'meals.cancel': 'dashboard.view',
      'employees.export': 'reports.view', 'prices.edit': 'settings.view', 'users.sessions': null };
    if (own[perm] !== undefined) return own[perm];
    var v = perm.split('.')[0] + '.view';
    return v === perm ? null : v;
  }
  // ticking a permission brings the one it needs; unticking a screen removes what depends on it
  function togglePerm(list, perm, on) {
    var set = list.filter(function (p) { return p !== perm; });
    if (on) { set.push(perm); var n = permNeeds(perm); if (n && set.indexOf(n) < 0) set.push(n); }
    else set = set.filter(function (p) { return permNeeds(p) !== perm; });
    return set;
  }
  function effectivePerms(rolePermissions, added, removed) {
    return rolePermissions.filter(function (p) { return removed.indexOf(p) < 0; }).concat(added.filter(function (p) { return rolePermissions.indexOf(p) < 0; }));
  }
  // every account is counted once: with access, suspended, or without access
  function accountGroup(status) { return status === 'OPEN' ? 'with' : status === 'SUSPENDED' ? 'suspended' : 'without'; }
  function daysLeft(until, now) { return until ? Math.ceil((new Date(until) - now) / 864e5) : null; }
  function expiresSoon(until, now) { var d = until ? new Date(until) - now : -1; return d > 0 && d <= 7 * 864e5; }
  // what the browser says about itself; unknown stays unknown
  function parseAgent(ua) {
    ua = String(ua || '');
    var os = /iPad|iPhone|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
    var br = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
    var type = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'tablet' : /Mobi|iPhone|iPod/.test(ua) ? 'phone' : /Windows|Macintosh|Linux|CrOS/.test(ua) ? 'computer' : '';
    return { type: type, os: os, browser: br };
  }
  // an open application renews its session about every hour
  function sessionActive(lastSeen, now) { return now - new Date(lastSeen) <= 65 * 60000; }

  var api = {
    CATEGORY: CATEGORY, ACCESS: ACCESS, STATUS: STATUS,
    SCAN_METHOD: SCAN_METHOD, MEAL_STATUS: MEAL_STATUS, REASON_TEXT: REASON_TEXT,
    computeEligibility: computeEligibility,
    canServeMeal: canServeMeal,
    servicesForDay: servicesForDay,
    serviceOver: serviceOver,
    statementTotals: statementTotals,
    paymentBalances: paymentBalances,
    journalSummary: journalSummary,
    computeServiceEligibility: computeServiceEligibility,
    amountByProvider: amountByProvider,
    isSpecialService: isSpecialService,
    guestOf: guestOf,
    splitSpecial: splitSpecial,
    specialReport: specialReport,
    mergeCatchupRows: mergeCatchupRows,
    catchupLabels: catchupLabels,
    billableSum: billableSum,
    utilizationRate: utilizationRate,
    normalizeHeader: normalizeHeader,
    buildColumnMap: buildColumnMap,
    isStaffHeader: isStaffHeader,
    detectStaffSheet: detectStaffSheet,
    excelSerialToISO: excelSerialToISO,
    parseEmployeeRow: parseEmployeeRow,
    diffImport: diffImport,
    parseCouponSerial: parseCouponSerial,
    couponVerdict: couponVerdict,
    parseCouponRows: parseCouponRows,
    monthReport: monthReport,
    pickDays: pickDays,
    checkPeriod: checkPeriod,
    monthsBetween: monthsBetween,
    genQrToken: genQrToken,
    tokenReference: tokenReference,
    PERMISSIONS: PERMISSIONS, rolePerms: rolePerms, permNeeds: permNeeds, togglePerm: togglePerm, effectivePerms: effectivePerms,
    accountGroup: accountGroup, daysLeft: daysLeft, expiresSoon: expiresSoon, parseAgent: parseAgent, sessionActive: sessionActive
  };

  root.CanteenCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
