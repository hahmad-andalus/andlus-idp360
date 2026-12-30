// ═══════════════════════════════════════════════════════════════
// متحكّم تقييم الأداء 360°
// يشمل: حفظ درجات كل طرف، منطق تقييم الزملاء المتعدّد وإخفاء الهوية
// ═══════════════════════════════════════════════════════════════
const { db } = require('../db');
const perm = require('../config/permissions');

const PEER_MIN_RATERS = 2;   // لا تظهر درجة الزملاء إلا بمُقيّمَين فأكثر

// هيكل تقييم فارغ — يُعاد لمن لا يملك صلاحية القراءة على هذا الموظف.
// (لا نُعيد 403 لأن الواجهة تحمّل تقييمات كل المستخدمين دفعةً واحدة،
//  فرفض واحد يُسقط التحميل كلّه. الفارغ = «لا شيء تراه هنا».)
const EMPTY_EVAL = () => ({
  eval: { self: {}, peer: {}, supervisor: {}, stage_mgr: {}, subordinate: {}, beneficiary: {} },
  peerCount: 0, subordinateCount: 0, beneficiaryCount: 0,
});

// ─── قراءة تقييم موظف (كل الأطراف) ───
// GET /api/evals/:employeeId
// تُعيد الدرجات منظّمة: { self:{comp:{idx:score}}, peer:{...avg}, supervisor:{...}, stage_mgr:{...} }
// مع peerRaters (التفصيل) فقط لمن يملك صلاحية (المديرون)
function getEmployeeEval(req, res) {
  const empId = req.params.employeeId;

  // صلاحية القراءة: صاحب البيانات، أو من له علاقة تقييم/إشراف عليه
  const actor = perm.loadUser(req.user.id);
  const target = perm.loadUser(empId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!perm.canReadEmployee(actor, target)) return res.json(EMPTY_EVAL());

  const rows = db.prepare('SELECT party, rater_id, round, comp_key, item_index, score FROM eval_scores WHERE employee_id = ?').all(empId);
  const wRows = db.prepare('SELECT party, comp_key, witness_text, file_name, file_type, file_data FROM eval_witnesses WHERE employee_id = ?').all(empId);
  res.json(buildEvalPayload(rows, canSeeRaterDetail(req.user.role), wRows));
}

// ─── قراءة تقييمات الجميع دفعةً واحدة ───
// GET /api/evals
// الواجهة كانت تُصدر طلباً لكل موظف (طلب + عدد الموظفين)، فصار التحميل الواحد
// يستهلك مئات الطلبات ويصطدم بحدّ المعدّل. هنا استعلام واحد للدرجات كلها ثم
// تجميعها في الذاكرة. المخرجات مطابقة تماماً لمخرجات المسار المفرد لكل موظف.
// v187: ذاكرة قصيرة للبيانات الخام المجمّعة (byEmp/wByEmp) — مستقلّة عن المستخدم.
//   كان كلّ تحميلٍ للداشبورد يمسح 500 ألف صفّ درجات + كلّ الشواهد من جديد ويحجب
//   الخادم المتزامن. عند دخول عدّة مستخدمين معاً، كلٌّ يكرّر المسح فيتجمّد الجميع.
//   نُجمّع مرّةً كلّ ثوانٍ قليلة ونُعيد الاستخدام؛ المرشّح (canReadEmployee) يبقى
//   لكلّ طلبٍ على حدة فلا تتسرّب الرؤية. يُبطَل عند أي حفظ درجات/شواهد.
let _rawCache = { at: 0, byEmp: null, wByEmp: null };
const RAW_CACHE_MS = 30000;   // v188: 30ث — يحدّ مسح 500 ألف صفّ إلى مرّتين/دقيقة مهما كثر المستخدمون
function invalidateEvalsCache() { _rawCache = { at: 0, byEmp: null, wByEmp: null }; if (_outCache) _outCache.clear(); }
function _loadRawEvals() {
  const now = Date.now();
  if (_rawCache.byEmp && now - _rawCache.at < RAW_CACHE_MS) return _rawCache;
  const rows = db.prepare('SELECT employee_id, party, rater_id, round, comp_key, item_index, score FROM eval_scores').all();
  const byEmp = new Map();
  for (const r of rows) {
    let list = byEmp.get(r.employee_id);
    if (!list) byEmp.set(r.employee_id, list = []);
    list.push(r);
  }
  // v169: الشواهد *بلا* file_data (قد يكون ميجابايتات base64)؛ علامة has_file فقط،
  //   وتُجلب بيانات الملفّ عند الطلب من المسار المفرد (نمط مرفقات الرخصة v148).
  const wAll = db.prepare(
    `SELECT employee_id, party, comp_key, witness_text, file_name, file_type,
            (file_data IS NOT NULL AND file_data <> '') AS has_file
       FROM eval_witnesses`
  ).all();
  const wByEmp = new Map();
  for (const w of wAll) {
    let list = wByEmp.get(w.employee_id);
    if (!list) wByEmp.set(w.employee_id, list = []);
    list.push(w);
  }
  _rawCache = { at: now, byEmp, wByEmp };
  return _rawCache;
}

