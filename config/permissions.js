// ═══════════════════════════════════════════════════════════════
// صلاحيات مستوى الكائن (من يحقّ له التصرّف في بيانات مَن)
//
// القواعد هنا منقولة حرفياً من نموذج الواجهة (AndlusIDP360.jsx):
//   getEvalModel / EVAL_RELATIONS / getEvaluators / PLAN_APPROVAL
// حتى لا يفترق الخادم عن الواجهة. أي تعديل في الواجهة يجب أن يُقابله
// تعديل هنا — فالواجهة تُخفي الأزرار، وهذا الملف هو ما يمنع فعلاً.
// ═══════════════════════════════════════════════════════════════
const { db } = require('../db');

// ─────────────────────────────────────────────────────────────
// تحميل المستخدمين بصيغة الواجهة (camelCase)
// ─────────────────────────────────────────────────────────────
// v119: نقرأ أيضاً حقلَي المشرف التعليمي للمسار العالمي (الدور + الربط الصريح)
const USER_COLS = 'id, name, role, role_subtype, job, branch, stage, supervisor_id, stage_manager_id, is_edu_supervisor_role, edu_supervisor_id';

function norm(r) {
  return {
    id: r.id, name: r.name, role: r.role, roleSubtype: r.role_subtype || null,
    job: r.job || null, branch: r.branch || null, stage: r.stage || null,
    supervisorId: r.supervisor_id || null, stageManagerId: r.stage_manager_id || null,
    isEduSupervisorRole: !!r.is_edu_supervisor_role,   // v119: حامل دور المشرف التعليمي (المسار العالمي)
    eduSupervisorId: r.edu_supervisor_id || null,       // v119: ربط المختص بمشرفه التعليمي
  };
}

function loadUser(id) {
  if (!id) return null;
  const r = db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).get(id);
  return r ? norm(r) : null;
}

// قائمة المستخدمين تُطلب مرات كثيرة في الطلب الواحد (تحميل كل التقييمات)،
// فنحتفظ بها لثوانٍ قليلة لتفادي إعادة القراءة مع كل نداء.
let _cache = { at: 0, rows: null };
const CACHE_MS = 5000;
function loadAllUsers() {
  const now = Date.now();
  if (_cache.rows && now - _cache.at < CACHE_MS) return _cache.rows;
  const rows = db.prepare(`SELECT ${USER_COLS} FROM users`).all().map(norm);
  _cache = { at: now, rows };
  return rows;
}
// تُستدعى بعد أي تعديل على المستخدمين
function invalidateUserCache() { _cache = { at: 0, rows: null }; _bsCache = { at: 0, b: new Map(), s: new Map(), peers: new Set() }; }

// v186/v187: ذاكرة قصيرة لجداولٍ تُستعلَم صفّاً صفّاً داخل حلقاتٍ على كل المستخدمين:
//   • user_branches/user_stages (branchesOf/stagesOf) — تحليل/ملخّص جالوب.
//   • peer_assignments (isPeerOf) — canReadEmployee داخل listAllEvals على 3586 موظّفاً.
//   كان كلٌّ منها استعلام قاعدةٍ لكلّ موظّف = آلاف الاستعلامات المتزامنة تُجمّد
//   الخادم أحاديّ الخيط للجميع (502 على /api/evals). نحمّلها دفعةً واحدةً ونخزّنها
//   بنفس نافذة CACHE_MS. peers مجموعةٌ بمفتاح «target|actor».
let _bsCache = { at: 0, b: new Map(), s: new Map(), peers: new Set() };
function _loadBS() {
  const now = Date.now();
  if (_bsCache.at && now - _bsCache.at < CACHE_MS) return _bsCache;
  const b = new Map(), s = new Map(), peers = new Set();
  for (const r of db.prepare('SELECT user_id, branch FROM user_branches').all()) {
    (b.get(r.user_id) || b.set(r.user_id, []).get(r.user_id)).push(r.branch);
  }
  for (const r of db.prepare('SELECT user_id, stage FROM user_stages').all()) {
    (s.get(r.user_id) || s.set(r.user_id, []).get(r.user_id)).push(r.stage);
  }
  for (const r of db.prepare('SELECT employee_id, peer_id FROM peer_assignments').all()) {
    peers.add(r.employee_id + '|' + r.peer_id);
  }
  _bsCache = { at: now, b, s, peers };
  return _bsCache;
}

