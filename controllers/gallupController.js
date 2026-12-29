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
function scopeKeyOf(u) { return u.branch || ''; }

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

  if (!perm.canEvalGallup(me)) {
    return res.status(403).json({ error: 'هذا الحساب يطّلع على النتائج ولا يشارك في التقييم' });
  }
  if (!windowOpen(scopeKeyOf(me), term)) {
    return res.status(403).json({ error: 'التقييم غير مفتوح حاليّاً لهذا الفصل' });
  }
  if (db.prepare('SELECT 1 FROM gallup_locks WHERE employee_id=? AND term=?').get(me.id, term)) {
    return res.status(409).json({ error: 'سبق أن حفظت تقييمك لهذا الفصل ولا يمكن تعديله' });
  }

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
    db.prepare('INSERT OR REPLACE INTO gallup_locks (employee_id,term,branch,stage,saved_at) VALUES (?,?,?,?,datetime(\'now\'))')
      .run(me.id, term, me.branch || null, me.stage || null);
  });
  tx();
  res.json({ ok: true });
}

// ─────────────────────────────────────────────────────────────
// أدوات التحليل المجمّع (بلا هوية)
// ─────────────────────────────────────────────────────────────
function itemAverage(answersForItem) {
  let sum = 0, n = 0;
  for (const a of answersForItem) {
    if (a === NA) continue;
    if (WEIGHT[a] === undefined) continue;
    sum += WEIGHT[a]; n++;
  }
  return n ? { pct: sum / n, n } : { pct: null, n: 0 };
}

