// ═══════════════════════════════════════════════════════════════
// متحكّم استبانة جالوب Q12 لجودة بيئة العمل (v170)
// جداول مستقلّة تماماً: gallup_responses, gallup_locks, gallup_windows
// مبادئ: إجابة الموظّف دفعةً واحدةً ثمّ قفل لا تعديل؛ تحليل مجمّع بلا هوية؛
//        فتح/إغلاق لكل نطاق (فرع/إدارة) ولكل فصل من مدير النظام؛ حدّ عيّنة 50%.
// ═══════════════════════════════════════════════════════════════
const { db } = require('../db');
const perm = require('../config/permissions');

const NUM_Q = 12;                 // عدد أسئلة جالوب
const SAMPLE_MIN_RATIO = 0.5;     // الحدّ الأدنى للعيّنة الممثِّلة (50% من المطالَبين)
const NA = 5;                     // قيمة «لا ينطبق» (خارج الحساب)
// أوزان السلّم: 4=موافق بشدة(100%) .. 0=غير موافق بشدة(0%)؛ 5=لا ينطبق (مستبعَد)
const WEIGHT = { 0: 0, 1: 0.25, 2: 0.5, 3: 0.75, 4: 1 };

// النطاق المستخدَم في scope_key: الفرع للموظّف العاديّ، أو الإدارة لمنسوبي الإدارات.
// نعتمد حقل branch للمستخدم كمفتاح نطاق (مثل الرخصة المهنية). الإدارات الوظيفية
// يكون branch فيها اسم الإدارة، فينسجم المفتاح تلقائياً.
function scopeKeyOf(u) { return u.branch || ''; }

// ─────────────────────────────────────────────────────────────
// حالة النافذة لنطاقٍ وفصل
// ─────────────────────────────────────────────────────────────
function windowOpen(scopeKey, term) {
  const row = db.prepare('SELECT is_open FROM gallup_windows WHERE scope_key=? AND term=?').get(scopeKey, term);
  return !!(row && row.is_open);
}

// ─────────────────────────────────────────────────────────────
// 1) حالة الموظّف الحالي (هل يقيّم؟ لكلّ فصل: مفتوح؟ محفوظ/مقفول؟)
//    GET /api/gallup/status
// ─────────────────────────────────────────────────────────────
function getStatus(req, res) {
  const me = perm.loadUser(req.user.id);
  if (!me) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const respondent = perm.isGallupRespondent(me);
  const viewer = perm.isGallupViewerRole(me) || me.role === 'admin' || me.role === 'admin_assistant';
  const scopeKey = scopeKeyOf(me);

  const out = { respondent, viewer, scopeKey, terms: {} };
  for (const term of [1, 2]) {
    const locked = !!db.prepare('SELECT 1 FROM gallup_locks WHERE employee_id=? AND term=?').get(me.id, term);
    const answers = {};
    if (locked) {
      // نُعيد إجاباته هو فقط (ليراها للقراءة بعد القفل)
      for (const r of db.prepare('SELECT q_index, answer FROM gallup_responses WHERE employee_id=? AND term=?').all(me.id, term)) {
        answers[r.q_index] = r.answer;
      }
    }
    out.terms[term] = { open: windowOpen(scopeKey, term), locked, answers };
  }
  res.json(out);
}