// ─────────────────────────────────────────────────────────────
// نموذج التقييم لكل دور (منقول من الواجهة)
// ─────────────────────────────────────────────────────────────
function getEvalModel(u) {
  const role = u && u.role;
  const subtype = u && u.roleSubtype;
  if (role === 'employee') return 'employee';
  if (role === 'branch_ext') return 'branch_ext';
  if (role === 'specialist') return 'specialist';
  // المتابع الفني نوعان: الوكيل-كمتابع يُقيَّم كالقيادي، والمشرف المختص (الافتراضي) كالمعلم
  if (role === 'supervisor') return subtype === 'deputy_role' ? 'leader' : 'employee';
  if (['exec', 'branch_mgr', 'stage_mgr', 'deputy', 'dept_mgr'].includes(role)) return 'leader';
  return 'employee';
}

// ─────────────────────────────────────────────────────────────
// خريطة من يقيّم من (مرؤوسون/مستفيدون) — منقولة من الواجهة
// ─────────────────────────────────────────────────────────────
const sameBranch = (a, b) => !!a.branch && a.branch === b.branch;
const sameStage = (a, b) => !!a.stage && a.stage === b.stage;
const isAdminStaff = (u) => u.role === 'employee' && (u.roleSubtype === 'admin_staff' || /إداري|موجه|مراقب|رائد|قبول/.test(u.job || ''));

const EVAL_RELATIONS = {
  'exec/ceo':             (t, c) => c.role === 'dept_mgr',
  'exec/edu_head':        (t, c) => c.role === 'branch_mgr' || (c.role === 'dept_mgr' && c.roleSubtype === 'edu_excellence'),
  'exec/admin_head':      (t, c) => c.role === 'dept_mgr' && c.roleSubtype !== 'edu_excellence' && c.roleSubtype !== 'org_excellence',
  'exec/excellence_head': (t, c) => c.role === 'specialist' && c.roleSubtype === 'org_excellence',
  'branch_mgr':           (t, c) => sameBranch(t, c) && (c.role === 'stage_mgr' || c.role === 'branch_ext'),
  'stage_mgr':            (t, c) => (sameBranch(t, c) && sameStage(t, c) && (c.role === 'deputy' || isAdminStaff(c))) || (sameBranch(t, c) && c.role === 'supervisor' && c.roleSubtype === 'specialist'),
  'deputy/students':      (t, c) => sameBranch(t, c) && sameStage(t, c) && isAdminStaff(c),
  'deputy/edu':           (t, c) => sameBranch(t, c) && c.role === 'supervisor' && c.roleSubtype === 'specialist',
  'deputy/general':       (t, c) => sameBranch(t, c) && c.role === 'supervisor' && c.roleSubtype === 'specialist',
  'dept_mgr':             (t, c) => (c.role === 'specialist' && c.roleSubtype === t.roleSubtype) || (c.role === 'branch_ext' && c.roleSubtype === t.roleSubtype),
  'branch_ext':           (t, c) => sameBranch(t, c) && (c.role === 'stage_mgr' || c.role === 'deputy'),
  'specialist':           (t, c) => (c.role === 'branch_ext' && c.roleSubtype === t.roleSubtype) || c.role === 'stage_mgr' || c.role === 'deputy',
};

// هل actor من مُقيّمي target (كمرؤوس أو مستفيد)؟
function isEvaluatorOf(actor, target) {
  if (!actor || !target || actor.id === target.id) return false;
  const key = target.roleSubtype ? `${target.role}/${target.roleSubtype}` : target.role;
  const rule = EVAL_RELATIONS[key] || EVAL_RELATIONS[target.role];
  if (!rule) return false;
  return !!rule(target, actor);
}