// v188: ذاكرة للمخرجات المبنيّة والمسلسلة لكلّ actor، مرتبطةٌ بختم الذاكرة الخام.
//   كان كلّ طلبٍ يُعيد بناء حمولة 3586 موظّفاً ويُسلسل ~4.5م.ب على الخيط الواحد
//   (تحميلٌ أوّليّ + إعادات رسم + عدّة ألسنة لنفس المستخدم) → حجبٌ متكرّر للجميع.
//   نُسلسل مرّةً لكلّ actor ونُعيد النصّ الجاهز ما دامت الخام لم تتغيّر.
// v189: يبني byEmp/wByEmp لمجموعةٍ محدّدةٍ من الموظّفين فقط — مسحٌ مفهرسٌ (idx_eval_emp)
//   بدل مسح جدول الدرجات كاملاً (540 ألف صفّ ≈ 525ms يحجب الخيط). لنطاق فرع (120 موظّفاً)
//   يهبط إلى ~12ms، ولموظّفٍ عاديّ (نفسه فقط) إلى ~0.4ms.
function _loadScopedEvals(empIds) {
  const byEmp = new Map(), wByEmp = new Map();
  if (!empIds.length) return { byEmp, wByEmp };
  const CH = 800; // نقطّع IN لتفادي حدّ المتغيّرات في SQLite
  for (let i = 0; i < empIds.length; i += CH) {
    const slice = empIds.slice(i, i + CH);
    const place = slice.map(() => '?').join(',');
    for (const r of db.prepare(
      `SELECT employee_id, party, rater_id, round, comp_key, item_index, score
         FROM eval_scores WHERE employee_id IN (${place})`).all(...slice)) {
      let l = byEmp.get(r.employee_id); if (!l) byEmp.set(r.employee_id, l = []); l.push(r);
    }
    for (const w of db.prepare(
      `SELECT employee_id, party, comp_key, witness_text, file_name, file_type,
              (file_data IS NOT NULL AND file_data <> '') AS has_file
         FROM eval_witnesses WHERE employee_id IN (${place})`).all(...slice)) {
      let l = wByEmp.get(w.employee_id); if (!l) wByEmp.set(w.employee_id, l = []); l.push(w);
    }
  }
  return { byEmp, wByEmp };
}

const _outCache = new Map(); // actorId -> { rawAt, json }
function listAllEvals(req, res) {
  const actor = perm.loadUser(req.user.id);
  const canSeeDetail = canSeeRaterDetail(req.user.role);
  const isAdminActor = !!actor && (actor.role === 'admin' || actor.role === 'admin_assistant');

  // المدير/مساعده يرى الجميع: نستخدم الذاكرة الخام المشتركة (مسحٌ كاملٌ مرّتين/دقيقة).
  //   غيرهم يرى نطاقاً محدوداً: مسحٌ مفهرسٌ رخيصٌ لموظّفيه فقط — بلا حجبٍ للخادم.
  const raw = isAdminActor ? _loadRawEvals() : null;
  if (isAdminActor) {
    const cached = _outCache.get(req.user.id);
    if (cached && cached.rawAt === raw.at) {
      res.set('Content-Type', 'application/json; charset=utf-8');
      return res.send(cached.json);         // نصٌّ مُسلسلٌ جاهز — بلا إعادة بناء ولا سلسلة
    }
  }

  // من يحقّ لـ actor قراءته (الواجهة تُعامل الغائب كفارغ: evals[id] || {eval:_emptyEval()})
  const readable = [];
  for (const u of perm.loadAllUsers()) {
    if (u.role === 'admin') continue;                 // مدير النظام لا يُقيَّم
    if (!perm.canReadEmployee(actor, u)) continue;
    readable.push(u.id);
  }

  const { byEmp, wByEmp } = isAdminActor ? raw : _loadScopedEvals(readable);
  const evals = {};
  for (const id of readable) {
    evals[id] = buildEvalPayload(byEmp.get(id) || [], canSeeDetail, wByEmp.get(id) || [], true);
  }
  const json = JSON.stringify({ evals });
  if (isAdminActor) {
    if (_outCache.size > 200) _outCache.clear();
    _outCache.set(req.user.id, { rawAt: raw.at, json });
  }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(json);
}

