// ═══════════════════════════════════════════════════════════════
// وحدة الاتصال بقاعدة بيانات SQLite
// تستخدم better-sqlite3 (متزامن، سريع، مثالي لـ SQLite)
// ═══════════════════════════════════════════════════════════════
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

// مسار ملف قاعدة البيانات (قابل للتهيئة عبر متغيّر بيئة)
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'andlus.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');

// تهيئة المخطّط عند أول تشغيل (idempotent — آمن للتكرار)
function initSchema() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  console.log('✓ تمّت تهيئة مخطّط قاعدة البيانات');
}

// ─── ترحيل قاعدة البيانات (ترقية القواعد القديمة من نسخة سابقة) ───
// يعمل بأمان على القواعد القديمة والجديدة معاً (idempotent).
function migrate() {
  // 1) إضافة عمود role_subtype لجدول users إن لم يوجد
  const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!userCols.includes('role_subtype')) {
    db.exec('ALTER TABLE users ADD COLUMN role_subtype TEXT');
    console.log('✓ أُضيف عمود role_subtype إلى users');
  }
  // الرقم الوظيفي (4-5 أرقام)
  if (!userCols.includes('job_number')) {
    db.exec('ALTER TABLE users ADD COLUMN job_number TEXT');
    console.log('✓ أُضيف عمود job_number إلى users');
  }

  // 2) إعادة بناء users إذا كانت CHECK القديمة لا تقبل الأدوار الجديدة
  const userSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get()?.sql || '';
  if (!userSql.includes('branch_ext') || !userSql.includes('admin_assistant')) {
    rebuildUsers();
    console.log('✓ أُعيد بناء جدول users بالقيود الجديدة (يشمل admin_assistant)');
  }

  // 3) إعادة بناء eval_scores إذا كانت party CHECK لا تقبل الأطراف الجديدة
  const evalSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='eval_scores'").get()?.sql || '';
  if (!evalSql.includes('subordinate')) {
    rebuildEvalScores();
    console.log('✓ أُعيد بناء جدول eval_scores بالقيود الجديدة');
  } else {
    // الجدول يقبل الأطراف الجديدة لكن قد ينقصه عمود round (ب-4) → نعيد بناءه لإضافته
    const scoreCols = db.prepare('PRAGMA table_info(eval_scores)').all().map(c => c.name);
    if (!scoreCols.includes('round')) {
      rebuildEvalScores();
      console.log('✓ أُضيف عمود round إلى eval_scores');
    }
  }
  // 4) عمود certificate في جدول idps (للشهادة الاحترافية ضمن الخطة)
  const idpCols = db.prepare('PRAGMA table_info(idps)').all().map(c => c.name);
  if (!idpCols.includes('certificate')) {
    db.exec('ALTER TABLE idps ADD COLUMN certificate TEXT');
    console.log('✓ أُضيف عمود certificate إلى idps');
  }
  if (!idpCols.includes('is_final')) {
    db.exec('ALTER TABLE idps ADD COLUMN is_final INTEGER DEFAULT 0');
    console.log('✓ أُضيف عمود is_final إلى idps');
  }
  // الاعتماد المالي (مدير المرحلة) والنهائي (مدير الفرع)
  if (!idpCols.includes('finance_approved')) {
    db.exec('ALTER TABLE idps ADD COLUMN finance_approved INTEGER DEFAULT 0');
    db.exec('ALTER TABLE idps ADD COLUMN finance_approved_by TEXT');
    db.exec('ALTER TABLE idps ADD COLUMN finance_approved_at TEXT');
    db.exec('ALTER TABLE idps ADD COLUMN finance_approved_amount REAL');
    db.exec('ALTER TABLE idps ADD COLUMN branch_finance_approved INTEGER DEFAULT 0');
    db.exec('ALTER TABLE idps ADD COLUMN branch_finance_approved_by TEXT');
    db.exec('ALTER TABLE idps ADD COLUMN branch_finance_approved_at TEXT');
    console.log('✓ أُضيفت أعمدة الاعتماد المالي إلى idps');
  }
  // 5) عمود init_password في account_requests (كلمة المرور المبدئية)
  const arSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='account_requests'").get()?.sql;
  if (arSql) {
    const arCols = db.prepare('PRAGMA table_info(account_requests)').all().map(c => c.name);
    if (!arCols.includes('init_password')) {
      db.exec('ALTER TABLE account_requests ADD COLUMN init_password TEXT');
      console.log('✓ أُضيف عمود init_password إلى account_requests');
    }
  }

  // 6) توحيد أسماء المستخدمين (البريد) بحروف صغيرة — يمنع اختلاف حالة الأحرف عند الدخول
  try {
    const upper = db.prepare("SELECT id, username FROM users WHERE username <> lower(username)").all();
    if (upper.length) {
      const upd = db.prepare('UPDATE users SET username = ? WHERE id = ?');
      let done = 0;
      for (const r of upper) {
        const low = String(r.username).trim().toLowerCase();
        const clash = db.prepare('SELECT 1 FROM users WHERE username = ? AND id <> ?').get(low, r.id);
        if (!clash) { try { upd.run(low, r.id); done++; } catch (e) {} }
      }
      if (done) console.log(`✓ وُحّد ${done} اسم مستخدم بحروف صغيرة`);
    }
  } catch (e) { console.error('تعذّر توحيد أسماء المستخدمين:', e.message); }

  // 7) الرخصة المهنية (v104) — إنشاء الجدولين إن لم يوجدا (آمن على القواعد الحيّة، لا يمسّ بياناتٍ قائمة)
  db.exec(`CREATE TABLE IF NOT EXISTS licenses (
    employee_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    main_answer TEXT, sub_answer TEXT, the_date TEXT,
    att_name TEXT, att_type TEXT, att_data TEXT, updated_by TEXT, updated_at TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS license_windows (
    branch TEXT PRIMARY KEY, is_open INTEGER DEFAULT 0, open_date TEXT, close_date TEXT
  )`);
  console.log('✓ جداول الرخصة المهنية جاهزة (licenses, license_windows)');

  // 8) إشعارات «٧ أيّام على بدء البند» (v109) — جدول تتبّع لمنع تكرار الإشعار
  db.exec(`CREATE TABLE IF NOT EXISTS idp_reminders (
    row_id TEXT PRIMARY KEY, employee_id TEXT, target_date TEXT, sent_at TEXT DEFAULT (datetime('now'))
  )`);
  console.log('✓ جدول تذكيرات الخطط جاهز (idp_reminders)');

  // ───────────────────────────────────────────────────────────
  // 9) v119: المشرف التعليمي للمسار العالمي + شواهد قياس الأثر كملفّات
  //    آمن وidempotent — يُضيف الأعمدة فقط إن لم تكن موجودة، ولا يمسّ بياناتٍ قائمة.
  // ───────────────────────────────────────────────────────────
  // أ) عمودان في users: «دور المشرف التعليمي» (للمسار العالمي) + الربط الصريح
  const userCols2 = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!userCols2.includes('is_edu_supervisor_role')) {
    db.exec('ALTER TABLE users ADD COLUMN is_edu_supervisor_role INTEGER DEFAULT 0');
    console.log('✓ أُضيف عمود is_edu_supervisor_role إلى users');
  }
  if (!userCols2.includes('edu_supervisor_id')) {
    db.exec('ALTER TABLE users ADD COLUMN edu_supervisor_id TEXT');
    console.log('✓ أُضيف عمود edu_supervisor_id إلى users');
  }
  // ب) أعمدة الملفّ المرفوع في شواهد قياس الأثر (base64 data URL + اسم + نوع)
  const iwCols = db.prepare('PRAGMA table_info(impact_witnesses)').all().map(c => c.name);
  if (!iwCols.includes('file_name')) {
    db.exec('ALTER TABLE impact_witnesses ADD COLUMN file_name TEXT');
    db.exec('ALTER TABLE impact_witnesses ADD COLUMN file_type TEXT');
    db.exec('ALTER TABLE impact_witnesses ADD COLUMN file_data TEXT');
    console.log('✓ أُضيفت أعمدة ملفّ الشاهد إلى impact_witnesses');
  }

  // ───────────────────────────────────────────────────────────
  // 10) v168: شواهد تقييم الأداء كملفّات (نفس نهج قياس الأثر v119)
  //     آمن وidempotent — يُضيف الأعمدة فقط إن لم تكن موجودة، ولا يمسّ بياناتٍ قائمة.
  //     مفتاح الشاهد هو comp_key = «مفتاح الجدارة__رقم البند» (نفس ما ترسله الواجهة).
  // ───────────────────────────────────────────────────────────
  // أ) نضمن وجود الجدول (CREATE IF NOT EXISTS لا يمسّ جدولاً قائماً)
  db.exec(`CREATE TABLE IF NOT EXISTS eval_witnesses (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id   TEXT NOT NULL,
    party         TEXT NOT NULL,
    comp_key      TEXT NOT NULL,
    witness_text  TEXT,
    UNIQUE(employee_id, party, comp_key)
  )`);
  // ب) أعمدة الملفّ المرفوع في شواهد تقييم الأداء (base64 data URL + اسم + نوع)
  const ewCols = db.prepare('PRAGMA table_info(eval_witnesses)').all().map(c => c.name);
  if (!ewCols.includes('file_name')) {
    db.exec('ALTER TABLE eval_witnesses ADD COLUMN file_name TEXT');
    db.exec('ALTER TABLE eval_witnesses ADD COLUMN file_type TEXT');
    db.exec('ALTER TABLE eval_witnesses ADD COLUMN file_data TEXT');
    console.log('✓ أُضيفت أعمدة ملفّ الشاهد إلى eval_witnesses');
  }
  // ج) نضمن وجود فهرس فريد على (employee_id, party, comp_key) ليعمل INSERT OR REPLACE
  //    (قد يكون الجدول القديم بلا هذا القيد؛ الفهرس الفريد يكفي لتفعيل REPLACE).
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_witnesses_key ON eval_witnesses(employee_id, party, comp_key)');
  } catch (e) {
    // إن وُجدت صفوف مكرّرة قديمة تمنع الفهرس الفريد، نزيل التكرار ثم نُعيد المحاولة
    console.error('تعذّر إنشاء فهرس eval_witnesses الفريد، أحاول إزالة التكرار:', e.message);
    db.exec(`DELETE FROM eval_witnesses WHERE id NOT IN (
      SELECT MAX(id) FROM eval_witnesses GROUP BY employee_id, party, comp_key
    )`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_witnesses_key ON eval_witnesses(employee_id, party, comp_key)');
    console.log('✓ أُزيل تكرار eval_witnesses وأُنشئ الفهرس الفريد');
  }

  // ───────────────────────────────────────────────────────────
  // 11) v170: استبانة جالوب Q12 لجودة بيئة العمل (فصلان دراسيّان)
  //     جداول مستقلّة تماماً — لا تمسّ أيّ ميزة قائمة. idempotent.
  //     term: 1=الفصل الأول، 2=الفصل الثاني. q_index: 0..11.
  //     answer: 0=غير موافق بشدة، 1=غير موافق، 2=محايد، 3=موافق، 4=موافق بشدة، 5=لا ينطبق.
  //     النطاق (scope_key) = الفرع/الإدارة، تماماً كنمط license_windows.
  // ───────────────────────────────────────────────────────────
  // أ) إجابات الموظّفين — سجلّ لكل (موظّف، فصل، سؤال)
  db.exec(`CREATE TABLE IF NOT EXISTS gallup_responses (
    employee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    term        INTEGER NOT NULL CHECK(term IN (1,2)),
    q_index     INTEGER NOT NULL CHECK(q_index >= 0 AND q_index <= 11),
    answer      INTEGER NOT NULL CHECK(answer >= 0 AND answer <= 5),
    PRIMARY KEY (employee_id, term, q_index)
  )`);
  // ب) قفل الإكمال — صفّ واحد لكل (موظّف، فصل) يعني «حُفظ نهائيّاً ولا يُعدّل»
  db.exec(`CREATE TABLE IF NOT EXISTS gallup_locks (
    employee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    term        INTEGER NOT NULL CHECK(term IN (1,2)),
    branch      TEXT,                           -- نطاق الموظّف وقت الحفظ (لتجميعٍ ثابت)
    stage       TEXT,
    saved_at    TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (employee_id, term)
  )`);
  // ج) نوافذ الفتح/الإغلاق لكل نطاق (فرع/إدارة) ولكل فصل — يتحكّم بها مدير النظام
  db.exec(`CREATE TABLE IF NOT EXISTS gallup_windows (
    scope_key  TEXT NOT NULL,                   -- الفرع/الإدارة
    term       INTEGER NOT NULL CHECK(term IN (1,2)),
    is_open    INTEGER DEFAULT 0,               -- يُنشَر مغلقاً (0) افتراضياً
    open_date  TEXT,
    close_date TEXT,
    PRIMARY KEY (scope_key, term)
  )`);
  console.log('✓ جداول استبانة جالوب جاهزة (gallup_responses, gallup_locks, gallup_windows)');
}