// ─────────────────────────────────────────────────────────────
// 2) حفظ إجابة الموظّف — دفعةً واحدةً (كل الـ12)، ثمّ قفل لا تعديل
//    POST /api/gallup/:term   body: { answers: {0..11: 0..5} }
// ─────────────────────────────────────────────────────────────
function saveResponse(req, res) {
  const me = perm.loadUser(req.user.id);
  if (!me) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const term = Number(req.params.term) === 2 ? 2 : 1;

  // 1) يجب أن يكون من المطالَبين بالتقييم (لا المستثنين)
  if (!perm.canEvalGallup(me)) {
    return res.status(403).json({ error: 'هذا الحساب يطّلع على النتائج ولا يشارك في التقييم' });
  }
  // 2) يجب أن تكون النافذة مفتوحةً لنطاقه ولهذا الفصل
  if (!windowOpen(scopeKeyOf(me), term)) {
    return res.status(403).json({ error: 'التقييم غير مفتوح حاليّاً لهذا الفصل' });
  }
  // 3) لا تعديل بعد الحفظ النهائيّ
  if (db.prepare('SELECT 1 FROM gallup_locks WHERE employee_id=? AND term=?').get(me.id, term)) {
    return res.status(409).json({ error: 'سبق أن حفظت تقييمك لهذا الفصل ولا يمكن تعديله' });
  }

  // 4) تحقّق: كل الـ12 مُجابة بقيمةٍ صالحة (0..5)
  const answers = (req.body && req.body.answers) || {};
  const clean = [];
  for (let q = 0; q < NUM_Q; q++) {
    const v = Number(answers[q]);
    if (!Number.isInteger(v) || v < 0 || v > 5) {
      return res.status(400).json({ error: `الرجاء الإجابة عن جميع الأسئلة (السؤال ${q + 1})` });
    }
    clean.push(v);
  }

  const tx = db.transaction(() => {
    const ins = db.prepare('INSERT OR REPLACE INTO gallup_responses (employee_id,term,q_index,answer) VALUES (?,?,?,?)');
    clean.forEach((v, q) => ins.run(me.id, term, q, v));
    // قفل نهائيّ مع لقطة نطاق الموظّف وقت الحفظ (لتجميعٍ ثابت لاحقاً)
    db.prepare('INSERT OR REPLACE INTO gallup_locks (employee_id,term,branch,stage,saved_at) VALUES (?,?,?,?,datetime(\'now\'))')
      .run(me.id, term, me.branch || null, me.stage || null);
  });
  tx();
  res.json({ ok: true });
}

// ─────────────────────────────────────────────────────────────
// أدوات التحليل المجمّع (بلا هوية)
// ─────────────────────────────────────────────────────────────
// متوسط بندٍ واحد عبر مصفوفة إجابات (نستبعد «لا ينطبق»)
function itemAverage(answersForItem) {
  let sum = 0, n = 0;
  for (const a of answersForItem) {
    if (a === NA) continue;            // لا ينطبق: خارج الحساب
    if (WEIGHT[a] === undefined) continue;
    sum += WEIGHT[a]; n++;
  }
  return n ? { pct: sum / n, n } : { pct: null, n: 0 };
}

