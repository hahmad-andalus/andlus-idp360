// ═══════════════════════════════════════════════════════════════
// متحكّم خطط التطور المهني (IDP)
// ═══════════════════════════════════════════════════════════════
const { db } = require('../db');
const crypto = require('crypto');
const perm = require('../config/permissions');

// v153: عمود ملاحظات المتابع/المدير على بند الخطة. إضافة آمنة ومتكرّرة الاحتمال
//   (تُتجاهَل إن وُجد العمود) — فلا تكسر قاعدةً قائمة ولا تمسّ أيّ عمود آخر.
try { db.exec("ALTER TABLE idp_rows ADD COLUMN supervisor_note TEXT"); }
catch (e) { /* العمود موجود مسبقاً — لا شيء نفعله */ }

// GET /api/idps/:employeeId
function getIdp(req, res) {
  const empId = req.params.employeeId;
  const actor = perm.loadUser(req.user.id);
  const target = perm.loadUser(empId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!perm.canReadEmployee(actor, target)) return res.json({ idp: null, rows: [] });

  const head = db.prepare('SELECT * FROM idps WHERE employee_id = ?').get(empId);
  const rows = db.prepare('SELECT * FROM idp_rows WHERE employee_id = ? ORDER BY sort_order').all(empId);
  res.json({ idp: head || null, rows });
}

// v193: ذاكرةٌ خامٌ مشتركةٌ قصيرة للجدولين (تمنع تكرار المسح الثقيل الحاجب) — دون تغيير
//   منطق الرؤية إطلاقاً. الترشيح بـ canReadEmployee يبقى لكلّ طلبٍ كما في الأصل.
//   تُبطَل فوراً عند أيّ حفظ خطّة (saveIdp) فلا يتأخّر ظهور الجديد.
let _rawIdps = { at: 0, heads: null, rows: null };
const IDPS_CACHE_MS = 15000;
function invalidateIdpsCache() { _rawIdps = { at: 0, heads: null, rows: null }; }
function _loadRawIdps() {
  const now = Date.now();
  if (_rawIdps.heads && now - _rawIdps.at < IDPS_CACHE_MS) return _rawIdps;
  const heads = db.prepare('SELECT * FROM idps').all();
  const rows = db.prepare('SELECT * FROM idp_rows ORDER BY sort_order').all();
  _rawIdps = { at: now, heads, rows };
  return _rawIdps;
}

// GET /api/idps  — كل الخطط (للتقارير الإدارية) — مقصورة على نطاق القارئ
function listIdps(req, res) {
  const actor = perm.loadUser(req.user.id);
  const visible = new Set(
    perm.loadAllUsers().filter(u => perm.canReadEmployee(actor, u)).map(u => u.id)
  );

  const raw = _loadRawIdps();
  const heads = raw.heads.filter(h => visible.has(h.employee_id));
  const allRows = raw.rows.filter(r => visible.has(r.employee_id));
  const byEmp = {};
  heads.forEach(h => { byEmp[h.employee_id] = { ...h, plan: [] }; });
  allRows.forEach(r => {
    if (!byEmp[r.employee_id]) byEmp[r.employee_id] = { employee_id: r.employee_id, plan: [] };
    byEmp[r.employee_id].plan.push(mapRow(r));
  });
  res.json({ idps: byEmp });
}