// ─────────────────────────────────────────────────────────────
// سلسلة اعتماد الخطط — منقولة من الواجهة
// ─────────────────────────────────────────────────────────────
const PLAN_APPROVAL = {
  'deputy':                  (t, c) => c.role === 'stage_mgr' && c.branch === t.branch && (!t.stage || c.stage === t.stage),
  'supervisor/deputy_role':  (t, c) => c.role === 'stage_mgr' && c.branch === t.branch,
  'supervisor/specialist':   (t, c) => c.role === 'branch_ext' && c.roleSubtype === 'edu_excellence' && c.branch === t.branch,
  'supervisor':              (t, c) => c.role === 'branch_ext' && c.roleSubtype === 'edu_excellence' && c.branch === t.branch,
  'stage_mgr':               (t, c) => c.role === 'branch_mgr' && c.branch === t.branch,
  'branch_mgr':              (t, c) => c.role === 'exec' && c.roleSubtype === 'edu_head',
  'dept_mgr':                (t, c) => c.role === 'exec' && (t.roleSubtype === 'edu_excellence' ? c.roleSubtype === 'edu_head' : c.roleSubtype === 'admin_head'),
  'branch_ext':              (t, c) => c.role === 'dept_mgr' && c.roleSubtype === t.roleSubtype,
  'specialist':              (t, c) => c.role === 'dept_mgr' && c.roleSubtype === t.roleSubtype,
  'exec/edu_head':           (t, c) => c.role === 'exec' && c.roleSubtype === 'ceo',
  'exec/admin_head':         (t, c) => c.role === 'exec' && c.roleSubtype === 'ceo',
  'exec/excellence_head':    (t, c) => c.role === 'exec' && c.roleSubtype === 'ceo',
};

function isPlanApproverOf(actor, target) {
  if (!actor || !target || actor.id === target.id) return false;
  const key = target.roleSubtype ? `${target.role}/${target.roleSubtype}` : target.role;
  const rule = PLAN_APPROVAL[key] || PLAN_APPROVAL[target.role];
  if (!rule) return false;
  return !!rule(target, actor);
}

// ─────────────────────────────────────────────────────────────
// علاقات مباشرة من قاعدة البيانات
// ─────────────────────────────────────────────────────────────
// هل actor زميل مُقيّم لـ target؟ (peer_assignments: من يقيّم employee_id)
function isPeerOf(actorId, targetId) {
  // v187: من الذاكرة المجمّعة بدل استعلامٍ لكلّ موظّف (المفتاح: target|actor كترتيب العمود)
  return _loadBS().peers.has(targetId + '|' + actorId);
}

// كل فروع/مراحل المستخدم (المفرد + المتعدد)
function branchesOf(u) {
  const multi = _loadBS().b.get(u.id) || [];
  return [...new Set([...multi, ...(u.branch ? [u.branch] : [])])];
}
function stagesOf(u) {
  const multi = _loadBS().s.get(u.id) || [];
  return [...new Set([...multi, ...(u.stage ? [u.stage] : [])])];
}

const isAdmin = (u) => !!u && u.role === 'admin';
const isDirectSupervisor = (a, t) => !!t.supervisorId && t.supervisorId === a.id;
const isDirectManager = (a, t) => !!t.stageManagerId && t.stageManagerId === a.id;

// v83.1: «المسمّى الوظيفي يحكم» — الحقل الموثوق للتمييز هو job (لا role/roleSubtype/supervisorType).
// مشرف مختص حقيقي = مسمّاه «مشرف مختص»؛ الوكيل ذو صلاحية متابع مسمّاه يبدأ بـ«وكيل»/«مساعد إداري» فلا يُعدّ مشرفاً مختصاً.
const isSpecialistByJob = (u) => !!u && u.role === 'supervisor' && /مشرف مختص/.test(u.job || '') && !/وكيل|مساعد إداري|مساعد اداري/.test(u.job || '');

// v126: الإدارات المظلّة — إدارةٌ وظيفية تضمّ إداراتٍ فرعيةً مستقلّة.
//   «الخدمات المدرسية» مظلّة فوق [المرافق، المشتريات، الحركة والنقل].
//   مدير المظلّة يرى: أخصائيي/امتدادات نوعه المباشر + مديري الإدارات الفرعية
//   (dept_mgr بنوعٍ ضمن المظلّة) + كامل فرقهم (أخصائيين وامتدادات).
//   كلّ مدير فرعيّ يبقى يرى فريقه المستقلّ (نوعه فقط) عبر القاعدة العامة (السطر الأول في dept_mgr).
const UMBRELLA_SUBTYPES = { school_services: ['facilities', 'procurement', 'transport'] };
// هل النوع الفرعيّ sub يقع ضمن مظلّة المدير umb؟
const isUnderUmbrella = (umb, sub) => !!umb && !!sub && (UMBRELLA_SUBTYPES[umb] || []).includes(sub);