function rebuildUsers() {
  // حرج: PRAGMA foreign_keys لا يتغيّر داخل معاملة (يُتجاهل بصمت). لذا نضبطه خارجها.
  // وإلا يبقى مفعّلاً، فـDROP TABLE users يُطلق ON DELETE CASCADE ويحذف الخطط والتقييمات المرتبطة!
  const fkWas = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');
  try {
    const tx = db.transaction(() => {
      db.exec(`
        CREATE TABLE users_new (
          id              TEXT PRIMARY KEY,
          username        TEXT UNIQUE NOT NULL,
          password_hash   TEXT NOT NULL,
          name            TEXT NOT NULL,
          national_id     TEXT,
          job_number      TEXT,
          role            TEXT NOT NULL CHECK(role IN ('admin','admin_assistant','exec','branch_mgr','stage_mgr','deputy','supervisor','dept_mgr','specialist','branch_ext','employee')),
          role_subtype    TEXT,
          job             TEXT,
          branch          TEXT,
          stage           TEXT,
          supervisor_type TEXT,
          supervisor_id   TEXT,
          stage_manager_id TEXT,
          created_at      TEXT DEFAULT (datetime('now')),
          updated_at      TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO users_new (id, username, password_hash, name, national_id, job_number, role, role_subtype, job, branch, stage, supervisor_type, supervisor_id, stage_manager_id, created_at, updated_at)
          SELECT id, username, password_hash, name, national_id, job_number, role, role_subtype, job, branch, stage, supervisor_type, supervisor_id, stage_manager_id, created_at, updated_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_role   ON users(role);
        CREATE INDEX IF NOT EXISTS idx_users_branch ON users(branch);
        CREATE INDEX IF NOT EXISTS idx_users_stage  ON users(stage);
        CREATE INDEX IF NOT EXISTS idx_users_super  ON users(supervisor_id);
        CREATE INDEX IF NOT EXISTS idx_users_stmgr  ON users(stage_manager_id);
      `);
    });
    tx();
  } finally {
    if (fkWas) db.pragma('foreign_keys = ON');   // نعيد الحالة الأصلية بعد المعاملة
  }
}