// PUT /api/idps/:employeeId  — حفظ الخطة كاملة (رأس + بنود)
// body: { approved, approvedBy, approvedAt, needsBranchApproval, ..., plan:[rows] }
function saveIdp(req, res) {
  const empId = req.params.employeeId;
  const b = req.body || {};
  const plan = Array.isArray(b.plan) ? b.plan : [];

  // الخطة يكتبها صاحبها، أو متابعه/مديره المباشر، أو معتمِدها في السلسلة الهرمية
  const actor = perm.loadUser(req.user.id);
  const target = perm.loadUser(empId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!perm.canWriteIdp(actor, target)) {
    return res.status(403).json({ error: 'لا تملك صلاحية تعديل خطة هذا الموظف' });
  }

  const tx = db.transaction(() => {
    // رأس الخطة
    db.prepare(`INSERT INTO idps (employee_id, approved, approved_by, approved_at, needs_branch_approval, branch_approved_at, edit_unlocked, edit_unlocked_row, is_final, certificate, finance_approved, finance_approved_by, finance_approved_at, finance_approved_amount, branch_finance_approved, branch_finance_approved_by, branch_finance_approved_at, updated_at)
      VALUES (@employee_id,@approved,@approved_by,@approved_at,@needs_branch_approval,@branch_approved_at,@edit_unlocked,@edit_unlocked_row,@is_final,@certificate,@finance_approved,@finance_approved_by,@finance_approved_at,@finance_approved_amount,@branch_finance_approved,@branch_finance_approved_by,@branch_finance_approved_at,datetime('now'))
      ON CONFLICT(employee_id) DO UPDATE SET
        approved=@approved, approved_by=@approved_by, approved_at=@approved_at,
        needs_branch_approval=@needs_branch_approval, branch_approved_at=@branch_approved_at,
        edit_unlocked=@edit_unlocked, edit_unlocked_row=@edit_unlocked_row, is_final=@is_final, certificate=@certificate,
        finance_approved=@finance_approved, finance_approved_by=@finance_approved_by, finance_approved_at=@finance_approved_at, finance_approved_amount=@finance_approved_amount,
        branch_finance_approved=@branch_finance_approved, branch_finance_approved_by=@branch_finance_approved_by, branch_finance_approved_at=@branch_finance_approved_at, updated_at=datetime('now')`)
      .run({
        employee_id: empId,
        approved: b.approved ? 1 : 0,
        approved_by: b.approvedBy || null,
        approved_at: b.approvedAt || null,
        needs_branch_approval: b.needsBranchApproval ? 1 : 0,
        branch_approved_at: b.branchApprovedAt || null,
        edit_unlocked: b.editUnlocked ? 1 : 0,
        edit_unlocked_row: b.editUnlockedRow || null,
        is_final: b.isFinal ? 1 : 0,
        certificate: b.certificate ? JSON.stringify(b.certificate) : null,
        finance_approved: b.financeApproved ? 1 : 0,
        finance_approved_by: b.financeApprovedBy || null,
        finance_approved_at: b.financeApprovedAt || null,
        finance_approved_amount: (b.financeApprovedAmount != null ? b.financeApprovedAmount : null),
        branch_finance_approved: b.branchFinanceApproved ? 1 : 0,
        branch_finance_approved_by: b.branchFinanceApprovedBy || null,
        branch_finance_approved_at: b.branchFinanceApprovedAt || null,
      });

    // v194 (حرج): لا نحذف البنود حذفاً جارفاً. كان `DELETE FROM idp_rows WHERE employee_id`
    //   يُطلق ON DELETE CASCADE على impact_scores/impact_witnesses (row_id يشير لـidp_rows)،
    //   فيمحو قياس الأثر وشواهده في كلّ حفظ/اعتماد خطّة — فقدٌ صامتٌ للبيانات. الآن ندمج:
    //   نحتفظ بالبنود الباقية بمعرّفاتها (UPDATE في مكانها، فلا CASCADE)، نُدرج الجديدة،
    //   ونحذف فقط البنود المُزالة فعلاً. بذا يبقى row_id ثابتاً للبنود المستمرّة، فيبقى أثرها.
    const existingIds = new Set(
      db.prepare('SELECT id FROM idp_rows WHERE employee_id = ?').all(empId).map(r => r.id)
    );
    const keptIds = new Set();

    const upd = db.prepare(`UPDATE idp_rows SET
        cat=@cat, comp=@comp, need_source=@need_source, train_method=@train_method,
        program_name=@program_name, provider=@provider, url=@url, cost=@cost, hours=@hours,
        target_date=@target_date, eval_method=@eval_method, status=@status,
        supervisor_note=@supervisor_note, sort_order=@sort_order
      WHERE id=@id AND employee_id=@employee_id`);
    const ins = db.prepare(`INSERT INTO idp_rows
      (id, employee_id, cat, comp, need_source, train_method, program_name, provider, url, cost, hours, target_date, eval_method, status, supervisor_note, sort_order)
      VALUES (@id,@employee_id,@cat,@comp,@need_source,@train_method,@program_name,@provider,@url,@cost,@hours,@target_date,@eval_method,@status,@supervisor_note,@sort_order)`);

    plan.forEach((r, i) => {
      const rid = r.id || crypto.randomUUID();
      const row = {
        id: rid, employee_id: empId,
        cat: r.cat || null, comp: r.comp || null,
        need_source: r.needSource || null, train_method: r.trainMethod || null,
        program_name: r.programName || null, provider: r.provider || null,
        url: r.url || null, cost: r.cost || null, hours: r.hours || null,
        target_date: r.targetDate || null, eval_method: r.evalMethod || null,
        status: r.status || 'لم يتم التنفيذ',
        supervisor_note: (r.supervisorNote != null ? r.supervisorNote : null), // v153
        sort_order: i,
      };
      if (existingIds.has(rid)) upd.run(row);   // تحديثٌ في المكان — لا CASCADE على الأثر
      else ins.run(row);
      keptIds.add(rid);
    });

    // حذف البنود المُزالة فعلاً فقط (غير الموجودة في الخطة الجديدة).
    //   ملاحظة: حذفُ بندٍ مُزالٍ يمحو أثره عمداً (CASCADE) — وهو سلوكٌ صحيح: البند لم يعد موجوداً.
    const toDelete = [...existingIds].filter(id => !keptIds.has(id));
    if (toDelete.length) {
      const delStmt = db.prepare('DELETE FROM idp_rows WHERE id=? AND employee_id=?');
      for (const id of toDelete) delStmt.run(id, empId);
    }
  });
  tx();
  invalidateIdpsCache();   // v193: حفظٌ جديد → أبطِل الذاكرة ليظهر فوراً
  res.json({ ok: true });
}

// يحوّل صف قاعدة البيانات لصيغة الواجهة (camelCase)
function mapRow(r) {
  return {
    id: r.id, cat: r.cat, comp: r.comp, needSource: r.need_source,
    trainMethod: r.train_method, programName: r.program_name, provider: r.provider,
    url: r.url, cost: r.cost, hours: r.hours, targetDate: r.target_date,
    evalMethod: r.eval_method, status: r.status,
    supervisorNote: r.supervisor_note, // v153
  };
}

module.exports = { getIdp, listIdps, saveIdp, invalidateIdpsCache };