// ─────────────────────────────────────────────────────────────
// 1) الكتابة: حفظ درجات طرف معيّن
// ─────────────────────────────────────────────────────────────
// كل طرف لا يكتبه إلا صاحب العلاقة الفعلية. مدير النظام مستثنى (يدير النظام).
function canWriteEvalParty(actor, target, party) {
  if (!actor || !target) return false;
  if (isAdmin(actor)) return true;
  switch (party) {
    case 'self':        return actor.id === target.id;
    case 'peer':        return isPeerOf(actor.id, target.id);
    case 'supervisor':  return isDirectSupervisor(actor, target);
    case 'stage_mgr':
      // v127: مدير المظلّة يقيّم مديري إداراته الفرعية بطرف «المدير المباشر» (كأخصائييه).
      if (actor.role === 'dept_mgr' && target.role === 'dept_mgr' && isUnderUmbrella(actor.roleSubtype, target.roleSubtype)) return true;
      return isDirectManager(actor, target);
    case 'subordinate': return getEvalModel(target) === 'leader' && isEvaluatorOf(actor, target);
    case 'beneficiary': {
      const m = getEvalModel(target);
      return (m === 'branch_ext' || m === 'specialist') && isEvaluatorOf(actor, target);
    }
    default: return false;
  }
}