function buildAnalysis(empIds, term, requiredCount) {
  if (!empIds.length) {
    return { respondents: 0, required: requiredCount, enough: false, items: null, overall: null, counts: null };
  }
  const place = empIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT r.employee_id, r.q_index, r.answer
       FROM gallup_responses r
       JOIN gallup_locks l ON l.employee_id=r.employee_id AND l.term=r.term
      WHERE r.term=? AND r.employee_id IN (${place})`
  ).all(term, ...empIds);

  const respondentSet = new Set(rows.map(r => r.employee_id));
  const respondents = respondentSet.size;
  const enough = requiredCount > 0 && respondents >= Math.ceil(requiredCount * SAMPLE_MIN_RATIO);

  const perItem = Array.from({ length: NUM_Q }, () => []);
  const dist = Array.from({ length: NUM_Q }, () => ({ 4: 0, 3: 0, 2: 0, 1: 0, 0: 0, 5: 0 }));
  for (const r of rows) {
    if (r.q_index < 0 || r.q_index >= NUM_Q) continue;
    perItem[r.q_index].push(r.answer);
    dist[r.q_index][r.answer] = (dist[r.q_index][r.answer] || 0) + 1;
  }

  if (!enough) {
    return { respondents, required: requiredCount, enough: false, items: null, overall: null, counts: dist };
  }

  const items = perItem.map(itemAverage);
  const valid = items.filter(it => it.pct !== null);
  const overall = valid.length ? valid.reduce((s, it) => s + it.pct, 0) / valid.length : null;
  return { respondents, required: requiredCount, enough: true, items, overall, counts: dist };
}

// ─────────────────────────────────────────────────────────────
// 3) التحليل المجمّع لنطاق — بلا هوية
//    GET /api/gallup/analysis?term=1&branch=...&stage=...
// ─────────────────────────────────────────────────────────────
function getAnalysis(req, res) {
  const actor = perm.loadUser(req.user.id);
  if (!actor) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const term = Number(req.query.term) === 2 ? 2 : 1;
  const fBranch = req.query.branch ? String(req.query.branch) : null;
  const fStage = req.query.stage ? String(req.query.stage) : null;

  if (!perm.canViewGallupScope(actor, fBranch, fStage)) {
    return res.status(403).json({ error: 'لا تملك صلاحية الاطّلاع على هذا النطاق' });
  }

  const all = perm.loadAllUsers();
  const inScope = all.filter(u => {
    if (!perm.isGallupRespondent(u)) return false;
    if (fBranch && u.branch !== fBranch) return false;
    if (fStage && u.stage !== fStage) return false;
    if (!perm.canViewGallupScope(actor, u.branch, u.stage)) return false;
    return true;
  });
  const empIds = inScope.map(u => u.id);
  const required = inScope.length;

  const analysis = buildAnalysis(empIds, term, required);
  res.json({ term, branch: fBranch, stage: fStage, ...analysis });
}

// ─────────────────────────────────────────────────────────────
// 4) خيارات التصفية المتاحة للمستخدم (فروع/مراحل ضمن نطاقه)
//    GET /api/gallup/scopes
//    v172: تُحصَر صارمةً بما يراه actor هرميّاً — مدير المرحلة يحصل على
//          فرعه فقط ومراحله هو فقط (لا فروع/مراحل أخرى).
// ─────────────────────────────────────────────────────────────
function getScopes(req, res) {
  const actor = perm.loadUser(req.user.id);
  if (!actor) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!(perm.isGallupViewerRole(actor) || actor.role === 'admin' || actor.role === 'admin_assistant')) {
    return res.json({ branches: [], stages: {}, role: actor.role });
  }
  const all = perm.loadAllUsers();
  const branches = new Set();
  const stagesByBranch = {};
  for (const u of all) {
    if (!perm.isGallupRespondent(u)) continue;
    if (!perm.canViewGallupScope(actor, u.branch, u.stage)) continue; // الحصر الهرميّ الصارم
    if (u.branch) {
      branches.add(u.branch);
      if (u.stage) (stagesByBranch[u.branch] = stagesByBranch[u.branch] || new Set()).add(u.stage);
    }
  }
  const stages = {};
  for (const b of Object.keys(stagesByBranch)) stages[b] = [...stagesByBranch[b]];
  // v172: نُعلم الواجهة بدور المستخدم لتضبط سلوك التصفية (مدير المرحلة: مراحله فقط، لا «كل الفروع»)
  res.json({ branches: [...branches], stages, role: actor.role, stageScoped: actor.role === 'stage_mgr' });
}

// ─────────────────────────────────────────────────────────────
// 4ب) v173: ملخّص مجمّع لكل نطاق (فرع/إدارة) — صفٌّ لكل نطاق لكلّ فصل
//     لكلّ نطاق: عدد/نسبة المستجيبين + متوسّط الرضا (بعد تخطّي عينة 50%).
//     للمستثنين ومدير النظام/المساعد؛ محصورٌ بما يراه actor هرميّاً.
//     GET /api/gallup/summary?term=1
// ─────────────────────────────────────────────────────────────
function getSummary(req, res) {
  const actor = perm.loadUser(req.user.id);
  if (!actor) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!(perm.isGallupViewerRole(actor) || actor.role === 'admin' || actor.role === 'admin_assistant')) {
    return res.status(403).json({ error: 'لا تملك صلاحية الاطّلاع' });
  }
  const term = Number(req.query.term) === 2 ? 2 : 1;

  // v169: تحسين الأداء — نحسب الملخّص بمرورٍ واحد بلا استعلامٍ لكلّ نطاق.
  //   1) خريطة موظّف→نطاق، وعدد المطالَبين لكل نطاق (المقام).
  //   2) استعلامان فقط (الإجابات المقفولة + لا شيء آخر)، ثمّ تجميعٌ في الذاكرة.
  const all = perm.loadAllUsers();
  const empScope = new Map(); // empId -> scopeKey (للمطالَبين ضمن رؤية actor فقط)
  const required = new Map(); // scopeKey -> عدد المطالَبين
  for (const u of all) {
    if (!perm.isGallupRespondent(u)) continue;
    if (!perm.canViewGallupScope(actor, u.branch, u.stage)) continue;
    const key = u.branch || '—';
    empScope.set(u.id, key);
    required.set(key, (required.get(key) || 0) + 1);
  }
  if (!required.size) return res.json({ term, rows: [] });

  // استعلامٌ واحد: كل الإجابات المقفولة لهذا الفصل (join locks). نرشّح بالموظّفين ضمن النطاق في الذاكرة.
  const resp = db.prepare(
    `SELECT r.employee_id AS eid, r.q_index AS q, r.answer AS a
       FROM gallup_responses r
       JOIN gallup_locks l ON l.employee_id=r.employee_id AND l.term=r.term
      WHERE r.term=?`
  ).all(term);

  // لكل نطاق: مجموعة المستجيبين + مجموع أوزان كل بند وعدده (لحساب المتوسّط العام)
  const agg = new Map(); // scopeKey -> { resp:Set, itemSum:[12], itemN:[12] }
  const ensure = (k) => {
    let e = agg.get(k);
    if (!e) agg.set(k, e = { resp: new Set(), itemSum: new Array(NUM_Q).fill(0), itemN: new Array(NUM_Q).fill(0) });
    return e;
  };
  for (const r of resp) {
    const key = empScope.get(r.eid);
    if (!key) continue;                 // موظّف خارج نطاق رؤية actor
    const e = ensure(key);
    e.resp.add(r.eid);
    if (r.q < 0 || r.q >= NUM_Q) continue;
    if (r.a === NA) continue;           // «لا ينطبق» خارج الحساب
    const w = WEIGHT[r.a];
    if (w === undefined) continue;
    e.itemSum[r.q] += w; e.itemN[r.q] += 1;
  }

  const rows = [];
  for (const [scopeKey, reqN] of required) {
    const e = agg.get(scopeKey);
    const respondents = e ? e.resp.size : 0;
    const enough = reqN > 0 && respondents >= Math.ceil(reqN * SAMPLE_MIN_RATIO);
    let overall = null;
    if (enough && e) {
      // متوسّط البنود التي لها إجابات (متوسّط المتوسّطات)
      let s = 0, c = 0;
      for (let q = 0; q < NUM_Q; q++) {
        if (e.itemN[q] > 0) { s += e.itemSum[q] / e.itemN[q]; c++; }
      }
      overall = c ? s / c : null;
    }
    rows.push({
      scopeKey, required: reqN, respondents,
      respondentPct: reqN ? Math.round((respondents / reqN) * 100) : 0,
      enough, overall,
    });
  }
  rows.sort((x, y) => String(x.scopeKey).localeCompare(String(y.scopeKey), 'ar'));
  res.json({ term, rows });
}

// ─────────────────────────────────────────────────────────────
// 5) نوافذ جالوب — القراءة والفتح/الإغلاق (admin)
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
  getStatus, saveResponse, getAnalysis, getScopes, getSummary, getWindows, setWindow,
};