// يبني تحليل مجموعةٍ من الموظّفين (قائمة ids) لفصلٍ معيّن
function buildAnalysis(empIds, term, requiredCount) {
  // نجمع كل الإجابات المقفولة لهؤلاء في هذا الفصل
  if (!empIds.length) {
    return { respondents: 0, required: requiredCount, enough: false, items: null, overall: null,
             counts: null };
  }
  const place = empIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT r.employee_id, r.q_index, r.answer
       FROM gallup_responses r
       JOIN gallup_locks l ON l.employee_id=r.employee_id AND l.term=r.term
      WHERE r.term=? AND r.employee_id IN (${place})`
  ).all(term, ...empIds);

  // عدد المستجيبين الفعليّين (من أكملوا وقُفلوا)
  const respondentSet = new Set(rows.map(r => r.employee_id));
  const respondents = respondentSet.size;
  const enough = requiredCount > 0 && respondents >= Math.ceil(requiredCount * SAMPLE_MIN_RATIO);

  // توزيع الإجابات لكل بند (للعرض الجدوليّ: بشدة/موافق/محايد/غير موافق/بشدة/لا ينطبق)
  const perItem = Array.from({ length: NUM_Q }, () => []);
  const dist = Array.from({ length: NUM_Q }, () => ({ 4: 0, 3: 0, 2: 0, 1: 0, 0: 0, 5: 0 }));
  for (const r of rows) {
    if (r.q_index < 0 || r.q_index >= NUM_Q) continue;
    perItem[r.q_index].push(r.answer);
    dist[r.q_index][r.answer] = (dist[r.q_index][r.answer] || 0) + 1;
  }

  if (!enough) {
    // لا نكشف المتوسّطات دون الحدّ — فقط العدّ لإعلام المدير
    return { respondents, required: requiredCount, enough: false, items: null, overall: null, counts: dist };
  }

  const items = perItem.map(itemAverage);
  // المتوسّط العام = متوسّط متوسّطات البنود التي لها قيمة (كما في النموذج المرفق)
  const valid = items.filter(it => it.pct !== null);
  const overall = valid.length ? valid.reduce((s, it) => s + it.pct, 0) / valid.length : null;
  return { respondents, required: requiredCount, enough: true, items, overall, counts: dist };
}

// ─────────────────────────────────────────────────────────────
// 3) التحليل المجمّع لنطاق (مرحلة/فرع/إدارة/كامل) — بلا هوية
//    GET /api/gallup/analysis?term=1&branch=...&stage=...
//    التصفية بالفرع/المرحلة اختيارية؛ الصلاحية تُفحَص هرميّاً.
// ─────────────────────────────────────────────────────────────
function getAnalysis(req, res) {
  const actor = perm.loadUser(req.user.id);
  if (!actor) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const term = Number(req.query.term) === 2 ? 2 : 1;
  const fBranch = req.query.branch ? String(req.query.branch) : null;
  const fStage = req.query.stage ? String(req.query.stage) : null;

  // صلاحية الرؤية لهذا النطاق
  if (!perm.canViewGallupScope(actor, fBranch, fStage)) {
    return res.status(403).json({ error: 'لا تملك صلاحية الاطّلاع على هذا النطاق' });
  }

  // نحدّد المطالَبين بالتقييم ضمن النطاق (مقام الـ50%)
  const all = perm.loadAllUsers();
  const inScope = all.filter(u => {
    if (!perm.isGallupRespondent(u)) return false;        // الأدوار الستّة خارج المقام
    if (fBranch && u.branch !== fBranch) return false;
    if (fStage && u.stage !== fStage) return false;
    // غير المدير: نحصر النطاق بما يراه هرميّاً
    if (!perm.canViewGallupScope(actor, u.branch, u.stage)) return false;
    return true;
  });
  const empIds = inScope.map(u => u.id);
  const required = inScope.length;

  const analysis = buildAnalysis(empIds, term, required);
  res.json({ term, branch: fBranch, stage: fStage, ...analysis });
}

// ─────────────────────────────────────────────────────────────
// 4) خيارات التصفية المتاحة للمستخدم (فروع/مراحل ضمن نطاقه) — لبناء القوائم
//    GET /api/gallup/scopes
// ─────────────────────────────────────────────────────────────
function getScopes(req, res) {
  const actor = perm.loadUser(req.user.id);
  if (!actor) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!(perm.isGallupViewerRole(actor) || actor.role === 'admin' || actor.role === 'admin_assistant')) {
    return res.json({ branches: [], stages: {} });
  }
  const all = perm.loadAllUsers();
  const branches = new Set();
  const stagesByBranch = {};
  for (const u of all) {
    if (!perm.isGallupRespondent(u)) continue;
    if (!perm.canViewGallupScope(actor, u.branch, u.stage)) continue;
    if (u.branch) {
      branches.add(u.branch);
      if (u.stage) (stagesByBranch[u.branch] = stagesByBranch[u.branch] || new Set()).add(u.stage);
    }
  }
  const stages = {};
  for (const b of Object.keys(stagesByBranch)) stages[b] = [...stagesByBranch[b]];
  res.json({ branches: [...branches], stages });
}

// ─────────────────────────────────────────────────────────────
// 5) نوافذ جالوب — القراءة (لمدير النظام لعرض الحالة) والفتح/الإغلاق (admin)
//    GET  /api/gallup/windows
//    POST /api/gallup/windows   body: { scopeKey, term, isOpen }
// ─────────────────────────────────────────────────────────────
function getWindows(req, res) {
  const rows = db.prepare('SELECT scope_key, term, is_open, open_date, close_date FROM gallup_windows').all();
  const windows = {};
  for (const r of rows) {
    (windows[r.scope_key] = windows[r.scope_key] || {})[r.term] =
      { isOpen: !!r.is_open, openDate: r.open_date, closeDate: r.close_date };
  }
  res.json({ windows });
}

function setWindow(req, res) {
  // المسار محميّ بـ requireRole('admin') لكن نتحقّق دفاعيّاً
  const actor = perm.loadUser(req.user.id);
  if (!actor || !perm.isAdmin(actor)) return res.status(403).json({ error: 'غير مصرّح' });
  const { scopeKey, term, isOpen } = req.body || {};
  const t = Number(term) === 2 ? 2 : 1;
  if (!scopeKey) return res.status(400).json({ error: 'النطاق مطلوب' });
  const open = isOpen ? 1 : 0;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO gallup_windows (scope_key,term,is_open,open_date,close_date)
              VALUES (?,?,?,?,?)
              ON CONFLICT(scope_key,term) DO UPDATE SET
                is_open=excluded.is_open,
                open_date=CASE WHEN excluded.is_open=1 THEN ? ELSE gallup_windows.open_date END,
                close_date=CASE WHEN excluded.is_open=0 THEN ? ELSE gallup_windows.close_date END`)
    .run(String(scopeKey), t, open, open ? now : null, open ? null : now, now, now);
  res.json({ ok: true });
}

module.exports = {
  getStatus, saveResponse, getAnalysis, getScopes, getWindows, setWindow,
};