// ─────────────────────────────────────────────────────────────
// 2) القراءة: هل يرى actor بيانات target (تقييم/خطة/أثر)؟
// ─────────────────────────────────────────────────────────────
function canReadEmployee(actor, target) {
  if (!actor || !target) return false;
  if (isAdmin(actor)) return true;
  // v99: مساعد مدير النظام يرى كل الموظفين (قراءةً فقط) — مثل مدير النظام في العرض دون صلاحية التعديل.
  //      كان يسقط إلى default:false فلا يرى أيّ خطط، فتظهر عدّاداته فارغة/غير دقيقة.
  if (actor.role === 'admin_assistant') return true;
  if (actor.id === target.id) return true;
  if (isDirectSupervisor(actor, target) || isDirectManager(actor, target)) return true;
  if (isPeerOf(actor.id, target.id)) return true;
  if (isEvaluatorOf(actor, target)) return true;   // مرؤوس/مستفيد يقيّمه

  switch (actor.role) {
    case 'exec':        // الإدارة التنفيذية ترى ملخّصات المنظّمة
      return true;
    case 'branch_mgr':
      return branchesOf(actor).includes(target.branch);
    case 'stage_mgr':
    case 'deputy': {
      if (!branchesOf(actor).includes(target.branch)) return false;
      const sts = stagesOf(actor);
      return sts.length ? sts.includes(target.stage) : true;
    }
    case 'branch_ext': {
      // v83: الامتداد الفني يرى نطاقه غير المباشر.
      // المشرف التعليمي (edu_excellence): مشرفوه المختصون في فرعه + معلمو هؤلاء المشرفين (عبر supervisorId المتسلسل).
      // بقية الامتدادات الفنية: من يتبعهم فنيّاً مباشرةً (supervisorId) — مُغطّى أعلاه بـ isDirectSupervisor.
      if (actor.roleSubtype === 'edu_excellence') {
        const brs = branchesOf(actor);
        // 1) مشرف مختص (بالمسمّى الوظيفي) في فرع المشرف التعليمي — لا الوكيل ذو صلاحية المتابع
        if (isSpecialistByJob(target) && brs.includes(target.branch)) return true;
        // 2) معلم/إداري متابعه الفني مشرفٌ مختص (بالمسمّى) في فرع المشرف التعليمي
        if (target.role === 'employee' && target.supervisorId) {
          const sup = loadUser(target.supervisorId);
          if (sup && isSpecialistByJob(sup) && brs.includes(sup.branch)) return true;
        }
      }
      return false;
    }
    case 'dept_mgr': {
      // مدير إدارة وظيفية: أخصائيوها وامتداداتها (نفس النوع الفرعي)
      if (!!actor.roleSubtype && actor.roleSubtype === target.roleSubtype) return true;
      // v126: مدير المظلّة (مثل الخدمات المدرسية) يرى إداراته الفرعية كاملةً:
      //   • مديري الإدارات الفرعية أنفسهم (dept_mgr بنوعٍ ضمن المظلّة)،
      //   • وكلّ أخصائيي/امتدادات تلك الإدارات الفرعية (أيّ دور، نوعه ضمن المظلّة).
      if (isUnderUmbrella(actor.roleSubtype, target.roleSubtype)) return true;
      // v119: مدير التميز التعليمي (أهلي/أجنبي) يرى كامل وحدته الإشرافية في مساره:
      //   المشرفون التعليميون + مشرفوهم المختصون + معلمو هؤلاء المختصين.
      //   التمييز بالمسار: الأهلي (إدارته «التميز التعليمي») يرى المشرفين بالمسمّى؛
      //   الأجنبي (إدارته «التميز التعليمي الأجنبي») يرى حاملي دور المشرف التعليمي.
      if (actor.roleSubtype === 'edu_excellence') {
        const isIntl = (actor.branch || '').includes('الأجنبي');
        // هل u من المشرفين التعليميين ضمن هذا المسار؟
        const isEduSupInTrack = (u) => isIntl
          ? !!u.isEduSupervisorRole
          : (u.role === 'branch_ext' && u.roleSubtype === 'edu_excellence');
        // 1) المشرف التعليمي نفسه
        if (isEduSupInTrack(target)) return true;
        // هل هذا المشرف المختص ضمن مسار المدير؟
        //   • إن كان مربوطاً صراحةً (eduSupervisorId) → نحترم الربط حصراً (لا نلتقطه بالفرع).
        //   • إن لم يُربط → احتياطيّ للأهلي فقط: مختص في فرع أحد المشرفين التعليميين بالمسمّى.
        const specInTrack = (spec) => {
          if (spec.eduSupervisorId) {
            const edu = loadUser(spec.eduSupervisorId);
            return !!(edu && isEduSupInTrack(edu));
          }
          if (!isIntl) {
            return loadAllUsers().some(s => s.role === 'branch_ext' && s.roleSubtype === 'edu_excellence'
              && branchesOf(s).includes(spec.branch));
          }
          return false; // الأجنبي يعتمد الربط الصريح فقط
        };
        // 2) مشرف مختص ضمن المسار
        if (isSpecialistByJob(target)) return specInTrack(target);
        // 3) معلم متابعه الفني مشرفٌ مختص ضمن المسار
        if (target.role === 'employee' && target.supervisorId) {
          const sup = loadUser(target.supervisorId);
          if (sup && isSpecialistByJob(sup)) return specInTrack(sup);
        }
      }
      return false;
    }
    default:
      return false;
  }
}