const canSeeRaterDetail = (role) => ['stage_mgr', 'branch_mgr', 'admin'].includes(role);

// يبني ردّ التقييم من صفوف درجات موظف واحد (مصدر واحد للمنطق يشترك فيه المساران)
// witnessRows (اختياري): صفوف eval_witnesses لهذا الموظف — تُرفَق تحت __witnesses/__witnessFiles
// lite (v169): في التحميل الجماعيّ لا نُرسل بيانات الملفّ (base64) بل علامة hasFile فقط.
function buildEvalPayload(rows, canSeeDetail, witnessRows, lite) {
  const ANON = ['peer', 'subordinate', 'beneficiary'];
  const build = (roundRows) => {
    const result = { self:{}, peer:{}, supervisor:{}, stage_mgr:{}, subordinate:{}, beneficiary:{} };
    const raters = { peer:{}, subordinate:{}, beneficiary:{} };
    for (const r of roundRows) {
      if (ANON.includes(r.party)) {
        const R = raters[r.party];
        if (!R[r.rater_id]) R[r.rater_id] = {};
        if (!R[r.rater_id][r.comp_key]) R[r.rater_id][r.comp_key] = {};
        R[r.rater_id][r.comp_key][r.item_index] = r.score;
      } else {
        if (!result[r.party][r.comp_key]) result[r.party][r.comp_key] = {};
        result[r.party][r.comp_key][r.item_index] = r.score;
      }
    }
    ANON.forEach(p => { result[p] = computePeerAvg(raters[p]); });
    return { result, raters };
  };

  const r1 = build(rows.filter(r => (r.round || 1) === 1));
  const r2rows = rows.filter(r => r.round === 2);
  const result = r1.result;
  const raters = r1.raters;

  // v168: نُرفِق الشواهد (نصّاً وملفّاً) على الطرفين المعنيّين (المتابع/المدير المباشر)
  //   بالبنية التي تقرؤها الواجهة: result[party].__witnesses[comp__idx] و__witnessFiles.
  if (witnessRows && witnessRows.length) {
    for (const w of witnessRows) {
      const party = w.party;
      if (!result[party]) continue; // طرف غير معروف — تجاهل بأمان
      if (w.witness_text) {
        if (!result[party].__witnesses) result[party].__witnesses = {};
        result[party].__witnesses[w.comp_key] = w.witness_text;
      }
      // في الوضع lite (الجماعيّ): نُرسل علامة وجود الملفّ فقط (has_file) بلا بيانات،
      //   فتعرض الواجهة زرّ «فتح الملف» وتجلب البيانات عند الطلب. وإلا (المفرد) نُرسل البيانات.
      const hasFileLite = lite && w.has_file;
      const hasFileFull = !lite && w.file_data;
      if (hasFileLite || hasFileFull) {
        if (!result[party].__witnessFiles) result[party].__witnessFiles = {};
        result[party].__witnessFiles[w.comp_key] = lite
          ? { name: w.file_name || '', type: w.file_type || '', hasFile: true }
          : { name: w.file_name || '', type: w.file_type || '', data: w.file_data };
      }
    }
  }

  // ب-4: إن وُجدت درجات جولة ثانية، نضيفها تحت __r2 (نفس بنية الواجهة)
  if (r2rows.length) result.__r2 = build(r2rows).result;

  const payload = { eval: result };
  if (canSeeDetail) {
    payload.peerRaters = raters.peer;
    payload.subordinateRaters = raters.subordinate;
    payload.beneficiaryRaters = raters.beneficiary;
  }
  payload.peerCount = Object.keys(raters.peer).length;
  payload.subordinateCount = Object.keys(raters.subordinate).length;
  payload.beneficiaryCount = Object.keys(raters.beneficiary).length;
  return payload;
}