function rebuildEvalScores() {
  const fkWas = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');   // خارج المعاملة (وإلا يُتجاهل)
  try {
    const tx = db.transaction(() => {
      // نكتشف إن كان العمود round موجوداً في الجدول القديم لننقله أو نضع 1 افتراضياً
      const oldCols = db.prepare('PRAGMA table_info(eval_scores)').all().map(c => c.name);
      const hadRound = oldCols.includes('round');
      db.exec(`
        CREATE TABLE eval_scores_new (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          employee_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          party        TEXT NOT NULL CHECK(party IN ('self','peer','supervisor','stage_mgr','subordinate','beneficiary')),
          rater_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
          round        INTEGER NOT NULL DEFAULT 1,
          comp_key     TEXT NOT NULL,
          item_index   INTEGER NOT NULL,
          score        REAL NOT NULL CHECK(score >= 0 AND score <= 5),
          updated_at   TEXT DEFAULT (datetime('now')),
          UNIQUE(employee_id, party, rater_id, round, comp_key, item_index)
        );
        INSERT INTO eval_scores_new (id, employee_id, party, rater_id, round, comp_key, item_index, score, updated_at)
          SELECT id, employee_id, party, rater_id, ${hadRound ? 'round' : '1'}, comp_key, item_index, score, updated_at FROM eval_scores;
        DROP TABLE eval_scores;
        ALTER TABLE eval_scores_new RENAME TO eval_scores;
        CREATE INDEX IF NOT EXISTS idx_eval_emp   ON eval_scores(employee_id);
        CREATE INDEX IF NOT EXISTS idx_eval_party ON eval_scores(employee_id, party);
      `);
    });
    tx();
  } finally {
    if (fkWas) db.pragma('foreign_keys = ON');
  }
}

// نبذر الإعدادات الافتراضية إن كانت القاعدة فارغة
function seedDefaults() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM settings').get().n;
  if (count === 0) {
    const defaults = {
      weights: { self:{"أساسية":5}, peer:{"أساسية":5}, supervisor:{"عامة":22.5,"فنية":22.5}, stage_mgr:{"أساسية":45} },
      comps: {}, jobs: {}, sources: {}, sourceMap: {}, compRoleItems: {}
    };
    const ins = db.prepare('INSERT INTO settings (skey, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(defaults)) ins.run(k, JSON.stringify(v));
    console.log('✓ بُذرت الإعدادات الافتراضية');
  }
}

module.exports = { db, initSchema, migrate, seedDefaults, DB_PATH };