// ─────────────────────────────────────────────────────────────
// 3) خطط التطوّر: من يعدّل خطة target؟
// ─────────────────────────────────────────────────────────────
function canWriteIdp(actor, target) {
  if (!actor || !target) return false;
  if (isAdmin(actor)) return true;
  if (actor.id === target.id) return true;                       // الموظف يخطّط لنفسه
  if (isDirectSupervisor(actor, target)) return true;            // المتابع الفني يعتمد
  if (isDirectManager(actor, target)) return true;               // المدير المباشر
  if (isPlanApproverOf(actor, target)) return true;              // سلسلة الاعتماد الهرمي
  // v90: المشرف التعليمي (branch_ext / edu_excellence) يعتمد فنيّاً خطط المشرفين المختصين (بالمسمّى)
  //      في كل الفروع التي يدعمها — نطاق الكتابة يطابق نطاق القراءة (ما يراه يعتمده).
  //      كان الاعتماد يرتدّ لأنّ السيرفر يرفض الحفظ (لا حالة للمشرف التعليمي هنا) فيعيده loadData للحالة القديمة.
  if (actor.role === 'branch_ext' && actor.roleSubtype === 'edu_excellence') {
    const brs = branchesOf(actor);
    // المختص المربوط صراحةً لمشرفٍ آخر لا يعتمده هذا المشرف (يحترم الربط)
    if (isSpecialistByJob(target) && !target.eduSupervisorId && brs.includes(target.branch)) return true;
  }
  // v119: المختص المربوط صراحةً (eduSupervisorId) يعتمده مشرفه التعليمي المربوط —
  //       ولو كان حاملَ دورٍ ممنوح (المسار العالمي) لا مشرفاً بالمسمّى.
  if (isSpecialistByJob(target) && target.eduSupervisorId && target.eduSupervisorId === actor.id
      && (actor.isEduSupervisorRole || (actor.role === 'branch_ext' && actor.roleSubtype === 'edu_excellence'))) {
    return true;
  }
  // مدير المرحلة: يعتمد ماليّاً لموظفي مرحلته في فرعه (حتى إن لم يُضبط stageManagerId)
  if (actor.role === 'stage_mgr' && actor.branch === target.branch && actor.stage === target.stage) return true;
  if (actor.role === 'branch_mgr' && branchesOf(actor).includes(target.branch)) return true;
  // v127: مدير المظلّة يعتمد/يعدّل خطط مديري إداراته الفرعية (كأنّهم أخصائيوه المباشرون).
  //   يقتصر على المديرين الفرعيين أنفسهم (dept_mgr)؛ أمّا فرقهم فيعتمدها مديرهم الفرعيّ المباشر.
  if (actor.role === 'dept_mgr' && target.role === 'dept_mgr' && isUnderUmbrella(actor.roleSubtype, target.roleSubtype)) return true;
  return false;
}

// ─────────────────────────────────────────────────────────────
// 4) قياس الأثر: المتابع الفني للموظف (أو مدير النظام)
// ─────────────────────────────────────────────────────────────
function canWriteImpact(actor, target) {
  if (!actor || !target) return false;
  return isAdmin(actor) || isDirectSupervisor(actor, target);
}

// ─────────────────────────────────────────────────────────────
// 5) تعيين زملاء التقييم: إدارياً فقط (لا يختار الموظف من يقيّمه)
// ─────────────────────────────────────────────────────────────
function canManagePeers(actor, target) {
  if (!actor || !target) return false;
  if (isAdmin(actor)) return true;
  if (isDirectSupervisor(actor, target) || isDirectManager(actor, target)) return true;
  // المتابع الفني/المشرف المختص: يعيّن زملاء لموظفي مرحلته في فرعه (حتى إن لم يُضبط supervisorId)
  if ((actor.role === 'supervisor' || actor.role === 'branch_ext') && actor.branch === target.branch && (!actor.stage || actor.stage === target.stage)) return true;
  // مدير المرحلة: لموظفي مرحلته
  if (actor.role === 'stage_mgr' && actor.branch === target.branch && actor.stage === target.stage) return true;
  if (actor.role === 'branch_mgr' && branchesOf(actor).includes(target.branch)) return true;
  return false;
}

// ─────────────────────────────────────────────────────────────
// 6) طلبات التعديل: المتابع يطلب، والمدير/مدير الفرع يبتّ
// ─────────────────────────────────────────────────────────────
function canWriteEditRequest(actor, target) {
  if (!actor || !target) return false;
  if (isAdmin(actor)) return true;
  if (isDirectSupervisor(actor, target) || isDirectManager(actor, target)) return true;
  if (actor.role === 'branch_mgr' && branchesOf(actor).includes(target.branch)) return true;
  return false;
}

