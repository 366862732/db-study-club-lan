/* 数据库 · 单招研习社 · 机房局域网版服务端（SQLite 重构版）
 * 仅使用 Node.js 内置模块（需 Node >= 24 提供 node:sqlite），无需安装任何依赖。
 * 启动：双击“启动教师端.bat”，或在本目录执行 node server.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'state.json');
const DB_FILE = path.join(DATA_DIR, 'state.db');
const INDEX_FILE = path.join(ROOT, 'index.html');
const QUESTION_FILE = path.join(ROOT, 'questions.json');
const MOCK_PAPER_FILE = path.join(ROOT, 'mock_papers.json');
const SEED_FILE = path.join(ROOT, 'seed_roster.json');
const TEACHER_USER = 'teacher';
const TEACHER_PASS = '123456';
const DEFAULT_CLASS = '数据库单招班';
const START_PORT = Number(process.env.PORT) || 8080;

fs.mkdirSync(DATA_DIR, { recursive: true });

function nowISO() { return new Date().toISOString(); }
function newClassId() { return 'cls_' + crypto.randomBytes(5).toString('hex'); }
function normalizeText(v, max) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 40);
}
function validSid(sid) { return /^[A-Za-z0-9_-]{1,24}$/.test(sid); }
function validPassword(password) { return /^[^\s]{1,24}$/.test(String(password || '')); }

function normalizeClass(input, index) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    id: String(src.id || ('cls_' + String(index + 1).padStart(3, '0'))).slice(0, 40),
    name: String(src.name || '').trim().slice(0, 30),
    roster: (Array.isArray(src.roster) ? src.roster : []).map(r => {
      const password = String((r && r.password) || '').slice(0, 24);
      return Object.assign({}, r, {
        name: String((r && r.name) || '').trim().slice(0, 20),
        sid: String((r && r.sid) || '').trim().slice(0, 24),
        password,
        passwordPending: r && r.passwordPending !== undefined ? !!r.passwordPending : !password,
        passwordSetAt: (r && r.passwordSetAt) || ''
      });
    }),
    createdAt: src.createdAt || nowISO(),
    updatedAt: src.updatedAt || nowISO()
  };
}

function defaultState() {
  return {
    version: 3,
    classes: [],
    activeClassId: '',
    className: '',
    roster: [],
    students: {},
    answerEdits: {},
    secret: crypto.randomBytes(24).toString('hex'),
    createdAt: nowISO(),
    updatedAt: nowISO()
  };
}

function loadSeedClasses() {
  try {
    if (!fs.existsSync(SEED_FILE)) return [];
    const obj = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
    const arr = Array.isArray(obj) ? obj : (obj.classes || []);
    return arr.map((c, i) => normalizeClass(c, i)).filter(c => c.name && c.roster.length);
  } catch (err) {
    console.error('[初始名单] 读取失败：', err.message);
    return [];
  }
}

/* ==================== SQLite 层 ==================== */

let sql = null;