// حساب متوسط تقييمات الزملاء لكل بند (لا يظهر بند قيّمه أقل من الحد)
function computePeerAvg(peerRaters) {
  const raterIds = Object.keys(peerRaters);
  const result = {};
  const comps = new Set();
  raterIds.forEach(rid => Object.keys(peerRaters[rid]).forEach(ck => comps.add(ck)));
  comps.forEach(ck => {
    const byItem = {};
    raterIds.forEach(rid => {
      const cs = peerRaters[rid][ck] || {};
      Object.keys(cs).forEach(idx => {
        const v = Number(cs[idx]);
        if (v > 0) (byItem[idx] = byItem[idx] || []).push(v);
      });
    });
    const itemAvgs = {};
    Object.keys(byItem).forEach(idx => {
      const arr = byItem[idx];
      if (arr.length >= PEER_MIN_RATERS)
        itemAvgs[idx] = Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100;
    });
    if (Object.keys(itemAvgs).length) result[ck] = itemAvgs;
  });
  return result;
}

// ─── حفظ تقييم طرف ───
// POST /api/evals/:employeeId
// body: { party, scores:{comp:{idx:score}}, witnesses:{comp:text}, raterId? }
// للزملاء: raterId = المستخدم الحالي (يؤخذ من الرمز، لا يُوثق به من الطلب)
function saveEval(req, res) {
  const empId = req.params.employeeId;
  const { party, scores = {}, witnesses = {}, round = 1 } = req.body || {};
  // كل الأطراف الستّة مقبولة الآن (كان المرؤوسون/المستفيدون مرفوضين)
  if (!['self', 'peer', 'supervisor', 'stage_mgr', 'subordinate', 'beneficiary'].includes(party)) {
    return res.status(400).json({ error: 'طرف تقييم غير صالح' });
  }
  const rnd = Number(round) === 2 ? 2 : 1;

  // v168: الواجهة تُدرج الشواهد داخل كائن الدرجات نفسه (scores.__witnesses / scores.__witnessFiles)
  //   لأنّ الطبقة المباشرة ترسل كائن الطرف كاملاً كـ scores ولا تملأ req.body.witnesses.
  //   لذا نقرؤها من scores أولاً (ونقبل req.body.witnesses احتياطاً للتوافق).
  //   المفتاح هو «مفتاح الجدارة__رقم البند» ويُحفظ كما هو في عمود comp_key.
  const witnessText  = (scores && scores.__witnesses)     || witnesses || {};
  const witnessFiles = (scores && scores.__witnessFiles)  || {};
  // ننظّف الحقول الخاصّة من scores كي لا تُعامَل كجدارات في حلقة الإدراج أدناه
  if (scores) { delete scores.__witnesses; delete scores.__witnessFiles; }

  // صلاحية الكتابة: لا يُكتب طرف إلا من صاحب العلاقة الفعلية به.
  // (الواجهة تُخفي الأزرار، وهذا ما يمنع فعلاً عند استدعاء الـ API مباشرة.)
  const actor = perm.loadUser(req.user.id);
  const target = perm.loadUser(empId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!perm.canWriteEvalParty(actor, target, party)) {
    return res.status(403).json({ error: 'لا تملك صلاحية تقييم هذا الموظف بهذه الصفة' });
  }

  // الأطراف مجهولة الهوية متعددة المُقيّمين: نميّز بمُقيّم. البقية rater_id = null
  const ANON = ['peer', 'subordinate', 'beneficiary'];
  const raterId = ANON.includes(party) ? req.user.id : null;

  const tx = db.transaction(() => {
    // نحذف درجات هذا الطرف لنفس الجولة (وهذا المُقيّم للأطراف المجهولة) ثم نُدرج الجديدة
    if (ANON.includes(party)) {
      db.prepare('DELETE FROM eval_scores WHERE employee_id=? AND party=? AND rater_id=? AND round=?').run(empId, party, raterId, rnd);
    } else {
      db.prepare('DELETE FROM eval_scores WHERE employee_id=? AND party=? AND round=?').run(empId, party, rnd);
    }
    const ins = db.prepare('INSERT INTO eval_scores (employee_id,party,rater_id,round,comp_key,item_index,score) VALUES (?,?,?,?,?,?,?)');
    for (const comp of Object.keys(scores)) {
      for (const idx of Object.keys(scores[comp])) {
        const v = Number(scores[comp][idx]);
        if (v > 0) ins.run(empId, party, raterId, rnd, comp, Number(idx), v);
      }
    }
    // الشواهد (للمتابع/المدير المباشر) — الجولة الأولى فقط للتبسيط
    if ((party === 'supervisor' || party === 'stage_mgr') && rnd === 1) {
      // v168: نُعيد بناء شواهد هذا الطرف كاملةً (نحذف القديمة ثم نُدرج الواردة)
      //   كي يُحذف شاهدٌ أزاله المقيّم ولا يبقى عالقاً. يشمل النصّ والملفّ معاً.
      db.prepare('DELETE FROM eval_witnesses WHERE employee_id=? AND party=?').run(empId, party);
      const insW = db.prepare('INSERT OR REPLACE INTO eval_witnesses (employee_id,party,comp_key,witness_text,file_data,file_name,file_type) VALUES (?,?,?,?,?,?,?)');
      // نجمع كل المفاتيح التي لها نصّ أو ملفّ
      const keys = new Set([...Object.keys(witnessText || {}), ...Object.keys(witnessFiles || {})]);
      for (const key of keys) {
        const text = (witnessText && witnessText[key]) ? String(witnessText[key]) : '';
        const f = (witnessFiles && witnessFiles[key]) || null;
        const hasFile = !!(f && f.data);
        if (!text.trim() && !hasFile) continue; // لا نصّ ولا ملفّ ⇒ تجاهل
        insW.run(empId, party, key, text || null,
          hasFile ? f.data : null, hasFile ? (f.name || '') : null, hasFile ? (f.type || '') : null);
      }
    }
  });
  tx();
  // v188: لا نُبطل الذاكرة الخام هنا. تحت ضغط الاجتماع كان كلّ حفظٍ يُبطلها
  //   فيُعيد الطلب التالي مسح 500 ألف صفّ (4.5م.ب) ويحجب الخادم للجميع (تذبذب/تجميد).
  //   التحميل الجماعيّ /api/evals يتحمّل تأخّراً ≤ RAW_CACHE_MS، وبطاقة الموظّف المفتوحة
  //   تُحدَّث فوراً عبر المسار المفرد getEmployeeEval (بلا ذاكرة). فنترك TTL ينتهي طبيعيّاً.
  res.json({ ok: true });
}