// ─────────────────────────────────────────────────────────────
// 7) استبانة جالوب (v170): من يقيّم ومن يرى التحليل المجمّع
// ─────────────────────────────────────────────────────────────
// المستثنَون من التقييم = الأدوار الستّة الإدارية التي تظهر لها النتائج المجمّعة فقط.
//   مدير المرحلة، مدير الفرع، مدير الإدارة الوظيفية، ومديرو الشؤون/الرئيس التنفيذي (exec بكل أنواعه).
//   وكلّ من عداهم يقيّم (المعلّم، الإداريّ، الأخصائيّ، الامتداد الفنيّ، المتابع الفنيّ، الوكيل...).
//   مدير النظام ومساعده: لا يقيّمان (يديران)، ويريان الكلّ.
const GALLUP_VIEWER_ROLES = ['stage_mgr', 'branch_mgr', 'dept_mgr', 'exec'];
function isGallupViewerRole(u) {
  return !!u && GALLUP_VIEWER_ROLES.includes(u.role);
}
// هل هذا الموظّف مطالَبٌ بتقييم جالوب؟ (الجميع إلّا الأدوار الستّة ومدير النظام ومساعده)
function isGallupRespondent(u) {
  if (!u) return false;
  if (u.role === 'admin' || u.role === 'admin_assistant') return false;
  if (isGallupViewerRole(u)) return false;
  return true;
}
// هل يحقّ لـ actor تقييم جالوب لنفسه؟ (الموظّف نفسه فقط، وهو من المطالَبين)
function canEvalGallup(actor) {
  return isGallupRespondent(actor);
}
// هل يرى actor التحليل المجمّع لنطاقٍ (فرع، مرحلة اختيارية)؟
//   مدير النظام/مساعده: الكلّ. والأدوار الستّة: ضمن نطاقها الهرميّ فقط.
//   v172: مدير المرحلة محصورٌ بفرعه ومراحله هو — لا يرى فرعاً آخر ولا مرحلةً ليست له.
function canViewGallupScope(actor, scopeBranch, scopeStage) {
  if (!actor) return false;
  if (isAdmin(actor) || actor.role === 'admin_assistant') return true;
  if (!isGallupViewerRole(actor)) return false; // غير المستثنين لا يرون تحليلاً
  switch (actor.role) {
    case 'exec':
      return true; // الإدارة التنفيذية ترى كل الفروع/الإدارات
    case 'branch_mgr':
      return !scopeBranch || branchesOf(actor).includes(scopeBranch);
    case 'stage_mgr': {
      // v172: مدير المرحلة — فرعه فقط، ومراحله هو فقط (لا تجميع فرعٍ كامل).
      //   يجب أن يكون النطاق محدَّداً بفرعٍ يتبعه، ومرحلةٍ من مراحله.
      const myBranches = branchesOf(actor);
      const myStages = stagesOf(actor);
      if (!scopeBranch) return false;                 // لا يرى «كل الفروع»
      if (!myBranches.includes(scopeBranch)) return false;
      if (myStages.length) {
        // له مراحل محدّدة: يجب أن تكون المرحلة المطلوبة إحداها
        if (!scopeStage) return false;                // لا يرى «كل مراحل الفرع»
        return myStages.includes(scopeStage);
      }
      // لا مراحل محدّدة له (نادر): نسمح بفرعه فقط
      return true;
    }
    case 'dept_mgr':
      // مدير الإدارة الوظيفية: نطاقه = إدارته (تُعامَل كفرع/نطاق في scope_key)
      return !scopeBranch || branchesOf(actor).includes(scopeBranch) || actor.branch === scopeBranch;
    default:
      return false;
  }
}

// رقم الهوية بيانات شخصية — لا يراه إلا من له نطاق إداري على الموظف
function canSeeNationalId(actor, target) {
  if (!actor || !target) return false;
  if (isAdmin(actor) || actor.role === 'admin_assistant' || actor.id === target.id) return true;
  if (['branch_mgr', 'stage_mgr', 'exec', 'dept_mgr'].includes(actor.role)) return canReadEmployee(actor, target);
  return false;
}

module.exports = {
  loadUser, loadAllUsers, invalidateUserCache,
  getEvalModel, isEvaluatorOf, isPlanApproverOf, isPeerOf,
  branchesOf, stagesOf, isAdmin,
  canWriteEvalParty, canReadEmployee, canWriteIdp, canWriteImpact,
  canManagePeers, canWriteEditRequest, canSeeNationalId,
  // v170: استبانة جالوب
  isGallupViewerRole, isGallupRespondent, canEvalGallup, canViewGallupScope,
};
