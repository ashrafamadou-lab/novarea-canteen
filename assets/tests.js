/* =====================================================================
   Novarea Canteen — TEST SUITE (runs in the browser, real assertions)
   Open the app, go to the "Tests" page (HR Admin), click "Run tests".
   window.CanteenTests.run() returns { total, passed, failed, results }.
   ===================================================================== */
(function (root) {
  'use strict';
  var C = root.CanteenCore;

  function run() {
    var results = [];
    function ok(name, cond, detail) { results.push({ name: name, pass: !!cond, detail: detail || '' }); }
    function eq(name, a, b) { ok(name, a === b, 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); }

    // ---- 19.2 Eligibility matrix ----
    var E = function (o) { return C.computeEligibility(o).eligible; };
    var RC = function (o) { return C.computeEligibility(o).reasonCode; };
    ok('Agent + Active + AUTO = Eligible', E({ sourceCategory: 'Agent', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }));
    ok('ANPE + Active + AUTO = Not Eligible', !E({ sourceCategory: 'ANPE', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }));
    ok('Staff + Active + AUTO = Not Eligible', !E({ sourceCategory: 'Staff', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }));
    ok('PSIE + Active + AUTO = Not Eligible', !E({ sourceCategory: 'PSIE', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }));
    ok('Agent + Exited = Not Eligible', !E({ sourceCategory: 'Agent', employmentStatus: 'Exited', accessOverride: 'AUTO', valid: true }));
    ok('Agent + BLOCKED = Not Eligible', !E({ sourceCategory: 'Agent', employmentStatus: 'Active', accessOverride: 'BLOCKED', valid: true }));
    ok('Non-Agent + ALLOWED + Active = Eligible', E({ sourceCategory: 'ANPE', employmentStatus: 'Active', accessOverride: 'ALLOWED', valid: true }));
    ok('ALLOWED but Exited = Not Eligible', !E({ sourceCategory: 'Agent', employmentStatus: 'Exited', accessOverride: 'ALLOWED', valid: true }));
    ok('Invalid record = Not Eligible', !E({ sourceCategory: 'Agent', employmentStatus: 'Active', accessOverride: 'AUTO', valid: false }));
    eq('Reason code for Agent active', RC({ sourceCategory: 'Agent', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }), 'ELIGIBLE_AGENT');
    eq('Reason code for ANPE', RC({ sourceCategory: 'ANPE', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }), 'NOT_AGENT');
    eq('Reason code for blocked', RC({ sourceCategory: 'Agent', employmentStatus: 'Active', accessOverride: 'BLOCKED', valid: true }), 'ACCESS_BLOCKED');

    // ---- 19.3 Scan / one-meal rule ----
    var svc = 'lunch';
    var day = '2026-08-06';
    var recs = [];
    var r1 = C.canServeMeal(recs, '250015', day, svc);
    ok('First scan of eligible Agent accepted', r1.allowed);
    recs.push({ employeeId: '250015', mealDate: day, mealServiceId: svc, scannedAt: '2026-08-06T12:01:00Z', status: 'VALID', unitPrice: 1000 });
    var r2 = C.canServeMeal(recs, '250015', day, svc);
    ok('Second scan same day/service refused', !r2.allowed);
    ok('Refusal exposes first passage time', r2.firstRecord && r2.firstRecord.scannedAt === '2026-08-06T12:01:00Z');
    var r3 = C.canServeMeal(recs, '250015', day, 'dinner');
    ok('Same employee allowed for a different service', r3.allowed);
    var r4 = C.canServeMeal(recs, '250015', '2026-08-07', svc);
    ok('Same employee allowed the next day', r4.allowed);
    var recsCancelled = [{ employeeId: '250015', mealDate: day, mealServiceId: svc, scannedAt: '2026-08-06T12:01:00Z', status: 'CANCELLED', unitPrice: 1000 }];
    ok('Cancelled meal frees the slot again', C.canServeMeal(recsCancelled, '250015', day, svc).allowed);

    // ---- 19.5 Reports / billing ----
    var billRecs = [
      { status: 'VALID', unitPrice: 1000 },
      { status: 'VALID', unitPrice: 1000 },
      { status: 'CANCELLED', unitPrice: 1000 },
      { status: 'VALID', unitPrice: 1200 } // price changed later; historical price preserved
    ];
    eq('Billable excludes cancelled & keeps historical price', C.billableSum(billRecs), 3200);
    eq('Utilization rate 30/60 = 50%', C.utilizationRate(60, 30), 50);
    eq('Utilization rate guards div-by-zero', C.utilizationRate(0, 0), 0);

    // ---- Import: header detection & mapping ----
    var header = ['SN', 'Employee ID', 'Staff/ANPE/PSIE', 'National/Expat', 'Last Name', 'First Name', 'Full Name', 'Gender', 'Grade', 'Category', 'Birth Date', 'Nationality', 'Civil Statuts', 'ID Numbers', 'Expiry date', 'Phone numbers', 'Position', 'Department', 'Reporting manager', 'Joining Date', 'Contrat Type', 'Prob months', 'Probation end', 'Contract duration(Year)', 'Contract end'];
    ok('Staff header is detected', C.isStaffHeader(header));
    var cmap = C.buildColumnMap(header);
    eq('Employee ID column mapped', cmap.employeeId, 1);
    eq('Staff/ANPE/PSIE column mapped', cmap.sourceCategory, 2);
    eq('Department column mapped', cmap.department, 17);
    ok('detectStaffSheet picks the right sheet', C.detectStaffSheet([
      { name: 'Dashboard HR', headerRow: ['KPI', 'Value'] },
      { name: 'Staff list', headerRow: header }
    ]).name === 'Staff list');

    // ---- Import: row parsing rejects missing Employee ID ----
    var goodRow = []; goodRow[1] = '250015'; goodRow[2] = 'Agent'; goodRow[6] = 'DOE John'; goodRow[17] = 'Weaving';
    var emp = C.parseEmployeeRow(goodRow, cmap);
    ok('Valid row parses as valid', emp.valid && emp.employeeId === '250015' && emp.sourceCategory === 'Agent');
    var badRow = []; badRow[2] = 'Agent'; badRow[6] = 'NO ID';
    ok('Row without Employee ID is invalid', C.parseEmployeeRow(badRow, cmap).valid === false);
    ['1\');alert(1);//', '25 0015', '<img src=x>', 'A"B', '12345678901234567890123456789012345'].forEach(function (bad) {
      var r = []; r[1] = bad; r[2] = 'Agent'; r[6] = 'DOE John';
      ok('Unsafe Employee ID is refused: ' + bad.slice(0, 12), C.parseEmployeeRow(r, cmap).valid === false);
    });
    ['250015', 'A-12', 'EXT_07.1'].forEach(function (good) {
      var r = []; r[1] = good; r[2] = 'Agent'; r[6] = 'DOE John';
      ok('Normal Employee ID is accepted: ' + good, C.parseEmployeeRow(r, cmap).valid === true);
    });

    // ---- Import: dedup + newly-eligible on category change (ANPE -> Agent) ----
    var existing = [{ employeeId: '250015', fullName: 'DOE John', sourceCategory: 'ANPE', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }];
    var incoming = [
      C.parseEmployeeRow((function () { var r = []; r[1] = '250015'; r[2] = 'Agent'; r[6] = 'DOE John'; r[17] = 'Weaving'; return r; })(), cmap),
      C.parseEmployeeRow((function () { var r = []; r[1] = '250016'; r[2] = 'Agent'; r[6] = 'ROE Jane'; r[17] = 'Dyeing'; return r; })(), cmap),
      C.parseEmployeeRow((function () { var r = []; r[1] = '250016'; r[2] = 'Agent'; r[6] = 'ROE Jane DUP'; r[17] = 'Dyeing'; return r; })(), cmap)
    ];
    var diff = C.diffImport(existing, incoming, []);
    eq('Duplicate Employee ID detected in file', diff.stats.duplicatesInFile, 1);
    eq('One new employee', diff.stats.newEmployees, 1);
    ok('ANPE->Agent becomes newly eligible', diff.stats.newlyEligible >= 1);

    // ---- Import: Exit sheet marks employee exited (loses eligibility) ----
    var diff2 = C.diffImport(
      [{ employeeId: '250015', fullName: 'DOE John', sourceCategory: 'Agent', employmentStatus: 'Active', accessOverride: 'AUTO', valid: true }],
      [C.parseEmployeeRow((function () { var r = []; r[1] = '250015'; r[2] = 'Agent'; r[6] = 'DOE John'; r[17] = 'Weaving'; return r; })(), cmap)],
      ['250015']
    );
    ok('Employee on Exit sheet loses eligibility', diff2.stats.lostEligibility >= 1);

    // ---- Excel serial date conversion ----
    eq('Excel serial 45608 -> 2024-11-12', C.excelSerialToISO(45608), '2024-11-12');
    eq('ISO passthrough', C.excelSerialToISO('2026-08-06'), '2026-08-06');
    ok('Empty date -> null', C.excelSerialToISO('') === null);

    // ---- Meal coupons ----
    var S = 'NTB-261203-250015-AB23';
    eq('Coupon: full serial', C.parseCouponSerial('ntb-261203-250015-ab23'), S);
    eq('Coupon: serial typed with spaces', C.parseCouponSerial('NTB 261203 250015 AB23'), S);
    eq('Coupon: serial without separators', C.parseCouponSerial('261203250015AB23'), S);
    eq('Coupon: ID + code completed with service day', C.parseCouponSerial('250015 ab23', '2026-12-03'), S);
    ok('Coupon: ID + code needs a service day', C.parseCouponSerial('250015AB23') === null);
    ok('Coupon: incomplete number rejected', C.parseCouponSerial('250015 AB2', '2026-12-03') === null);
    var cp = { serial: S, validDate: '2026-12-03', presentedAt: null };
    eq('Coupon valid on its day', C.couponVerdict(cp, '2026-12-03'), 'VALID');
    eq('Coupon refused another day', C.couponVerdict(cp, '2026-12-04'), 'WRONG_DAY');
    eq('Coupon already presented', C.couponVerdict({ validDate: '2026-12-03', presentedAt: 'x' }, '2026-12-03'), 'DUPLICATE');
    eq('Coupon never issued', C.couponVerdict(undefined, '2026-12-03'), 'UNKNOWN');
    var reg = C.parseCouponRows([
      ['SERIES EMISES'], [],
      ['Date', 'Matricule', 'Nom', 'Numero de serie', 'Valeur (FCFA)', 'Couleur du jour'],
      ['2026-12-03', '250015', 'X', S, '300', 'OLIVE'],
      ['2026-12-04', '250015', 'X', S, '300', 'OLIVE']
    ]);
    eq('Coupon register: header found below title rows', reg.coupons.length, 1);
    eq('Coupon register: serial contradicting its date rejected', reg.invalid, 1);
    var csv = C.parseCouponRows([['date', 'matricule', 'numero_serie', 'valeur_fcfa'], ['2026-12-03', '250015', S, '300']]);
    eq('Coupon CSV headers recognised', csv.coupons.length, 1);
    ok('Coupon: sheet without serials ignored', C.parseCouponRows([['Employee ID', 'Name']]) === null);

    // ---- Monthly report ----
    var mm = function (d, st, how) { return { mealDate: d, status: st || 'VALID', scanMethod: how || 'QR' }; };
    var rep = C.monthReport([
      mm('2026-12-01'), mm('2026-12-06'), mm('2026-12-07'), mm('2026-12-07', 'VALID', 'MANUAL_ID'),
      mm('2026-12-07', 'CANCELLED'), mm('2026-11-30'), mm('2027-01-01')
    ], { '2026-12-02': 3 }, '2026-12', '2026-12-31');
    eq('Month report: other months and cancelled meals excluded', rep.total.served, 4);
    eq('Month report: first week stops on Sunday', rep.weeks[0].to, '2026-12-06');
    eq('Month report: second week starts on Monday', rep.weeks[1].from, '2026-12-07');
    eq('Month report: weekly count', rep.weeks[1].served, 2);
    eq('Month report: coupons counted apart', rep.weeks[0].coupons, 3);
    eq('Month report: manual entries', rep.total.manual, 1);
    eq('Month report: average per day with meals', rep.total.average, 1.3);
    eq('Month report: five weeks in December 2026', rep.weeks.length, 5);
    var part = C.monthReport([], {}, '2026-12', '2026-12-09');
    eq('Month report: days to come are left out', part.days.length, 9);
    eq('Month report: February length', C.monthReport([], {}, '2027-02', '2027-12-31').days.length, 28);
    var paid = function (d, price, st) { return { mealDate: d, status: st || 'VALID', unitPrice: price }; };
    var bill = C.monthReport([
      paid('2026-12-01', 300), paid('2026-12-02', '300.00'), paid('2026-12-07', 400),
      paid('2026-12-07', 300, 'CANCELLED'), paid('2026-11-30', 300)
    ], { '2026-12-02': 5 }, '2026-12', '2026-12-31');
    eq('Month report: amount of the month', bill.total.amount, 1000);
    eq('Month report: amount of a week', bill.weeks[0].amount, 600);
    eq('Month report: coupons add no amount', bill.days[1].amount, 300);
    eq('Month report: meals per price', JSON.stringify(bill.rates), '[{"price":400,"served":1},{"price":300,"served":2}]');
    var part2 = C.pickDays(bill, new Set(['2026-12-07']));
    eq('Pick days: amount of the days kept', part2.total.amount, 600);
    eq('Pick days: only chosen days are listed', part2.days.map(function (d) { return d.date; }).join(), '2026-12-01,2026-12-02');
    eq('Pick days: a week left out disappears', part2.weeks.length, 1);
    eq('Pick days: price of a left-out day is not listed', JSON.stringify(part2.rates), '[{"price":300,"served":2}]');
    var late = C.pickDays(bill, new Set(['2026-12-01', '2026-12-02']));
    eq('Pick days: week numbers are kept', late.weeks[0].n, 2);
    ok('Pick days: nothing left out gives the full report', C.pickDays(bill, new Set()) === bill);
    eq('Pick days: nothing chosen gives zero', C.pickDays(bill, new Set(['2026-12-01', '2026-12-02', '2026-12-07'])).total.amount, 0);

    // ---- Special event meals ----
    var svcs = [
      { id: 'lunch', label: 'Lunch', isActive: true, providerId: 2 },
      { id: 'night', onlyDate: '2026-12-23', price: 300, providerId: 3, openToAll: true },
      { id: 'xmas', onlyDate: '2026-12-24', price: 700, providerId: 2, openToAll: true, replacesRegular: true }
    ];
    var ids = function (d) { return C.servicesForDay(svcs, d).map(function (s) { return s.id; }).join(); };
    eq('Ordinary day: lunch only', ids('2026-12-22'), 'lunch');
    eq('23 Dec: lunch and cultural night', ids('2026-12-23'), 'lunch,night');
    eq('24 Dec: special meal replaces lunch', ids('2026-12-24'), 'xmas');
    eq('After the event: lunch again', ids('2026-12-25'), 'lunch');
    var staff = { sourceCategory: 'Staff', employmentStatus: 'Active', accessOverride: 'BLOCKED' };
    ok('Blocked staff: no usual lunch', !C.computeServiceEligibility(staff, svcs[0]).eligible);
    ok('Blocked staff: served at a meal open to all', C.computeServiceEligibility(staff, svcs[1]).eligible);
    ok('Exited employee: never served', !C.computeServiceEligibility({ employmentStatus: 'Exited' }, svcs[1]).eligible);
    var due = C.amountByProvider([
      { mealDate: '2026-12-23', mealServiceId: 'lunch', unitPrice: 300, status: 'VALID' },
      { mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'VALID' },
      { mealDate: '2026-12-24', mealServiceId: 'xmas', unitPrice: 700, status: 'VALID' },
      { mealDate: '2026-12-24', mealServiceId: 'xmas', unitPrice: 700, status: 'CANCELLED' }
    ], svcs, [{ id: 2, name: 'AZ' }, { id: 3, name: 'B' }], ['2026-12-23', '2026-12-24']);
    eq('Amount per provider', due.map(function (r) { return r.name + ':' + r.served + ':' + r.amount; }).join(), 'AZ:2:1000,B:1:300');

    // ---- Finance / provider statement ----
    var st = C.statementTotals([
      { date: '2026-12-23', service: 'Lunch', provider: 'A', price: 300, served: 2 },
      { date: '2026-12-23', service: 'Night', provider: 'B', price: 300, served: 1 },
      { date: '2026-12-24', service: 'Xmas', provider: 'A', price: '700', served: '3' }
    ]);
    eq('Statement: total', st.total.served + '/' + st.total.amount, '6/3000');
    eq('Statement: per provider', st.providers.map(function (p) { return p.name + ':' + p.amount; }).join(), 'A:2700,B:300');
    eq('Statement: one line per day and meal', st.lines.length, 3);
    eq('Statement: empty month', C.statementTotals([]).total.amount, 0);

    // ---- Finance meal log ----
    var js = C.journalSummary([
      { employeeId: '1', price: 300, method: 'QR', status: 'VALID' },
      { employeeId: '1', price: '700', method: 'MANUAL_ID', status: 'VALID' },
      { employeeId: '2', price: 300, method: 'QR', status: 'CANCELLED' }
    ]);
    eq('Meal log: totals', [js.total.served, js.total.amount, js.total.manual, js.total.cancelled].join(), '2,1000,1,1');
    eq('Meal log: one line per employee served', js.employees.map(function (p) { return p.employeeId + ':' + p.served + ':' + p.amount; }).join(), '1:2:1000');

    // ---- Payment follow-up ----
    var bal = C.paymentBalances([{ id: 2, name: 'A', due: '1000' }, { id: 3, name: 'B', due: 300 }], [
      { providerId: 2, amount: '600' }, { providerId: 2, amount: 100, cancelled: true }, { providerId: 3, amount: 500 }
    ]);
    eq('Payments: cancelled ones do not count', bal[0].paid + '/' + bal[0].balance, '600/400');
    eq('Payments: overpayment gives a negative balance', bal[1].balance, -200);

    // ---- Manual entries awaiting HR ----
    var wait = [{ employeeId: '9', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, price: 300, status: 'PENDING' }];
    eq('Pending meal is not billed', C.billableSum(wait), 0);
    eq('Pending meal is not in the Finance totals', C.journalSummary(wait).total.served, 0);
    ok('Pending meal blocks a second one', !C.canServeMeal(wait, '9', '2026-12-23', 'night').allowed);

    // ---- End of the usual service ----
    ok('Service: open before 2 p.m., over from 2 p.m.', !C.serviceOver('2026-12-30', '2026-12-30', 13) && C.serviceOver('2026-12-30', '2026-12-30', 14));
    ok('Service: a past day is over at any hour', C.serviceOver('2026-12-29', '2026-12-30', 8) && !C.serviceOver('2026-12-31', '2026-12-30', 20));

    // ---- Special meals are reported apart from the usual lunch ----
    var svcs = [{ id: 'lunch', label: 'Lunch', onlyDate: null }, { id: 'night', label: 'Night', onlyDate: '2026-12-23', providerId: 4 }];
    var mix = [
      { employeeId: '1', mealDate: '2026-12-23', mealServiceId: 'lunch', unitPrice: 300, status: 'VALID' },
      { employeeId: '2', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'VALID', scanMethod: 'QR' },
      { employeeId: '3', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'VALID', scanMethod: 'MANUAL_ID' },
      { employeeId: '4', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'PENDING', scanMethod: 'MANUAL_ID' },
      { employeeId: '5', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'CANCELLED' }
    ];
    var sp = C.splitSpecial(mix, svcs);
    eq('Special meals: split from the usual ones', sp.regular.length + '/' + sp.special.length, '1/4');
    ok('Special meals: dated service is special, lunch is not', C.isSpecialService(svcs, 'night') && !C.isSpecialService(svcs, 'lunch'));
    var rep = C.specialReport(mix, svcs, [{ id: 4, name: 'Lolita' }], function (id) { return id === '2' ? 'Dyeing' : 'Weaving'; });
    eq('Special report: one block per special service', rep.length, 1);
    eq('Special report: served, manual, pending, cancelled', [rep[0].served, rep[0].manual, rep[0].pending, rep[0].cancelled].join(), '2,1,1,1');
    eq('Special report: only valid meals are billed', rep[0].amount, 600);
    eq('Special report: provider and departments', rep[0].provider + ':' + rep[0].byDept.map(function (d) { return d.dept + d.served; }).join(), 'Lolita:Dyeing1,Weaving1');

    // catch-up service is reported together with the service it replaces
    var svc2 = svcs.concat([{ id: 'catch', label: 'Catch-up', onlyDate: '2026-12-24', providerId: 4, excludesServiceId: 'night' }]);
    var mix2 = mix.concat([
      { employeeId: '6', mealDate: '2026-12-24', mealServiceId: 'catch', unitPrice: 300, status: 'VALID', scanMethod: 'QR' },
      { employeeId: '7', mealDate: '2026-12-24', mealServiceId: 'catch', unitPrice: 300, status: 'VALID', scanMethod: 'QR' }
    ]);
    var rep2 = C.specialReport(mix2, svc2, [{ id: 4, name: 'Lolita' }], function () { return 'Weaving'; });
    eq('Catch-up: one block with the original service', rep2.length + ':' + rep2[0].serviceId + ':' + rep2[0].label, '1:night:Night');
    eq('Catch-up: meals and amount of both days added', rep2[0].served + '/' + rep2[0].amount, '4/1200');
    eq('Catch-up: one line per day', rep2[0].parts.map(function (x) { return x.date + '=' + x.served; }).join(), '2026-12-23=2,2026-12-24=2');
    eq('Catch-up: manual entries per day', rep2[0].parts.map(function (x) { return x.manual; }).join(), '1,0');
    eq('Catch-up: both dates listed', rep2[0].dates.join(), '2026-12-23,2026-12-24');

    // people without a badge, added by HR
    eq('No badge: code read', JSON.stringify(C.guestOf('SB-ENTRETIEN-09')), '{"group":"ENTRETIEN","n":9}');
    ok('No badge: an employee is not a guest', C.guestOf('260195') === null && C.guestOf('SB-AUTRE-01') === null && C.guestOf(null) === null);
    var rep3 = C.specialReport(mix2.concat([
      { employeeId: 'SB-ENTRETIEN-01', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'VALID', scanMethod: 'MANUAL_ID' },
      { employeeId: 'SB-ENTRETIEN-02', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'VALID', scanMethod: 'MANUAL_ID' },
      { employeeId: 'SB-SECURITE-01', mealDate: '2026-12-23', mealServiceId: 'night', unitPrice: 300, status: 'VALID', scanMethod: 'MANUAL_ID' }
    ]), svc2, [{ id: 4, name: 'Lolita' }], function () { return 'Weaving'; });
    eq('No badge: counted and billed', rep3[0].served + '/' + rep3[0].amount, '7/2100');
    eq('No badge: apart from manual entries', rep3[0].noBadge + '/' + rep3[0].manual, '3/1');
    eq('No badge: one figure per group', rep3[0].guests.map(function (g) { return g.group + '=' + g.served; }).join(), 'ENTRETIEN=2,SECURITE=1');

    // statement: the catch-up day joins the original event
    var srows = [
      { date: '2026-12-22', service: 'Lunch', provider: 'Lolita', price: 300, served: 5, special: false },
      { date: '2026-12-23', service: 'Night', provider: 'Lolita', price: 300, served: 2, special: true },
      { date: '2026-12-24', service: 'Catch-up', provider: 'Lolita', price: 300, served: 1, special: true },
      { date: '2026-12-24', service: 'Xmas', provider: 'Sena', price: 700, served: 1, special: true }
    ];
    var xsvc = svc2.concat([{ id: 'xm', label: 'Xmas', onlyDate: '2026-12-24' }]);
    var mrows = C.mergeCatchupRows(srows, xsvc), mst = C.statementTotals(mrows.filter(function (r) { return r.special; }));
    eq('Statement: catch-up joined to its event', mst.lines.map(function (l) { return l.service + ':' + l.served + ':' + (l.days ? l.days.join('+') : l.date); }).join(), 'Night:3:2026-12-23+2026-12-24,Xmas:1:2026-12-24');
    eq('Statement: total unchanged by the join', C.statementTotals(mrows).total.amount, C.statementTotals(srows).total.amount);
    eq('Statement: usual rows untouched', mrows.filter(function (r) { return !r.special; }).length, 1);

    eq('Journal: catch-up listed under its event', JSON.stringify(C.catchupLabels(svc2)), '{"Catch-up":"Night"}');

    // ---- period of an export ----
    var per = function (a, b, o) { var p = C.checkPeriod(a, b, o); return p.error || [p.from, p.to, p.days].join(); };
    eq('Export: a single day', per('2026-12-30', '2026-12-30', { max: '2026-12-30' }), '2026-12-30,2026-12-30,1');
    eq('Export: dates given in reverse order', per('2026-12-30', '2026-11-26'), '2026-11-26,2026-12-30,35');
    eq('Export: days to come are left out', per('2026-12-29', '2027-01-15', { max: '2026-12-30' }), '2026-12-29,2026-12-30,2');
    eq('Export: kept inside the month', per('2026-11-20', '2026-12-05', { min: '2026-12-01', max: '2026-12-30' }), '2026-12-01,2026-12-05,5');
    eq('Export: a date is missing', per('', '2026-12-30'), 'MISSING');
    eq('Export: outside the allowed days', per('2026-10-01', '2026-10-05', { min: '2026-12-01' }), 'OUTSIDE');
    eq('Export: too long', per('2026-01-01', '2026-12-30', { limit: 92 }) + per('2026-01-01', '2026-04-02', { limit: 92 }), 'TOO_LONG2026-01-01,2026-04-02,92');
    eq('Export: months of a period', C.monthsBetween('2026-11-26', '2027-01-02').join(), '2026-11,2026-12,2027-01');

    // ---- permissions ----
    eq('Roles: canteen agent rights', C.rolePerms('SCANNER').length, 12);
    ok('Roles: only finance records payments', C.rolePerms('FINANCE_VIEWER').indexOf('payments.create') >= 0 && C.rolePerms('HR_ADMIN').indexOf('payments.create') < 0);
    eq('Roles: an unknown role has no right', C.rolePerms('X').length, 0);
    ok('Roles: provider rights are all allowed for a provider', C.rolePerms('PROVIDER_VIEWER').every(function (k) { return C.PERMISSIONS.some(function (p) { return p[0] === k && p[2]; }); }));
    eq('Matrix: a right brings its screen', C.togglePerm([], 'coupons.create', true).sort().join(), 'coupons.create,coupons.view');
    eq('Matrix: removing the screen removes its rights', C.togglePerm(['scanner.view', 'meals.scan', 'journal.view'], 'scanner.view', false).join(), 'journal.view');
    ok('Matrix: every needed right exists', C.PERMISSIONS.every(function (p) { var n = C.permNeeds(p[0]); return !n || C.PERMISSIONS.some(function (q) { return q[0] === n; }); }));
    ok('Matrix: the four roles hold the screen of each right', ['HR_ADMIN', 'SCANNER', 'FINANCE_VIEWER', 'PROVIDER_VIEWER'].every(function (r) { var l = C.rolePerms(r); return l.every(function (k) { var n = C.permNeeds(k); return !n || l.indexOf(n) >= 0; }); }));
    eq('Account: added and removed rights', C.effectivePerms(['a', 'b'], ['c', 'a'], ['b']).join(), 'a,c');
    eq('Account: each state counted once', ['OPEN', 'SUSPENDED', 'NONE', 'REVOKED', 'EXPIRED', 'INVITED', 'SCHEDULED'].map(C.accountGroup).join(), 'with,suspended,without,without,without,without,without');
    var n0 = new Date('2026-12-30T10:00:00Z');
    ok('Expiry: warned within 7 days only', C.expiresSoon('2027-01-06T09:00:00Z', n0) && !C.expiresSoon('2027-01-06T11:00:00Z', n0) && !C.expiresSoon('2026-12-30T09:00:00Z', n0) && !C.expiresSoon(null, n0));
    var ag = C.parseAgent('Mozilla/5.0 (Linux; Android 14; SM-A15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36');
    eq('Device: Android phone', [ag.type, ag.os, ag.browser].join(), 'phone,Android,Chrome');
    ag = C.parseAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0');
    eq('Device: Windows computer', [ag.type, ag.os, ag.browser].join(), 'computer,Windows,Edge');
    eq('Device: nothing invented', JSON.stringify(C.parseAgent('')), '{"type":"","os":"","browser":""}');

    // ---- QR token shape ----
    var tok = C.genQrToken();
    ok('QR token has NTB-CAN prefix & 5 groups', /^NTB-CAN-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(tok));
    ok('Two tokens differ', C.genQrToken() !== C.genQrToken());
    ok('Token reference hides the middle', C.tokenReference(tok).indexOf('••••') !== -1);

    var passed = results.filter(function (r) { return r.pass; }).length;
    return { total: results.length, passed: passed, failed: results.length - passed, results: results };
  }

  root.CanteenTests = { run: run };
})(typeof self !== 'undefined' ? self : this);