// ─── v169: جلب ملفّ شاهد تقييمٍ واحد عند الطلب (لا يُحمَّل في الدفعة) ───
// GET /api/evals/:employeeId/witness-file?party=&key=
//   يُعيد { file: {name,type,data} | null }. مثل مرفق الرخصة: يُنقل عند الضغط فقط.
function getWitnessFile(req, res) {
  const empId = req.params.employeeId;
  const party = String(req.query.party || '');
  const key = String(req.query.key || '');
  const actor = perm.loadUser(req.user.id);
  const target = perm.loadUser(empId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!perm.canReadEmployee(actor, target)) {
    return res.status(403).json({ error: 'لا تملك صلاحية الاطّلاع على هذا الشاهد' });
  }
  const r = db.prepare(
    'SELECT file_name, file_type, file_data FROM eval_witnesses WHERE employee_id=? AND party=? AND comp_key=?'
  ).get(empId, party, key);
  const file = (r && r.file_data) ? { name: r.file_name || '', type: r.file_type || '', data: r.file_data } : null;
  res.json({ file });
}

// ─── قفل التقييم (حفظ نهائي = "تم") ───
// POST /api/evals/:employeeId/lock  body:{ party, raterId? }
function lockEval(req, res) {
  const empId = req.params.employeeId;
  const { party } = req.body || {};

  // القفل حفظ نهائي — نفس صلاحية الكتابة لذلك الطرف
  const actor = perm.loadUser(req.user.id);
  const target = perm.loadUser(empId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (!perm.canWriteEvalParty(actor, target, party)) {
    return res.status(403).json({ error: 'لا تملك صلاحية إغلاق تقييم هذا الموظف' });
  }

  const raterId = party === 'peer' ? req.user.id : null;
  const key = party === 'peer' ? `${empId}__peer__${raterId}` : `${empId}__${party}`;
  db.prepare('INSERT OR REPLACE INTO eval_locks (lock_key, locked_at) VALUES (?, datetime(\'now\'))').run(key);
  res.json({ ok: true, lockKey: key });
}

// ─── قراءة كل الأقفال (لحساب حالات "تم") ───
// GET /api/evals/locks
function getLocks(req, res) {
  const rows = db.prepare('SELECT lock_key, locked_at FROM eval_locks').all();
  const locks = {};
  rows.forEach(r => { locks[r.lock_key] = { lockedAt: r.locked_at }; });
  res.json({ locks });
}

module.exports = { getEmployeeEval, listAllEvals, saveEval, lockEval, getLocks, getWitnessFile, invalidateEvalsCache };