function initDb() {
  const existed = fs.existsSync(DB_FILE);
  sql = new DatabaseSync(DB_FILE);
  sql.exec('PRAGMA journal_mode = WAL;');
  sql.exec('PRAGMA synchronous = NORMAL;');
  sql.exec('PRAGMA busy_timeout = 5000;');
  sql.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS classes (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS students (
      class_id TEXT NOT NULL,
      sid TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TEXT,
      PRIMARY KEY (class_id, sid)
    );
    CREATE TABLE IF NOT EXISTS answer_edits (
      qid TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
  `);
  if (!existed) migrateFromJson();
}

function tx(fn) {
  sql.exec('BEGIN');
  try {
    const r = fn();
    sql.exec('COMMIT');
    return r;
  } catch (err) {
    try { sql.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

function migrateFromJson() {
  if (!fs.existsSync(DATA_FILE)) return;
  try {
    const obj = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    tx(() => {
      const insMeta = sql.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)');
      insMeta.run('secret', obj.secret || crypto.randomBytes(24).toString('hex'));
      insMeta.run('activeClassId', obj.activeClassId || '');
      insMeta.run('version', '3');

      const insClass = sql.prepare('INSERT OR REPLACE INTO classes (id,data,updated_at) VALUES (?,?,?)');
      (obj.classes || []).forEach(c => insClass.run(c.id, JSON.stringify(c), c.updatedAt || nowISO()));

      const insStu = sql.prepare('INSERT OR REPLACE INTO students (class_id,sid,data,updated_at) VALUES (?,?,?,?)');
      Object.keys(obj.students || {}).forEach(key => {
        const idx = key.indexOf(':');
        if (idx < 0) return;
        const classId = key.slice(0, idx);
        const sid = key.slice(idx + 1);
        insStu.run(classId, sid, JSON.stringify(obj.students[key]), obj.students[key].lastActive || nowISO());
      });

      const insEdit = sql.prepare('INSERT OR REPLACE INTO answer_edits (qid,data) VALUES (?,?)');
      Object.keys(obj.answerEdits || {}).forEach(qid => insEdit.run(qid, JSON.stringify(obj.answerEdits[qid])));
    });
    fs.renameSync(DATA_FILE, DATA_FILE + '.migrated');
    console.log('[迁移] state.json 已导入 state.db，原文件改名为 state.json.migrated');
  } catch (err) {
    console.error('[迁移] 失败：', err.message);
  }
}

function loadState() {
  const base = defaultState();

  const meta = {};
  sql.prepare('SELECT key,value FROM meta').all().forEach(r => { meta[r.key] = r.value; });
  if (meta.secret) base.secret = meta.secret;
  if (meta.activeClassId) base.activeClassId = meta.activeClassId;

  const classRows = sql.prepare('SELECT data FROM classes').all();
  base.classes = classRows
      .map(r => { try { return normalizeClass(JSON.parse(r.data)); } catch (_) { return null; } })
      .filter(Boolean)
      .filter(c => c.name || c.roster.length);

  // 首次运行：没有班级，尝试从 seed_roster.json 初始化
  if (!base.classes.length) {
    const seeds = loadSeedClasses();
    if (seeds.length) {
      base.classes = seeds;
      base.activeClassId = seeds[0].id;
    } else {
      base.classes = [normalizeClass({ id: newClassId(), name: '', roster: [] }, 0)];
      base.activeClassId = base.classes[0].id;
    }
    // 立即落库，避免每次重启都生成新随机 id
    upsertMetaFrom(base);
    base.classes.forEach(c => upsertClassFrom(base, c.id));
  }

  const active = base.classes.find(c => c.id === base.activeClassId) || base.classes[0];
  base.activeClassId = active.id;
  base.className = active.name;
  base.roster = active.roster;

  base.students = {};
  sql.prepare('SELECT class_id,sid,data FROM students').all().forEach(r => {
    try { base.students[r.class_id + ':' + r.sid] = JSON.parse(r.data); } catch (_) {}
  });

  base.answerEdits = {};
  sql.prepare('SELECT qid,data FROM answer_edits').all().forEach(r => {
    try { base.answerEdits[r.qid] = JSON.parse(r.data); } catch (_) {}
  });

  return base;
}

/* ---- 底层写函数（直接对 sql 操作） ---- */

function upsertMetaFrom(state) {
  const st = sql.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)');
  st.run('secret', state.secret || '');
  st.run('activeClassId', state.activeClassId || '');
  st.run('version', '3');
}

function upsertClassFrom(state, classId) {
  const c = (state.classes || []).find(x => x.id === String(classId || ''));
  if (!c) return;
  sql.prepare('INSERT OR REPLACE INTO classes (id,data,updated_at) VALUES (?,?,?)')
      .run(c.id, JSON.stringify(c), c.updatedAt || nowISO());
}

function upsertStudentFrom(state, classId, sid) {
  const key = String(classId) + ':' + String(sid);
  const s = state.students[key];
  if (!s) return;
  sql.prepare('INSERT OR REPLACE INTO students (class_id,sid,data,updated_at) VALUES (?,?,?,?)')
      .run(String(classId), String(sid), JSON.stringify(s), s.lastActive || nowISO());
}

function deleteStudentFrom(classId, sid) {
  sql.prepare('DELETE FROM students WHERE class_id=? AND sid=?').run(String(classId), String(sid));
}

function deleteClassFrom(classId) {
  sql.prepare('DELETE FROM classes WHERE id=?').run(String(classId));
}

function upsertAnswerEditFrom(qid) {
  const e = db.answerEdits && db.answerEdits[qid];
  if (e) sql.prepare('INSERT OR REPLACE INTO answer_edits (qid,data) VALUES (?,?)').run(qid, JSON.stringify(e));
  else sql.prepare('DELETE FROM answer_edits WHERE qid=?').run(qid);
}

/* ---- 全局 db ---- */

initDb();
let db = loadState();

function migrateLegacyStudents() {
  let changed = false;
  const next = {};
  (db.classes || []).forEach(cls => {
    (cls.roster || []).forEach(r => {
      const key = studentKey(cls.id, r.sid);
      const legacy = db.students[r.sid];
      if (legacy && !db.students[key]) {
        db.students[key] = legacy;
        changed = true;
      }
      if (db.students[key]) next[key] = db.students[key];
    });
  });
  db.students = next;
  if (changed) {
    tx(() => {
      Object.keys(db.students).forEach(key => {
        const idx = key.indexOf(':');
        if (idx < 0) return;
        upsertStudentFrom(db, key.slice(0, idx), key.slice(idx + 1));
      });
    });
  }
}
migrateLegacyStudents();

/* ==================== 兼容原有接口的落库封装 ==================== */

function saveStateSoon() {
  // 内存对象已由各接口显式落库；这里只做一次 meta 兜底更新
  try { tx(() => upsertMetaFrom(db)); } catch (e) { console.error('[db meta]', e.message); }
}
function saveStateNow() {
  try { tx(() => upsertMetaFrom(db)); } catch (e) { console.error('[db meta]', e.message); }
}

function backupState(tag) {
  try {
    if (!fs.existsSync(DB_FILE)) return '';
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const file = path.join(DATA_DIR, 'state.backup-' + (tag || 'manual') + '-' + stamp + '.db');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    sql.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    return file;
  } catch (err) {
    console.error('[数据] 备份失败：', err.message);
    return '';
  }
}

/* ==================== 领域辅助（与原版保持一致） ==================== */

function activeClass() {
  if (!db.classes || !db.classes.length) {
    db.classes = [normalizeClass({ id: newClassId(), name: '', roster: [] }, 0)];
    db.activeClassId = db.classes[0].id;
  }
  return db.classes.find(c => c.id === db.activeClassId) || db.classes[0];
}
function syncActiveLegacy() {
  const c = activeClass();
  db.activeClassId = c.id;
  db.className = c.name;
  db.roster = c.roster;
  return c;
}
function allRosterItems() {
  const out = [];
  (db.classes || []).forEach(c => (c.roster || []).forEach(r => out.push(Object.assign({}, r, { classId: c.id, className: c.name }))));
  return out;
}
function classById(id) { return (db.classes || []).find(c => c.id === String(id || '')); }
function classByName(name) {
  const target = normalizeText(name, 30);
  return (db.classes || []).find(c => c.name === target);
}
function classSummaries() {
  return (db.classes || []).map(c => ({
    id: c.id, name: c.name, count: (c.roster || []).length,
    active: c.id === db.activeClassId,
    createdAt: c.createdAt, updatedAt: c.updatedAt
  }));
}
function studentKey(classId, sid) { return String(classId || '') + ':' + String(sid || ''); }
function splitStudentKey(key) {
  const [classId = '', sid = ''] = String(key || '').split(':');
  return { classId, sid };
}
function rosterEntry(sid, classId) {
  for (const cls of db.classes || []) {
    if (classId && cls.id !== String(classId)) continue;
    const item = (cls.roster || []).find(r => r.sid === String(sid || ''));
    if (item) return { item, cls };
  }
  return null;
}

function studentToken(key) {
  return crypto.createHash('sha256').update(String(key) + '|' + db.secret).digest('hex').slice(0, 32);
}
const studentSessions = new Map();
const teacherSessions = new Map();
function issueStudentSession(key) {
  const sessionId = crypto.randomBytes(12).toString('hex');
  const token = crypto.randomBytes(24).toString('hex');
  const s = db.students[key];
  if (s) s.sessionId = sessionId;
  studentSessions.set(token, { key: String(key), sessionId, expiresAt: Date.now() + 12 * 3600 * 1000 });
  for (const [k, v] of studentSessions) {
    if (v.expiresAt < Date.now()) studentSessions.delete(k);
  }
  return token;
}
function studentAuth(key, token) {
  const rec = studentSessions.get(String(token || ''));
  if (!rec) return { ok: false, code: 'SESSION_EXPIRED', error: '登录已失效，请重新登录' };
  if (rec.expiresAt < Date.now()) {
    studentSessions.delete(String(token || ''));
    return { ok: false, code: 'SESSION_EXPIRED', error: '登录已过期，请重新登录' };
  }
  if (rec.key !== String(key || '')) {
    return { ok: false, code: 'SESSION_EXPIRED', error: '登录信息不一致，请重新登录' };
  }
  const s = db.students[String(key || '')];
  if (!s || s.sessionId !== rec.sessionId) {
    return { ok: false, code: 'SESSION_REPLACED', error: '该账号已在另一台设备登录，当前页面已退出' };
  }
  return { ok: true, rec };
}

let activeTeacherToken = '';
function newTeacherToken() {
  const token = crypto.randomBytes(24).toString('hex');
  teacherSessions.clear();
  teacherSessions.set(token, Date.now() + 12 * 3600 * 1000);
  activeTeacherToken = token;
  return token;
}
function verifyTeacher(req, urlObj) {
  const token = String(req.headers['x-teacher-token'] || (urlObj && urlObj.searchParams.get('token')) || '');
  if (!token || token !== activeTeacherToken) return false;
  const exp = teacherSessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { teacherSessions.delete(token); activeTeacherToken = ''; return false; }
  return true;
}

function sanitizeStudent(input, rosterItem, cls) {
  const src = input && typeof input === 'object' ? input : {};
  const sid = rosterItem.sid;
  const name = rosterItem.name;
  const classId = cls ? cls.id : rosterItem.classId || '';
  const className = cls ? cls.name : rosterItem.className || '';
  const learned = Array.isArray(src.learned) ? [...new Set(src.learned.map(x => String(x)).filter(Boolean))].slice(0, 80) : [];
  const fillDone = Array.isArray(src.fillDone) ? [...new Set(src.fillDone.map(x => String(x)).filter(Boolean))].slice(0, 20) : [];
  const records = Array.isArray(src.records) ? src.records.filter(r => r && r.id).slice(0, 120) : [];
  const mistakes = src.mistakes && typeof src.mistakes === 'object' ? src.mistakes : {};
  return {
    name, sid, classId, className,
    learned, fillDone, records, mistakes,
    createdAt: src.createdAt || nowISO(),
    lastActive: src.lastActive || nowISO(),
    live: src.live && typeof src.live === 'object' ? src.live : null,
    joinedAt: src.joinedAt || nowISO(),
    sessionId: src.sessionId || ''
  };
}

function publicStudent(rosterItem, cls) {
  const classId = cls ? cls.id : rosterItem.classId || '';
  const className = cls ? cls.name : rosterItem.className || '';
  const key = studentKey(classId, rosterItem.sid);
  const s = db.students[key];
  if (!s) {
    return {
      name: rosterItem.name, sid: rosterItem.sid, classId, className,
      learned: [], fillDone: [], records: [], mistakes: {},
      createdAt: null, lastActive: null, live: null, joined: false
    };
  }
  return Object.assign({}, s, { joined: true, name: rosterItem.name, sid: rosterItem.sid, classId, className });
}

function maskSid(sid) {
  const v = String(sid || '');
  if (v.length <= 4) return v;
  return v.slice(0, 2) + '****' + v.slice(-2);
}

function studentMetrics(s) {
  const records = (s && Array.isArray(s.records)) ? s.records.slice() : [];
  records.sort((a, b) => new Date(a.time || 0) - new Date(b.time || 0));
  const seen = new Set();
  const daily = {};
  let total = 0, correct = 0, fast = 0, repeat = 0, capped = 0, practiceAttempts = 0;
  records.forEach(r => {
    if (r && r.type === 'random') return;
    practiceAttempts++;
    const day = String(r.time || '').slice(0, 10) || 'unknown';
    (Array.isArray(r.detail) ? r.detail : []).forEach(d => {
      if (!d || !d.qid) return;
      const sec = Number(d.sec);
      if (sec > 0 && sec < 2) { fast++; return; }
      if (seen.has(d.qid)) { repeat++; return; }
      const n = daily[day] || 0;
      if (n >= 300) { capped++; return; }
      daily[day] = n + 1;
      seen.add(d.qid);
      total++;
      if (d.ok) correct++;
    });
  });
  const suspicious = (fast >= 20 && fast >= total * 0.35) || (repeat >= 120) || (capped >= 80);
  const mockRecords = records.filter(r => r && (r.type === 'random' || r.type === 'mockpaper'));
  let mockScore = 0, mockQTotal = 0, mockQScore = 0, mockBest = 0;
  mockRecords.forEach(r => {
    const sc = Number(r.score || 0);
    mockScore += sc;
    if (sc > mockBest) mockBest = sc;
    mockQTotal += Number(r.qTotal || (Array.isArray(r.detail) ? r.detail.length : 0) || 0);
    mockQScore += Number(r.qScore || (Array.isArray(r.detail) ? r.detail.filter(d => d && d.ok).length : 0) || 0);
  });
  return {
    answered: total, correct,
    accuracy: total ? Math.round(correct / total * 100) : 0,
    attempts: practiceAttempts,
    learned: Array.isArray(s && s.learned) ? s.learned.length : 0,
    mastered: Array.isArray(s && s.fillDone) ? s.fillDone.length : 0,
    mockCount: mockRecords.length,
    mockAvg: mockRecords.length ? Math.round(mockScore / mockRecords.length) : 0,
    mockAcc: mockQTotal ? Math.round(mockQScore / mockQTotal * 100) : 0,
    mockBest, fast, repeat, capped, suspicious
  };
}

function loadQuestionBank() {
  try {
    if (!fs.existsSync(QUESTION_FILE)) {
      console.error('[题库] 缺少 questions.json，题库为空');
      return [];
    }
    const arr = JSON.parse(fs.readFileSync(QUESTION_FILE, 'utf8'));
    if (!Array.isArray(arr)) throw new Error('questions.json 不是数组');
    return arr.filter(q => q && q.id && q.type && q.stem);
  } catch (err) {
    console.error('[题库] questions.json 读取失败：', err.message);
    return [];
  }
}
let baseQuestions = loadQuestionBank();

function loadMockPapers() {
  try {
    if (!fs.existsSync(MOCK_PAPER_FILE)) return { papers: [] };
    const obj = JSON.parse(fs.readFileSync(MOCK_PAPER_FILE, 'utf8'));
    const papers = Array.isArray(obj.papers) ? obj.papers : [];
    return { papers: papers.filter(p => p && p.id && Array.isArray(p.questions)) };
  } catch (err) {
    console.error('[计算机模拟卷] 读取失败：', err.message);
    return { papers: [] };
  }
}
const mockPaperBundle = loadMockPapers();

function effectiveQuestions() {
  const edits = db.answerEdits || {};
  const chapterIds = new Set(baseQuestions.map(q => q.chapterId));
  const pointIds = new Set(baseQuestions.map(q => q.pointId));
  return baseQuestions.map(q => {
    const e = edits[q.id];
    if (!e) return q;
    return Object.assign({}, q, {
      answer: Array.isArray(e.answer) ? e.answer.slice() : q.answer,
      analysis: typeof e.analysis === 'string' && e.analysis ? e.analysis : q.analysis,
      chapterId: e.chapterId && chapterIds.has(e.chapterId) ? e.chapterId : q.chapterId,
      pointId: e.pointId && pointIds.has(e.pointId) ? e.pointId : q.pointId,
      stem: typeof e.stem === 'string' && e.stem.trim() ? e.stem : q.stem,
      image: typeof e.image === 'string' ? e.image : (q.image || ''),
      edited: true,
      editedAt: e.updatedAt || ''
    });
  });
}

function normalizeQuestionAnswer(type, value) {
  let arr = Array.isArray(value) ? value : [value];
  arr = arr.map(x => String(x || '').trim().toUpperCase()).filter(Boolean);
  if (type === 'judge') {
    arr = arr.map(x => (x === '√' || x === '正确' || x === 'TRUE' || x === 'T' ? 'A' : (x === '×' || x === '错误' || x === 'FALSE' || x === 'F' ? 'B' : x)));
    if (arr.length !== 1 || !['A', 'B'].includes(arr[0])) return null;
    return arr;
  }
  arr = Array.from(new Set(arr.filter(x => /^[A-D]$/.test(x))));
  if (type === 'multiple') return arr.length >= 1 ? arr.sort() : null;
  return arr.length === 1 ? arr : null;
}

function rebuildMistakes(student) {
  const out = {};
  (student.records || []).forEach(r => {
    (Array.isArray(r.detail) ? r.detail : []).forEach(d => {
      if (!d || !d.qid || d.ok) return;
      const prev = out[d.qid];
      out[d.qid] = { n: (prev ? prev.n : 0) + 1, picked: d.picked || [], at: r.time || nowISO() };
    });
  });
  return out;
}

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 6 * 1024 * 1024) { reject(new Error('请求内容过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new Error('请求格式不正确')); }
    });
    req.on('error', reject);
  });
}

function lanAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach(name => {
    (nets[name] || []).forEach(net => {
      if (net && net.family === 'IPv4' && !net.internal) out.push({ name, address: net.address });
    });
  });
  return out;
}

function serveIndex(res) {
  fs.readFile(INDEX_FILE, (err, buf) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('index.html 读取失败：' + err.message);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(buf);
  });
}

function serveAsset(res, urlPath) {
  const safe = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(ROOT, safe);
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) { res.writeHead(403); return res.end('无权访问'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('图片不存在'); }
    const ext = path.extname(file).toLowerCase();
    const type = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.gif' ? 'image/gif' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

/* ==================== API ==================== */

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && pathname === '/api/health') {
    return json(res, 200, {
      ok: true, mode: 'sqlite', className: db.className || '', rosterCount: db.roster.length,
      classCount: (db.classes || []).length, updatedAt: db.updatedAt, serverTime: nowISO()
    });
  }

  if (req.method === 'GET' && pathname === '/api/classes') {
    return json(res, 200, { ok: true, classes: classSummaries() });
  }

  if (req.method === 'GET' && pathname === '/api/questions') {
    return json(res, 200, { ok: true, total: baseQuestions.length, questions: effectiveQuestions(), serverTime: nowISO() });
  }

  if (req.method === 'GET' && pathname === '/api/mock-papers') {
    return json(res, 200, { ok: true, total: mockPaperBundle.papers.length, papers: mockPaperBundle.papers, serverTime: nowISO() });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/login') {
    const body = await readBody(req);
    if (normalizeText(body.account, 30) === TEACHER_USER && normalizeText(body.password, 30) === TEACHER_PASS) {
      return json(res, 200, { ok: true, token: newTeacherToken(), teacher: { name: '教师', account: TEACHER_USER } });
    }
    return json(res, 401, { ok: false, error: '教师账号或密码不正确' });
  }

  if (req.method === 'GET' && pathname === '/api/teacher/state') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const cls = syncActiveLegacy();
    const roster = cls.roster.map(item => Object.assign({}, item, { classId: cls.id, className: cls.name }));
    const students = roster.map(item => publicStudent(item, cls));
    return json(res, 200, {
      ok: true, className: cls.name, activeClassId: cls.id, classes: classSummaries(),
      roster, students, serverTime: nowISO(), updatedAt: db.updatedAt
    });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/class') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const cls = classById(body.classId);
    if (!cls) return json(res, 404, { ok: false, error: '班级不存在，可能已被删除' });
    db.activeClassId = cls.id;
    syncActiveLegacy();
    saveStateSoon();
    return json(res, 200, {
      ok: true, className: cls.name, activeClassId: cls.id, classes: classSummaries(),
      roster: cls.roster, students: cls.roster.map(publicStudent), serverTime: nowISO()
    });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/question') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const id = normalizeText(body.id, 40);
    const q = baseQuestions.find(x => x.id === id);
    if (!q) return json(res, 404, { ok: false, error: '题目不存在，可能题库已更新' });
    const answer = normalizeQuestionAnswer(q.type, body.answer);
    if (!answer) return json(res, 400, { ok: false, error: '答案格式不正确；单选/判断只能选 1 个，多选至少选 1 个' });
    const analysis = normalizeText(body.analysis, 4000);
    const chapterIds = new Set(baseQuestions.map(x => x.chapterId));
    const pointIds = new Set(baseQuestions.map(x => x.pointId));
    const chapterId = chapterIds.has(normalizeText(body.chapterId, 20)) ? normalizeText(body.chapterId, 20) : q.chapterId;
    const pointId = pointIds.has(normalizeText(body.pointId, 20)) ? normalizeText(body.pointId, 20) : q.pointId;
    const stem = normalizeText(body.stem, 4000);
    let image = typeof body.image === 'string' ? body.image : '';
    if (!image.startsWith('data:image/')) image = '';
    if (image.length > 1200000) image = image.slice(0, 1200000);

    db.answerEdits = db.answerEdits || {};
    db.answerEdits[id] = { answer, analysis: analysis || q.analysis || '', chapterId, pointId, stem: stem || q.stem, image, updatedAt: nowISO() };
    tx(() => upsertAnswerEditFrom(id));
    const updated = effectiveQuestions().find(x => x.id === id);
    return json(res, 200, { ok: true, question: updated });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/question/reset') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const id = normalizeText(body.id, 40);
    if (db.answerEdits && db.answerEdits[id]) {
      delete db.answerEdits[id];
      tx(() => upsertAnswerEditFrom(id));
    }
    const q = effectiveQuestions().find(x => x.id === id);
    return q ? json(res, 200, { ok: true, question: q }) : json(res, 404, { ok: false, error: '题目不存在' });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/roster') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const classNameInput = normalizeText(body.className, 30);
    const requestedMode = normalizeText(body.mode, 12);
    const mode = requestedMode === 'new' ? 'new' : (requestedMode === 'replace' ? 'replace' : 'merge');
    const raw = Array.isArray(body.students) ? body.students : [];
    if (!raw.length) return json(res, 400, { ok: false, error: '名单为空，请至少导入 1 名学生' });
    if (mode === 'new' && classNameInput.length < 2) return json(res, 400, { ok: false, error: '新建班级请填写班级名称（至少 2 个字）' });

    let target = null;
    let creating = false;
    if (mode === 'new') {
      if (classByName(classNameInput)) return json(res, 409, { ok: false, error: `班级“${classNameInput}”已存在，请切换到该班后再追加，或换一个班级名称` });
      creating = true;
      target = { id: newClassId(), name: classNameInput, roster: [], createdAt: nowISO(), updatedAt: nowISO() };
    } else if (classNameInput && classByName(classNameInput)) {
      target = classByName(classNameInput);
    } else if (classNameInput && classNameInput !== (activeClass().name || '')) {
      creating = true;
      target = { id: newClassId(), name: classNameInput, roster: [], createdAt: nowISO(), updatedAt: nowISO() };
    } else {
      target = activeClass();
      if (!target.name) target.name = classNameInput || DEFAULT_CLASS;
      if (classNameInput) target.name = classNameInput;
    }

    const roster = [];
    const seenSid = new Set();
    const seenName = new Set();
    const errors = [];
    raw.forEach((item, idx) => {
      const name = normalizeText(item && item.name, 20);
      const sid = normalizeText(item && item.sid, 24).replace(/^'/, '');
      if (name.length < 2) { errors.push(`第 ${idx + 1} 行：姓名至少 2 个字`); return; }
      if (!validSid(sid)) { errors.push(`第 ${idx + 1} 行：学号应为 1—24 位字母或数字`); return; }
      const password = normalizeText(item && item.password, 24);
      if (password && !validPassword(password)) { errors.push(`第 ${idx + 1} 行：密码应为 1—24 位，且不能含空格`); return; }
      if (seenSid.has(sid)) { errors.push(`第 ${idx + 1} 行：本班学号 ${sid} 重复`); return; }
      if (password) {
        const namePwdUsed = allRosterItems().find(x => x.name === name && (x.password || '') === password && !(x.classId === target.id && x.sid === sid));
        if (namePwdUsed) { errors.push(`第 ${idx + 1} 行：姓名“${name}”和这个密码已在“${namePwdUsed.className || '其他班级'}”中使用，请换一个密码，避免登录时分不清`); return; }
      }
      seenSid.add(sid);
      if (seenName.has(name)) errors.push(`提示：姓名“${name}”出现多次，将按学号分别登录`);
      seenName.add(name);
      roster.push({ name, sid, password, passwordPending: !password, passwordSetAt: password ? nowISO() : '' });
    });

    const hardErrors = errors.filter(x => !x.startsWith('提示：'));
    if (hardErrors.length) return json(res, 400, { ok: false, error: hardErrors.slice(0, 5).join('；'), errors });

    let nextRoster = roster;
    if (mode === 'merge') {
      nextRoster = target.roster.slice();
      roster.forEach(r => {
        const idx = nextRoster.findIndex(x => x.sid === r.sid);
        if (idx >= 0) {
          const old = nextRoster[idx];
          if (!r.password && old.password) {
            r.password = old.password;
            r.passwordPending = false;
            r.passwordSetAt = old.passwordSetAt || '';
          }
          nextRoster[idx] = r;
        } else nextRoster.push(r);
      });
    } else if (mode === 'replace') {
      nextRoster = roster.map(r => {
        const old = target.roster.find(x => x.sid === r.sid);
        if (!r.password && old && old.password) {
          return Object.assign({}, r, { password: old.password, passwordPending: false, passwordSetAt: old.passwordSetAt || '' });
        }
        return r;
      });
    }
    target.roster = nextRoster;
    target.updatedAt = nowISO();
    if (creating) db.classes.push(target);
    db.activeClassId = target.id;
    syncActiveLegacy();
    nextRoster.forEach(r => {
      const key = studentKey(target.id, r.sid);
      if (db.students[key]) db.students[key].name = r.name;
    });
    tx(() => {
      upsertClassFrom(db, target.id);
      upsertMetaFrom(db);
      nextRoster.forEach(r => {
        if (db.students[studentKey(target.id, r.sid)]) upsertStudentFrom(db, target.id, r.sid);
      });
    });
    return json(res, 200, {
      ok: true, className: target.name, classId: target.id, activeClassId: target.id,
      classes: classSummaries(), rosterCount: nextRoster.length, mode,
      warnings: errors.filter(x => x.startsWith('提示：'))
    });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/class/delete') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const cls = classById(body.classId);
    if (!cls) return json(res, 404, { ok: false, error: '班级不存在，可能已被删除' });
    backupState('before-delete-class');
    const rosterKeys = (cls.roster || []).map(r => studentKey(cls.id, r.sid));
    db.classes = (db.classes || []).filter(c => c.id !== cls.id);
    rosterKeys.forEach(key => {
      const { classId, sid } = splitStudentKey(key);
      const stillUsed = (db.classes || []).some(c => (c.roster || []).some(r => r.sid === sid && c.id === classId));
      if (!stillUsed) {
        delete db.students[key];
        for (const [token, rec] of studentSessions) {
          if (rec.key === key) studentSessions.delete(token);
        }
      }
    });
    if (!db.classes.length) {
      db.classes = [normalizeClass({ id: newClassId(), name: '', roster: [] }, 0)];
    }
    db.activeClassId = db.classes[0].id;
    syncActiveLegacy();
    tx(() => {
      deleteClassFrom(cls.id);
      rosterKeys.forEach(key => {
        const { classId, sid } = splitStudentKey(key);
        deleteStudentFrom(classId, sid);
      });
      // 新空班级也要落库
      if (db.classes.length === 1 && !db.classes[0].name && db.classes[0].roster.length === 0) {
        upsertClassFrom(db, db.classes[0].id);
      }
      upsertMetaFrom(db);
    });
    return json(res, 200, {
      ok: true,
      deleted: cls.name || '未命名班级',
      classes: classSummaries(),
      className: db.className,
      activeClassId: db.activeClassId,
      roster: db.roster,
      students: db.roster.map(publicStudent),
      backup: 'data/state.backup-before-delete-class-*.db'
    });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/student/password/reset') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 404, { ok: false, error: '学生不在所选班级名单中' });
    entry.item.password = '';
    entry.item.passwordPending = true;
    entry.item.passwordSetAt = '';
    entry.cls.updatedAt = nowISO();
    const key = studentKey(entry.cls.id, sid);
    const s = db.students[key];
    if (s) {
      s.sessionId = '';
      s.live = Object.assign({}, s.live || {}, { at: nowISO(), label: '密码已被老师重置', view: 'login' });
    }
    for (const [token, rec] of studentSessions) {
      if (rec.key === key) studentSessions.delete(token);
    }
    tx(() => {
      upsertClassFrom(db, entry.cls.id);
      if (s) upsertStudentFrom(db, entry.cls.id, sid);
    });
    return json(res, 200, { ok: true, sid, passwordPending: true });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/student/name') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const name = normalizeText(body.name, 20);
    if (name.length < 2) return json(res, 400, { ok: false, error: '姓名至少 2 个字' });
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 404, { ok: false, error: '学生不在所选班级名单中' });
    const duplicate = allRosterItems().find(r => r.sid !== sid && r.name === name && r.classId === entry.cls.id);
    if (duplicate) return json(res, 409, { ok: false, error: '本班已有同名学生，请用学号区分或换一个姓名' });
    entry.item.name = name;
    entry.cls.updatedAt = nowISO();
    const key = studentKey(entry.cls.id, sid);
    if (db.students[key]) db.students[key].name = name;
    tx(() => {
      upsertClassFrom(db, entry.cls.id);
      if (db.students[key]) upsertStudentFrom(db, entry.cls.id, sid);
    });
    return json(res, 200, { ok: true, sid, name });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/student/reset') {
    if (!verifyTeacher(req, urlObj)) return json(res, 401, { ok: false, error: '教师登录已失效，请重新登录' });
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const scope = normalizeText(body.scope, 12) || 'practice';
    const chapterId = normalizeText(body.chapterId, 20);
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 404, { ok: false, error: '学生不在所选班级名单中' });
    const s = db.students[studentKey(entry.cls.id, sid)];
    if (!s) return json(res, 404, { ok: false, error: '该学生还没有学习记录' });
    backupState('before-reset-student');
    const chapterQids = new Set(baseQuestions.filter(q => chapterId && q.chapterId === chapterId).map(q => q.id));
    const keeps = (r) => {
      if (scope === 'all') return false;
      if (scope === 'exam') return r.type !== 'random';
      if (scope === 'practice') return r.type === 'random';
      if (scope === 'chapter') {
        if (r.chapterId === chapterId) return false;
        return !(Array.isArray(r.detail) && r.detail.some(d => d && chapterQids.has(d.qid)));
      }
      return true;
    };
    const before = (s.records || []).length;
    s.records = (s.records || []).filter(keeps);
    s.mistakes = rebuildMistakes(s);
    s.lastActive = nowISO();
    s.live = Object.assign({}, s.live || {}, { at: nowISO(), label: '练习记录已被老师重置', view: 'reset' });
    tx(() => upsertStudentFrom(db, entry.cls.id, sid));
    return json(res, 200, { ok: true, removed: before - s.records.length, remaining: s.records.length, scope, chapterId });
  }

  if (req.method === 'POST' && pathname === '/api/student/login') {
    const body = await readBody(req);
    const name = normalizeText(body.name, 20);
    const password = normalizeText(body.password != null ? body.password : body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    if (!name || name.length < 2) return json(res, 400, { ok: false, error: '请输入姓名（至少 2 个字）' });
    if (!validPassword(password)) return json(res, 400, { ok: false, error: '请输入学号或 4 位数字密码' });
    if (!allRosterItems().length) return json(res, 403, { ok: false, error: '老师还没有导入班级名单，请联系老师' });

    const items = allRosterItems();
    const candidates = items.filter(r => r.name === name && (
        (r.password && r.password === password) || (!r.password && r.sid === password)
    ));
    const item = classId ? candidates.find(r => r.classId === classId) : candidates[0];
    if (!item) {
      if (candidates.length > 1) {
        return json(res, 409, { ok: false, code: 'CLASS_REQUIRED', error: '有多个同名同学号账号，请选择所在班级', classes: classSummaries() });
      }
      const nameExists = items.some(r => r.name === name);
      return json(res, 403, {
        ok: false,
        error: nameExists ? '姓名或密码不正确；首次登录请用“姓名 + 学号”激活，之后用 4 位数字密码' : '该姓名不在任何班级名单中，请联系老师'
      });
    }

    const sid = item.sid;
    const key = studentKey(item.classId, sid);
    let s = db.students[key];
    if (!s) {
      s = sanitizeStudent({ learned: [], records: [], mistakes: {} }, item, { id: item.classId, name: item.className });
      s.createdAt = nowISO();
    } else {
      s.name = item.name;
      s.classId = item.classId;
      s.className = item.className;
    }
    s.lastActive = nowISO();
    s.live = Object.assign({}, s.live || {}, { at: nowISO(), label: '刚刚登录', view: 'login' });
    db.students[key] = s;
    const token = issueStudentSession(key);
    tx(() => upsertStudentFrom(db, item.classId, sid));
    const needPassword = !item.password;
    return json(res, 200, {
      ok: true, token, needPassword,
      passwordHint: needPassword ? '首次登录，请设置 4 位数字密码' : '',
      student: s, className: item.className || db.className
    });
  }

  if (req.method === 'POST' && pathname === '/api/student/set-password') {
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 403, { ok: false, error: '你已不在班级名单中，请联系老师' });
    const key = studentKey(entry.cls.id, sid);
    const auth = studentAuth(key, body.token);
    if (!auth.ok) return json(res, 401, { ok: false, code: auth.code, error: auth.error });
    const password = String(body.password == null ? '' : body.password).trim();
    if (!/^\d{4}$/.test(password)) return json(res, 400, { ok: false, error: '密码必须是 4 位数字' });
    entry.item.password = password;
    entry.item.passwordPending = false;
    entry.item.passwordSetAt = nowISO();
    entry.cls.updatedAt = nowISO();
    tx(() => upsertClassFrom(db, entry.cls.id));
    return json(res, 200, { ok: true, password, passwordSetAt: entry.item.passwordSetAt });
  }

  if (req.method === 'POST' && pathname === '/api/student/sync') {
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 403, { ok: false, error: '你已不在当前班级名单中，请联系老师' });
    const key = studentKey(entry.cls.id, sid);
    const auth = studentAuth(key, body.token);
    if (!auth.ok) return json(res, 401, { ok: false, code: auth.code, error: auth.error });
    const item = Object.assign({}, entry.item, { classId: entry.cls.id, className: entry.cls.name });

    const incoming = sanitizeStudent(body.student, item, entry.cls);
    const old = db.students[key] || {};
    incoming.createdAt = old.createdAt || incoming.createdAt;
    incoming.sessionId = old.sessionId || auth.rec.sessionId;
    if (body.progress && typeof body.progress === 'object') incoming.live = body.progress;
    incoming.lastActive = nowISO();
    db.students[key] = incoming;
    tx(() => upsertStudentFrom(db, entry.cls.id, sid));
    return json(res, 200, { ok: true, serverTime: nowISO() });
  }

  if (req.method === 'POST' && pathname === '/api/student/progress') {
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 403, { ok: false, error: '你已不在当前班级名单中' });
    const key = studentKey(entry.cls.id, sid);
    const auth = studentAuth(key, body.token);
    if (!auth.ok) return json(res, 401, { ok: false, code: auth.code, error: auth.error });
    const item = Object.assign({}, entry.item, { classId: entry.cls.id, className: entry.cls.name });

    let s = db.students[key];
    if (!s || !s.joinedAt) {
      s = db.students[key] = {
        name: item.name, sid, classId: entry.cls.id, className: entry.cls.name,
        learned: [], records: [], mistakes: {},
        createdAt: nowISO(), lastActive: null, live: null, joinedAt: nowISO(),
        sessionId: auth.rec.sessionId
      };
    }
    s.name = item.name;
    s.classId = entry.cls.id;
    s.className = entry.cls.name;
    s.lastActive = nowISO();
    s.live = Object.assign({}, body.progress || {}, { at: nowISO() });
    if (!s.joinedAt) s.joinedAt = nowISO();
    tx(() => upsertStudentFrom(db, entry.cls.id, sid));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/student/leaderboard') {
    const body = await readBody(req);
    const sid = normalizeText(body.sid, 24);
    const classId = normalizeText(body.classId, 40);
    const entry = rosterEntry(sid, classId);
    if (!entry) return json(res, 403, { ok: false, error: '你已不在当前班级名单中，请联系老师' });
    const key = studentKey(entry.cls.id, sid);
    const auth = studentAuth(key, body.token);
    if (!auth.ok) return json(res, 401, { ok: false, code: auth.code, error: auth.error });
    const cls = entry.cls;
    const entries = (cls.roster || []).map(r => {
      const m = studentMetrics(db.students[studentKey(cls.id, r.sid)] || {});
      return {
        name: r.name, sidMask: maskSid(r.sid),
        answered: m.answered, correct: m.correct, accuracy: m.accuracy, attempts: m.attempts,
        learned: m.learned, mastered: m.mastered,
        mockCount: m.mockCount, mockAvg: m.mockAvg, mockAcc: m.mockAcc, mockBest: m.mockBest,
        suspicious: !!m.suspicious, eligible: !m.suspicious, isSelf: r.sid === sid
      };
    });
    const self = entries.find(x => x.isSelf) || null;
    return json(res, 200, {
      ok: true, className: cls.name || db.className || '未命名班级',
      totalStudents: entries.length, entries, self, updatedAt: nowISO()
    });
  }

  return json(res, 404, { ok: false, error: '接口不存在' });
}

/* ==================== HTTP Server ==================== */

const server = http.createServer((req, res) => {
  let urlObj;
  try { urlObj = new URL(req.url, 'http://localhost'); }
  catch (err) { return json(res, 400, { ok: false, error: '地址不正确' }); }

  if (urlObj.pathname === '/' || urlObj.pathname === '/index.html') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '请求方式不正确' });
    return serveIndex(res);
  }
  if (urlObj.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (urlObj.pathname.startsWith('/assets/')) {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '请求方式不正确' });
    return serveAsset(res, decodeURIComponent(urlObj.pathname));
  }
  if (urlObj.pathname.startsWith('/api/')) {
    handleApi(req, res, urlObj).catch(err => {
      console.error('[接口]', err);
      json(res, 400, { ok: false, error: err.message || '请求处理失败' });
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('页面不存在。请从教师机提供的网址进入。');
});

let actualPort = START_PORT;
function listenWithFallback(port, tries) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && tries > 0) {
      console.log(`端口 ${port} 被占用，尝试 ${port + 1} …`);
      actualPort = port + 1;
      setTimeout(() => listenWithFallback(port + 1, tries - 1), 120);
    } else {
      console.error('服务启动失败：', err.message);
      process.exitCode = 1;
    }
  });
  server.listen(port, '0.0.0.0', () => {
    actualPort = port;
    const addrs = lanAddresses();
    console.log('');
    console.log('============================================================');
    console.log('  数据库 · 单招研习社 · 机房局域网版（SQLite）已启动');
    console.log('  教师机本机打开： http://localhost:' + port);
    if (addrs.length) {
      console.log('  学生机请打开下面任一地址：');
      addrs.forEach(a => console.log('    http://' + a.address + ':' + port + '    (' + a.name + ')'));
    } else {
      console.log('  未检测到局域网 IPv4 地址，请检查网络连接。');
    }
    console.log('  数据库文件：' + DB_FILE);
    console.log('  关闭此窗口即停止服务；学生将无法登录和同步。');
    console.log('============================================================');
    console.log('');
    if (!process.env.NO_OPEN) {
      exec('start "" "http://localhost:' + port + '"', { windowsHide: true }, () => {});
    }
  });
}
listenWithFallback(START_PORT, 20);

function shutdown() {
  console.log('\n正在保存数据并关闭服务…');
  try { saveStateNow(); } catch (_) {}
  try { sql.close(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1200);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('beforeExit', () => { try { saveStateNow(); } catch (_) {} });