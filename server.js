'use strict';
// FISHYYY backend: ESP32 -> API -> SQLite -> Website. Semua secret dari environment variable.
const envLib = require('./lib/env'); envLib.load();
const express = require('express'), Database = require('./lib/sqlite'), crypto = require('crypto'), path = require('path'), fs = require('fs');
const { migrate } = require('./lib/migrate');

const PORT = +process.env.PORT || 3000;
const DEVICE_KEY = process.env.DEVICE_KEY;
const cfgProblems = envLib.check();
if (cfgProblems.length) { console.error('\nKONFIGURASI BELUM LENGKAP:\n' + cfgProblems.map(x => ' - ' + x).join('\n') + '\n\nIsi file .env (salin dari .env.example), lalu jalankan ulang.'); process.exit(1); }
const PROD = process.env.NODE_ENV === 'production';
const REDELIVER_S = +process.env.CMD_REDELIVER_S || 30;       // perintah kolam (idempoten) dikirim ulang bila belum di-ack
const RETENTION_DAYS = +process.env.RETENTION_DAYS || 365;    // pemangkasan data lama
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
const OFFLINE_S = +process.env.OFFLINE_AFTER_S || 180;   // perangkat dianggap OFFLINE bila tak ada data selama ini
const CMD_TIMEOUT_S = +process.env.CMD_TIMEOUT_S || 120; // perintah tanpa acknowledgement -> kedaluwarsa
const POND = process.env.POND_DEVICE_ID || 'smartpond-esp32-1';
const FEEDER = process.env.FEEDER_DEVICE_ID || 'smartfeeder-esp32-2';
const HOPPER_KG = 10; // kapasitas rancangan (materi proyek)

// Kompatibilitas: bila ada database lama di ./fishyyy.db dan lokasi baru belum ada, tetap pakai yang lama (data tidak ditinggalkan).
const LEGACY_DB = path.join(__dirname, 'fishyyy.db'), NEW_DB = path.join(__dirname, 'database', 'fishyyy.db');
const DB_FILE = process.env.DB_PATH || (fs.existsSync(LEGACY_DB) && !fs.existsSync(NEW_DB) ? LEGACY_DB : NEW_DB);
try { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); } catch {}
let db;
try { db = new Database(DB_FILE); db.pragma('journal_mode=WAL'); db.pragma('foreign_keys=ON'); migrate(db, m => console.log(m)); }
catch (e) { console.error('\nDATABASE GAGAL DIBUKA/DIINISIALISASI: ' + e.message + '\nLokasi: ' + DB_FILE + '\nPeriksa izin folder, ruang disk, atau pulihkan dari backup (lihat docs/BACKUP-RESTORE.md).'); process.exit(1); }

const now = () => Math.floor(Date.now() / 1000);
const getSet = (k, d) => { const r = db.prepare('SELECT v FROM settings WHERE k=?').get(k); return r ? JSON.parse(r.v) : d; };
const setSet = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
const ev = (level, category, source, message) => db.prepare('INSERT INTO events(ts,level,category,source,message) VALUES(?,?,?,?,?)').run(now(), level, category, source, message);
const getDev = d => { const r = db.prepare('SELECT * FROM device_state WHERE device=?').get(d); return r ? { ...r, data: JSON.parse(r.data || '{}') } : null; };
const putDev = (d, sim, data, online = 1) => db.prepare('INSERT INTO device_state(device,last_seen,online,simulated,data) VALUES(?,?,?,?,?) ON CONFLICT(device) DO UPDATE SET last_seen=excluded.last_seen,online=excluded.online,simulated=excluded.simulated,data=excluded.data').run(d, now(), online, sim, JSON.stringify(data));
const isOnline = d => !!d && now() - d.last_seen <= OFFLINE_S;

// ---------- Autentikasi pengguna ----------
const ROLE = { viewer: 1, operator: 2, admin: 3 };
const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const addUser = (u, pw, role) => { const salt = crypto.randomBytes(16).toString('hex'); db.prepare('INSERT INTO users(username,salt,hash,role,created) VALUES(?,?,?,?,?)').run(u, salt, scrypt(pw, salt), role, Math.floor(Date.now() / 1000)); };
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
  const pw = process.env.ADMIN_PASS || crypto.randomBytes(9).toString('base64url'), an = process.env.ADMIN_USERNAME || process.env.ADMIN_USER || 'admin';
  addUser(an, pw, 'admin');
  console.log(`Akun admin dibuat: ${an} / ${process.env.ADMIN_PASS ? '(dari ADMIN_PASS)' : pw}  <- catat, hanya tampil sekali. Segera ganti password lewat menu Pengaturan.`);
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => { const i = c.indexOf('='); return i > 0 ? [c.slice(0, i).trim(), c.slice(i + 1).trim()] : null; }).filter(Boolean));
const audit = (user, action, detail, ip) => { try { db.prepare('INSERT INTO audit_log(ts,user,action,detail,ip) VALUES(?,?,?,?,?)').run(now(), user || null, action, String(detail || '').slice(0, 300), ip || null); } catch (e) { console.error('audit gagal:', e.message); } };
const fails = new Map();
const need = role => (req, res, next) => {
  const sid = cookie(req).fy_sid;
  const r = sid && db.prepare('SELECT u.id,u.username,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.sid=? AND s.exp>? AND COALESCE(u.disabled,0)=0').get(sha(sid), now());
  if (!r) return res.status(401).json({ error: 'Belum login' });
  if (ROLE[r.role] < ROLE[role]) return res.status(403).json({ error: 'Hak akses tidak cukup' });
  req.user = r; next();
};
const devAuth = (req, res, next) => {
  const k = Buffer.from(String(req.headers['x-device-key'] || '')), d = Buffer.from(DEVICE_KEY);
  if (k.length !== d.length || !crypto.timingSafeEqual(k, d)) return res.status(401).json({ error: 'Device key salah' });
  next();
};

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (PROD && !req.secure && req.path !== '/api/health') { // produksi wajib HTTPS (di belakang proxy: X-Forwarded-Proto)
    if (['GET', 'HEAD'].includes(req.method) && !req.path.startsWith('/api')) return res.redirect(308, 'https://' + (process.env.PUBLIC_BASE_URL ? new URL(process.env.PUBLIC_BASE_URL).host : req.headers.host) + req.originalUrl);
    return res.status(426).json({ error: 'Gunakan HTTPS' });
  }
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.use((req, res, next) => { // mutasi wajib JSON (mitigasi CSRF bersama SameSite=Strict)
  if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json')) return res.status(415).json({ error: 'Content-Type harus application/json' });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/auth/login', (req, res) => {
  const f = fails.get(req.ip) || { n: 0, until: 0 };
  if (f.n >= 10 && f.until > Date.now()) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi nanti.' });
  const { username, password } = req.body || {};
  const u = typeof username === 'string' && typeof password === 'string' && db.prepare('SELECT * FROM users WHERE username=?').get(username);
  const dummySalt = '00000000000000000000000000000000';
  const hashNow = scrypt(typeof password === 'string' ? password : '', u ? u.salt : dummySalt); // waktu proses sama utk user ada/tidak ada
  const ok = u && !u.disabled && crypto.timingSafeEqual(Buffer.from(hashNow), Buffer.from(u.hash));
  if (!ok) { fails.set(req.ip, { n: f.n + 1, until: Date.now() + 15 * 60e3 }); audit(typeof username === 'string' ? username.slice(0, 32) : null, 'login_gagal', '', req.ip); return res.status(401).json({ error: 'Username atau password salah' }); }
  fails.delete(req.ip);
  const sid = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(sid), u.id, now() + 43200);
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `fy_sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}`);
  ev('info', 'akses', u.username, 'Login berhasil'); audit(u.username, 'login', '', req.ip);
  res.json({ username: u.username, role: u.role });
});
app.post('/api/auth/logout', (req, res) => { const s = cookie(req).fy_sid; if (s) db.prepare('DELETE FROM sessions WHERE sid=?').run(sha(s)); res.set('Set-Cookie', 'fy_sid=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict' + (req.secure ? '; Secure' : '')); res.json({ ok: true }); });
app.get('/api/auth/me', need('viewer'), (req, res) => res.json(req.user));
const pwOk = pw => typeof pw === 'string' && pw.length >= 8 && pw.length <= 128;
app.post('/api/auth/password', need('viewer'), (req, res) => {
  const { current, next } = req.body || {};
  if (!pwOk(next)) return res.status(400).json({ error: 'Password baru minimal 8 karakter.' });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (typeof current !== 'string' || !crypto.timingSafeEqual(Buffer.from(scrypt(current, u.salt)), Buffer.from(u.hash))) return res.status(403).json({ error: 'Password saat ini salah.' });
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET salt=?,hash=? WHERE id=?').run(salt, scrypt(next, salt), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND sid<>?').run(u.id, sha(cookie(req).fy_sid)); // sesi lain dicabut
  audit(u.username, 'ganti_password', '', req.ip); res.json({ ok: true });
});
app.get('/api/users', need('admin'), (req, res) => res.json(db.prepare('SELECT id,username,role,COALESCE(disabled,0) disabled,created FROM users ORDER BY id').all()));
app.put('/api/users/:id', need('admin'), (req, res) => {
  const id = +req.params.id, t = db.prepare('SELECT * FROM users WHERE id=?').get(id), b = req.body || {};
  if (!t) return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
  const role = b.role === undefined ? t.role : b.role, dis = b.disabled === undefined ? t.disabled : (b.disabled ? 1 : 0);
  if (!ROLE[role]) return res.status(400).json({ error: 'Role tidak valid' });
  const adminsAfter = db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin' AND COALESCE(disabled,0)=0 AND id<>?").get(id).n + (role === 'admin' && !dis ? 1 : 0);
  if (adminsAfter < 1) return res.status(409).json({ error: 'Harus tersisa minimal satu admin aktif.' });
  if (b.password !== undefined) { if (!pwOk(b.password)) return res.status(400).json({ error: 'Password minimal 8 karakter.' }); const salt = crypto.randomBytes(16).toString('hex'); db.prepare('UPDATE users SET salt=?,hash=? WHERE id=?').run(salt, scrypt(b.password, salt), id); }
  db.prepare('UPDATE users SET role=?,disabled=? WHERE id=?').run(role, dis, id);
  if (dis || b.password !== undefined) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  audit(req.user.username, 'ubah_pengguna', `${t.username}: role=${role} nonaktif=${dis}${b.password !== undefined ? ' password_direset' : ''}`, req.ip); res.json({ ok: true });
});
app.get('/api/audit', need('admin'), (req, res) => res.json(db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(Math.min(+req.query.limit || 100, 500))));
app.post('/api/users', need('admin'), (req, res) => {
  const { username, password, role } = req.body || {};
  if (!/^[a-zA-Z0-9_]{3,32}$/.test(username || '') || typeof password !== 'string' || password.length < 8 || !ROLE[role]) return res.status(400).json({ error: 'Username 3-32 karakter (huruf/angka/_), password min. 8, role: viewer/operator/admin' });
  try { addUser(username, password, role); ev('info', 'akses', req.user.username, `Pengguna ${username} (${role}) dibuat`); audit(req.user.username, 'buat_pengguna', `${username} (${role})`, req.ip); res.json({ ok: true }); }
  catch { res.status(409).json({ error: 'Username sudah ada' }); }
});

// ---------- API perangkat (autentikasi X-Device-Key) ----------
const RANGE = { temp_c: [-5, 60], ph: [0, 14], do_mgl: [0, 25], tan_mgl: [0, 50], nh3u_mgl: [0, 50], turb_ntu: [0, 5000], level_cm: [-1, 500] };
const ALARMS = ['DO_LOW', 'DO_CRIT', 'TEMP', 'PH', 'NH3', 'TURB', 'LEVEL_LOW', 'LEVEL_HIGH', 'SENSOR_FAULT', 'PUMP_TIMEOUT', 'PUMP_FAULT', 'ESTOP', 'CMD_CONFLICT', 'MANUAL_BLOCKED', 'COMM'];
const CRIT = ['DO_CRIT', 'PUMP_FAULT', 'SENSOR_FAULT', 'ESTOP'];
const ALM_TXT = { DO_LOW: 'DO rendah', DO_CRIT: 'DO kritis', TEMP: 'Suhu di luar batas', PH: 'pH di luar batas', NH3: 'Amonia tinggi', TURB: 'Kekeruhan tinggi', LEVEL_LOW: 'Level air di batas minimum', LEVEL_HIGH: 'Level air di batas maksimum', SENSOR_FAULT: 'Sensor gangguan', PUMP_TIMEOUT: 'Pompa melewati batas waktu/cooldown', PUMP_FAULT: 'Gangguan pompa (level tidak berubah)', ESTOP: 'Emergency Stop aktif', CMD_CONFLICT: 'Perintah bertentangan (isi & buang)', MANUAL_BLOCKED: 'Perintah manual diblokir interlock', COMM: 'Komunikasi server terputus' };
const ACT = { aerator: 'Aerator', fill_pump: 'Pompa Pengisian', drain_pump: 'Pompa Pembuangan' };
// Batas proteksi level kolam (cm). Tinggi kolam 100 cm; MIN 50, MAX 80. Dapat diubah lewat env.
const LEVEL_MIN = +process.env.LEVEL_MIN_CM || 50, LEVEL_MAX = +process.env.LEVEL_MAX_CM || 80;

// Perintah kolam (set status aktuator) idempoten -> boleh dikirim ulang bila ack belum datang (balasan HTTP bisa hilang).
// Perintah pakan (feed_grams) TIDAK idempoten -> hanya sekali kirim, agar tidak memberi pakan ganda.
function nextCmd(device) {
  const t = now(), redeliver = device === POND ? " OR (status='sent' AND sent_at<=" + (t - REDELIVER_S) + ')' : '';
  const c = db.prepare(`SELECT * FROM commands WHERE device=? AND (status='pending'${redeliver}) ORDER BY id LIMIT 1`).get(device);
  if (c) db.prepare("UPDATE commands SET status='sent',sent_at=? WHERE id=?").run(t, c.id);
  return c;
}
function closeCmd(id, ok, reason, source) {
  const c = db.prepare('SELECT * FROM commands WHERE id=?').get(id);
  db.prepare('UPDATE commands SET status=?,reason=?,acked_at=? WHERE id=?').run(ok ? 'executed' : 'rejected', ok ? null : (reason || null), now(), id);
  ev(ok ? 'info' : 'warning', 'perintah', source, `Perintah "${c.summary}" ${ok ? 'dikonfirmasi dijalankan' : 'DITOLAK perangkat: ' + reason}`);
}

app.post('/api/device/ingest', devAuth, (req, res) => {
  const b = req.body || {};
  if (b.device !== POND) return res.status(400).json({ error: 'device tidak dikenal' });
  const s = b.sensors && typeof b.sensors === 'object' ? b.sensors : {}, v = {}, invalid = [];
  for (const k in RANGE) { const x = s[k]; if (x == null) { v[k] = null; continue; } if (typeof x === 'number' && x >= RANGE[k][0] && x <= RANGE[k][1]) v[k] = x; else { v[k] = null; invalid.push(k); } }
  const a = b.actuators || {}, act = { aerator: !!a.aerator, fill_pump: !!a.fill_pump, drain_pump: !!a.drain_pump };
  const alarms = (Array.isArray(b.alarms) ? b.alarms : []).filter(x => ALARMS.includes(x));
  const sim = b.simulated === true ? 1 : 0, mode = b.mode === 'manual' ? 'manual' : 'auto', t = now();
  const prev = getDev(POND), pd = prev ? prev.data : null;
  // Duplikat (retry): payload membawa seq yang sama dengan sebelumnya dan uptime sama -> jangan simpan pembacaan ganda. seq opsional (firmware lama tetap kompatibel).
  const seq = Number.isInteger(b.seq) ? b.seq : null, upt = +b.uptime_s || 0;
  const dup = seq !== null && !!pd && pd.seq === seq && pd.uptime_s === upt;
  if (!dup) db.prepare('INSERT INTO readings(ts,simulated,temp_c,ph,do_mgl,tan_mgl,nh3u_mgl,turb_ntu,level_cm) VALUES(?,?,?,?,?,?,?,?,?)').run(t, sim, v.temp_c, v.ph, v.do_mgl, v.tan_mgl, v.nh3u_mgl, v.turb_ntu, v.level_cm);
  putDev(POND, sim, { sensors: v, act, alarms, mode, invalid, uptime_s: upt, seq });
  if (prev && (!prev.online || !isOnline(prev))) ev('info', 'koneksi', 'ESP32 Monitoring', 'Perangkat kembali ONLINE');
  if (!prev) ev('info', 'koneksi', 'ESP32 Monitoring', 'Data pertama diterima dari perangkat');
  if (pd) {
    for (const k in ACT) if (pd.act[k] !== act[k]) ev('info', 'aktuator', ACT[k], `${ACT[k]} ${act[k] ? 'AKTIF' : 'NONAKTIF'}`);
    if (pd.mode !== mode) ev('info', 'mode', 'ESP32 Monitoring', `Mode berubah ke ${mode.toUpperCase()}`);
  }
  const pa = pd ? pd.alarms : [];
  for (const x of alarms) if (!pa.includes(x)) ev(CRIT.includes(x) ? 'critical' : 'warning', 'alarm', 'ESP32 Monitoring', ALM_TXT[x]);
  for (const x of pa) if (!alarms.includes(x)) ev('info', 'alarm', 'ESP32 Monitoring', `Pulih: ${ALM_TXT[x]}`);
  // Acknowledgement: status aktual yang dilaporkan ESP32 dibandingkan dengan perintah
  const ackId = +b.ack_id;
  if (ackId) {
    const c = db.prepare("SELECT * FROM commands WHERE id=? AND device=? AND status='sent'").get(ackId, POND);
    if (c) {
      const p = JSON.parse(c.payload), bad = [];
      if (p.mode && p.mode !== mode) bad.push('mode');
      if (p.aerator !== undefined && !!p.aerator !== act.aerator) bad.push('aerator');
      if (p.fill !== undefined && !!p.fill !== act.fill_pump) bad.push('pompa pengisian');
      if (p.drain !== undefined && !!p.drain !== act.drain_pump) bad.push('pompa pembuangan');
      if (p.reset && alarms.includes('PUMP_FAULT')) bad.push('reset gangguan');
      const why = ['ESTOP', 'LEVEL_LOW', 'LEVEL_HIGH', 'PUMP_FAULT', 'PUMP_TIMEOUT', 'CMD_CONFLICT', 'MANUAL_BLOCKED', 'SENSOR_FAULT'].filter(x => alarms.includes(x)).map(x => ALM_TXT[x]);
      closeCmd(c.id, !bad.length, bad.length ? `${bad.join(', ')} tidak sesuai perintah. ${why.length ? 'Alarm: ' + why.join('; ') : 'Tidak ada alarm interlock tercatat'}` : null, 'ESP32 Monitoring');
    }
  }
  const c = nextCmd(POND);
  res.json(c ? { cmd_id: c.id, ...JSON.parse(c.payload) } : {});
});

app.post('/api/device/feeder/ingest', devAuth, (req, res) => {
  const b = req.body || {};
  if (b.device !== FEEDER) return res.status(400).json({ error: 'device tidak dikenal' });
  const dist = typeof b.hopper_distance_cm === 'number' && b.hopper_distance_cm >= 0 && b.hopper_distance_cm <= 500 ? b.hopper_distance_cm : null;
  const motor = ['idle', 'running', 'fault'].includes(b.motor) ? b.motor : 'idle', sim = b.simulated === true ? 1 : 0;
  const prev = getDev(FEEDER);
  putDev(FEEDER, sim, { distance_cm: dist, motor });
  if (!prev || !prev.online || !isOnline(prev)) ev('info', 'koneksi', 'ESP32 Smart Feeder', prev ? 'Perangkat kembali ONLINE' : 'Data pertama diterima dari perangkat');
  if (prev && prev.data.motor !== motor && motor === 'fault') ev('critical', 'alarm', 'Motor Feeder', 'Motor feeder GANGGUAN');
  for (const e of (Array.isArray(b.feed_events) ? b.feed_events.slice(0, 20) : [])) {
    const g = +e.grams; if (!(g > 0 && g <= 10000)) continue;
    const src = e.source === 'manual' ? 'manual' : 'jadwal', ok = e.ok !== false;
    // e.id (opsional) = ID unik kejadian dari ESP32 #2; bila dikirim ulang (retry) tidak dicatat dua kali.
    const key = e.id != null && /^[\w.:-]{1,64}$/.test(String(e.id)) ? FEEDER + ':' + e.id : null;
    const r = db.prepare('INSERT OR IGNORE INTO feed_logs(ts,grams,source,ok,note,simulated,evt_key) VALUES(?,?,?,?,?,?,?)').run(now(), g, src, ok ? 1 : 0, String(e.note || '').slice(0, 120) || null, sim, key);
    if (r.changes) ev(ok ? 'info' : 'warning', 'pakan', 'Smart Fish Feeder', `Pemberian pakan ${src} ${g} g ${ok ? 'selesai' : 'GAGAL'}`);
  }
  const ackId = +b.ack_id;
  if (ackId) { const c = db.prepare("SELECT * FROM commands WHERE id=? AND device=? AND status='sent'").get(ackId, FEEDER); if (c) closeCmd(c.id, b.ack_ok === true, String(b.ack_reason || 'Ditolak perangkat').slice(0, 160), 'ESP32 Smart Feeder'); }
  const c = nextCmd(FEEDER);
  const sch = db.prepare('SELECT id,time,grams,days FROM schedules WHERE enabled=1 ORDER BY time').all().map(r => ({ ...r, days: JSON.parse(r.days) }));
  res.json({ ...(c ? { cmd_id: c.id, ...JSON.parse(c.payload) } : {}), auto_enabled: getSet('feeder_auto', true), schedules: sch });
});

app.post('/api/device/energy', devAuth, (req, res) => {
  const b = req.body || {}, ER = { panel_v: [0, 100], panel_a: [0, 100], panel_w: [0, 2000], batt_v: [0, 60], soc: [0, 100], load_w: [0, 5000] };
  const n = k => (typeof b[k] === 'number' && isFinite(b[k]) && b[k] >= ER[k][0] && b[k] <= ER[k][1] ? b[k] : null); // di luar rentang fisik -> dianggap tidak valid
  const r = { panel_v: n('panel_v'), panel_a: n('panel_a'), panel_w: n('panel_w'), batt_v: n('batt_v'), soc: n('soc'), load_w: n('load_w') };
  if (Object.values(r).every(x => x === null)) return res.status(400).json({ error: 'Tidak ada nilai energi valid' });
  db.prepare('INSERT INTO energy(ts,simulated,panel_v,panel_a,panel_w,batt_v,soc,load_w) VALUES(?,?,?,?,?,?,?,?)').run(now(), b.simulated === true ? 1 : 0, r.panel_v, r.panel_a, r.panel_w, r.batt_v, r.soc, r.load_w);
  res.json({ ok: true });
});

// ---------- API website ----------
const RANGES = { '1h': 3600, '6h': 21600, '24h': 86400, '7d': 604800 };
const rangeOf = q => RANGES[q] || 3600;

app.get('/api/state', need('viewer'), (req, res) => {
  const p = getDev(POND), f = getDev(FEEDER), cal = getSet('feeder_cal', null);
  const e = db.prepare('SELECT * FROM energy ORDER BY id DESC LIMIT 1').get();
  let stock = { calibrated: false, pct: null, kg: null };
  if (f && f.data.distance_cm != null && cal && cal.empty_cm > cal.full_cm) {
    const pct = Math.max(0, Math.min(100, (cal.empty_cm - f.data.distance_cm) / (cal.empty_cm - cal.full_cm) * 100));
    stock = { calibrated: true, pct: Math.round(pct), kg: +(pct / 100 * HOPPER_KG).toFixed(1) };
  }
  res.json({
    server_time: now(), offline_after_s: OFFLINE_S, hopper_kg: HOPPER_KG, feeder_auto: getSet('feeder_auto', true),
    pond: { online: isOnline(p), last_seen: p?.last_seen || null, simulated: !!p?.simulated, ...(p ? p.data : { sensors: {}, act: {}, alarms: [], mode: 'auto' }) },
    feeder: { online: isOnline(f), last_seen: f?.last_seen || null, simulated: !!f?.simulated, distance_cm: f?.data.distance_cm ?? null, motor: f?.data.motor || null, stock },
    energy: { connected: !!e && now() - e.ts <= OFFLINE_S, latest: e || null },
    unhandled: db.prepare("SELECT COUNT(*) n FROM events WHERE handled=0 AND level IN ('warning','critical')").get().n
  });
});

app.get('/api/readings', need('viewer'), (req, res) => {
  const span = rangeOf(req.query.range), bucket = Math.max(1, Math.ceil(span / 150)), from = now() - span;
  const rows = db.prepare(`SELECT (ts/?)*? AS t,AVG(temp_c) temp_c,AVG(ph) ph,AVG(do_mgl) do_mgl,AVG(tan_mgl) tan_mgl,AVG(nh3u_mgl) nh3u_mgl,AVG(turb_ntu) turb_ntu,AVG(level_cm) level_cm,MAX(simulated) simulated FROM readings WHERE ts>=? GROUP BY t ORDER BY t`).all(bucket, bucket, from);
  res.json({ range: req.query.range || '1h', points: rows });
});
app.get('/api/readings/table', need('viewer'), (req, res) =>
  res.json(db.prepare('SELECT * FROM readings WHERE ts>=? ORDER BY ts DESC LIMIT ?').all(now() - rangeOf(req.query.range), Math.min(+req.query.limit || 100, 500))));
app.get('/api/readings.csv', need('viewer'), (req, res) => {
  const rows = db.prepare('SELECT * FROM readings WHERE ts>=? ORDER BY ts').all(now() - rangeOf(req.query.range));
  const h = ['waktu_iso', 'simulated', 'temp_c', 'ph', 'do_mgl', 'tan_mgl', 'nh3u_mgl', 'turb_ntu', 'level_cm'];
  const out = [h.join(',')].concat(rows.map(r => [new Date(r.ts * 1000).toISOString(), r.simulated ? 'true' : 'false', ...h.slice(2).map(k => r[k] ?? '')].join(',')));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="fishyyy-sensor-${req.query.range || '1h'}.csv"` }).send(out.join('\n'));
});

app.post('/api/control', need('operator'), (req, res) => {
  const { target, value } = req.body || {};
  const p = getDev(POND);
  if (!isOnline(p)) return res.status(409).json({ error: 'ESP32 Monitoring OFFLINE. Perintah tidak dikirim.' });
  const d = p.data;
  if (db.prepare("SELECT 1 FROM commands WHERE device=? AND status IN('pending','sent')").get(POND)) return res.status(409).json({ error: 'Masih ada perintah yang menunggu konfirmasi ESP32.' });
  let payload, summary;
  if (target === 'mode' && ['auto', 'manual'].includes(value)) { payload = { mode: value }; summary = `Mode ${value.toUpperCase()}`; }
  else if (target === 'reset') { payload = { mode: d.mode, reset: true }; summary = 'Reset gangguan pompa'; }
  else if (['aerator', 'fill', 'drain'].includes(target) && (value === 0 || value === 1)) {
    const name = { aerator: 'Aerator', fill: 'Pompa Pengisian', drain: 'Pompa Pembuangan' }[target];
    if (value === 1 && d.alarms.includes('ESTOP')) return res.status(409).json({ error: 'Emergency Stop aktif. Perintah tidak dapat dijalankan dari website.' });
    // Pompa hanya boleh ON bila parameternya terpenuhi: level valid dan berada di dalam batas proteksi.
    if (value === 1 && (target === 'fill' || target === 'drain')) {
      const lv = d.sensors?.level_cm;
      if (typeof lv !== 'number' || !Number.isFinite(lv) || (d.alarms || []).includes('SENSOR_FAULT')) return res.status(409).json({ error: 'Level air tidak valid. Pompa tidak boleh dinyalakan (fail-safe).' });
      if (target === 'fill' && lv >= LEVEL_MAX) return res.status(409).json({ error: `Level ${lv.toFixed(1)} cm sudah di batas maksimum (${LEVEL_MAX} cm). Pompa pengisian ditolak.` });
      if (target === 'drain' && lv <= LEVEL_MIN) return res.status(409).json({ error: `Level ${lv.toFixed(1)} cm sudah di batas minimum (${LEVEL_MIN} cm). Pompa pembuangan ditolak.` });
    }
    if (value === 1 && target === 'fill' && d.act.drain_pump) return res.status(409).json({ error: 'Pompa pembuangan sedang aktif. Pompa pengisian dan pembuangan tidak boleh aktif bersamaan.' });
    if (value === 1 && target === 'drain' && d.act.fill_pump) return res.status(409).json({ error: 'Pompa pengisian sedang aktif. Pompa pengisian dan pembuangan tidak boleh aktif bersamaan.' });
    payload = { mode: 'manual', [target]: value };
    if (value === 1 && target === 'fill') payload.drain = 0;   // hindari CMD_CONFLICT dari perintah lama yang tersimpan di ESP32
    if (value === 1 && target === 'drain') payload.fill = 0;
    summary = `${name} ${value ? 'ON' : 'OFF'} (manual)`;
  } else return res.status(400).json({ error: 'Perintah tidak valid' });
  const id = db.prepare('INSERT INTO commands(device,payload,summary,status,user,created) VALUES(?,?,?,?,?,?)').run(POND, JSON.stringify(payload), summary, 'pending', req.user.username, now()).lastInsertRowid;
  ev('info', 'perintah', req.user.username, `Perintah dikirim: ${summary} (menunggu konfirmasi ESP32)`); audit(req.user.username, 'perintah_kolam', summary, req.ip);
  res.json({ id, status: 'pending' });
});
app.get('/api/commands', need('viewer'), (req, res) =>
  res.json(db.prepare('SELECT id,device,summary,status,reason,user,created,acked_at FROM commands ORDER BY id DESC LIMIT ?').all(Math.min(+req.query.limit || 10, 100))));

// Jadwal & pakan
const validSch = b => /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time || '') && Number.isInteger(b.grams) && b.grams >= 1 && b.grams <= 10000 && Array.isArray(b.days) && b.days.length && b.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6);
const schOut = r => ({ ...r, days: JSON.parse(r.days), enabled: !!r.enabled });
app.get('/api/schedules', need('viewer'), (req, res) => res.json({ auto: getSet('feeder_auto', true), items: db.prepare('SELECT * FROM schedules ORDER BY time').all().map(schOut) }));
app.post('/api/schedules', need('operator'), (req, res) => {
  const b = req.body || {}; if (!validSch(b)) return res.status(400).json({ error: 'Jadwal tidak valid (HH:MM, 1-10000 g, hari 0-6)' });
  const id = db.prepare('INSERT INTO schedules(time,grams,days,enabled) VALUES(?,?,?,?)').run(b.time, b.grams, JSON.stringify([...new Set(b.days)].sort()), b.enabled === false ? 0 : 1).lastInsertRowid;
  ev('info', 'pakan', req.user.username, `Jadwal pakan ${b.time} (${b.grams} g) ditambahkan`); res.json({ id });
});
app.put('/api/schedules/:id', need('operator'), (req, res) => {
  const b = req.body || {}, cur = db.prepare('SELECT * FROM schedules WHERE id=?').get(+req.params.id);
  if (!cur) return res.status(404).json({ error: 'Jadwal tidak ditemukan' });
  const n = { time: b.time ?? cur.time, grams: b.grams ?? cur.grams, days: b.days ?? JSON.parse(cur.days) };
  if (!validSch(n)) return res.status(400).json({ error: 'Jadwal tidak valid' });
  db.prepare('UPDATE schedules SET time=?,grams=?,days=?,enabled=? WHERE id=?').run(n.time, n.grams, JSON.stringify([...new Set(n.days)].sort()), b.enabled === undefined ? cur.enabled : (b.enabled ? 1 : 0), cur.id);
  ev('info', 'pakan', req.user.username, `Jadwal pakan #${cur.id} diubah`); res.json({ ok: true });
});
app.delete('/api/schedules/:id', need('operator'), (req, res) => { db.prepare('DELETE FROM schedules WHERE id=?').run(+req.params.id); ev('info', 'pakan', req.user.username, `Jadwal pakan #${+req.params.id} dihapus`); res.json({ ok: true }); });
app.put('/api/settings/feeder-auto', need('operator'), (req, res) => { setSet('feeder_auto', req.body?.enabled === true); ev('info', 'pakan', req.user.username, `Jadwal otomatis ${req.body?.enabled === true ? 'DIAKTIFKAN' : 'DINONAKTIFKAN'}`); res.json({ ok: true }); });
app.post('/api/feeder/feed', need('operator'), (req, res) => {
  const g = req.body?.grams, f = getDev(FEEDER);
  if (!Number.isInteger(g) || g < 1 || g > 10000) return res.status(400).json({ error: 'Jumlah pakan harus bilangan bulat 1-10000 gram' });
  if (!isOnline(f)) return res.status(409).json({ error: 'ESP32 Smart Feeder OFFLINE. Perintah tidak dikirim.' });
  if (f.data.motor !== 'idle') return res.status(409).json({ error: `Motor feeder sedang ${f.data.motor === 'fault' ? 'GANGGUAN' : 'bekerja'}.` });
  if (db.prepare("SELECT 1 FROM commands WHERE device=? AND status IN('pending','sent')").get(FEEDER)) return res.status(409).json({ error: 'Masih ada perintah yang menunggu konfirmasi ESP32.' });
  const id = db.prepare('INSERT INTO commands(device,payload,summary,status,user,created) VALUES(?,?,?,?,?,?)').run(FEEDER, JSON.stringify({ feed_grams: g }), `Beri pakan manual ${g} g`, 'pending', req.user.username, now()).lastInsertRowid;
  ev('info', 'perintah', req.user.username, `Perintah dikirim: beri pakan manual ${g} g (menunggu konfirmasi ESP32)`); audit(req.user.username, 'pakan_manual', g + ' g', req.ip); res.json({ id, status: 'pending' });
});
app.get('/api/feed-logs', need('viewer'), (req, res) => res.json(db.prepare('SELECT * FROM feed_logs ORDER BY id DESC LIMIT ?').all(Math.min(+req.query.limit || 20, 200))));
app.put('/api/settings/feeder-cal', need('admin'), (req, res) => {
  const { full_cm, empty_cm } = req.body || {};
  if (![full_cm, empty_cm].every(x => typeof x === 'number' && x >= 0 && x <= 500) || empty_cm <= full_cm) return res.status(400).json({ error: 'Jarak hopper penuh harus lebih kecil dari jarak hopper kosong (cm)' });
  setSet('feeder_cal', { full_cm, empty_cm }); ev('info', 'akses', req.user.username, 'Kalibrasi stok pakan diperbarui'); audit(req.user.username, 'kalibrasi_feeder', `penuh=${full_cm} kosong=${empty_cm}`, req.ip); res.json({ ok: true });
});
app.get('/api/settings/feeder-cal', need('viewer'), (req, res) => res.json(getSet('feeder_cal', null)));

app.get('/api/events', need('viewer'), (req, res) => {
  const w = [], a = [];
  if (['info', 'warning', 'critical'].includes(req.query.level)) { w.push('level=?'); a.push(req.query.level); }
  if (req.query.category) { w.push('category=?'); a.push(String(req.query.category)); }
  if (req.query.open === '1') w.push("handled=0 AND level IN ('warning','critical')");
  res.json(db.prepare(`SELECT * FROM events ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...a, Math.min(+req.query.limit || 50, 300)));
});
app.post('/api/events/:id/handle', need('operator'), (req, res) => {
  const id = +req.params.id; if (!db.prepare('SELECT 1 FROM events WHERE id=?').get(id)) return res.status(404).json({ error: 'Notifikasi tidak ditemukan' });
  const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 300) : null;
  db.prepare('UPDATE events SET handled=1,handled_by=?,handled_at=? WHERE id=?').run(req.user.username, now(), id);
  db.prepare('INSERT INTO event_actions(event_id,ts,user,note) VALUES(?,?,?,?)').run(id, now(), req.user.username, note || 'Ditandai ditangani');
  res.json({ ok: true });
});
app.get('/api/events/:id/actions', need('viewer'), (req, res) => res.json(db.prepare('SELECT ts,user,note FROM event_actions WHERE event_id=? ORDER BY id').all(+req.params.id)));
app.get('/api/energy', need('viewer'), (req, res) => { // dirata-rata per bucket agar seluruh rentang tercakup (bukan dipotong 300 baris terakhir)
  const span = rangeOf(req.query.range), bucket = Math.max(1, Math.ceil(span / 300));
  res.json(db.prepare('SELECT (ts/?)*? AS ts,AVG(panel_v) panel_v,AVG(panel_a) panel_a,AVG(panel_w) panel_w,AVG(batt_v) batt_v,AVG(soc) soc,AVG(load_w) load_w,MAX(simulated) simulated FROM energy WHERE ts>=? GROUP BY 1 ORDER BY 1').all(bucket, bucket, now() - span));
});

// Health-check ringan untuk platform hosting / monitoring (tanpa data sensitif)
app.get('/api/health', (req, res) => {
  let dbOk = false; try { dbOk = db.prepare('SELECT 1 v').get().v === 1; } catch {}
  res.status(dbOk ? 200 : 503).json({ status: dbOk ? 'ok' : 'error', database: dbOk ? 'ok' : 'error', uptime_s: Math.floor(process.uptime()), time: now() });
});
app.post('/api/admin/backup', need('admin'), async (req, res) => {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const name = 'fishyyy-' + new Date().toISOString().replace(/[:.]/g, '-') + '.db', dest = path.join(BACKUP_DIR, name);
    await db.backup(dest); audit(req.user.username, 'backup', name, req.ip); res.json({ ok: true, file: name });
  } catch (e) { console.error('backup gagal:', e.message); res.status(500).json({ error: 'Backup gagal. Periksa ruang disk dan izin folder backups.' }); }
});
app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan' }));
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.status ? 'Request tidak valid' : 'Kesalahan server' }));

// ---------- Pemeriksaan berkala: timeout perintah & status koneksi ----------
setInterval(() => {
  const t = now();
  for (const c of db.prepare("SELECT * FROM commands WHERE status IN('pending','sent') AND created<?").all(t - CMD_TIMEOUT_S)) {
    db.prepare("UPDATE commands SET status='expired',reason=? WHERE id=?").run('Tidak ada konfirmasi dari ESP32 dalam batas waktu', c.id);
    ev('warning', 'perintah', 'Server', `Perintah "${c.summary}" kedaluwarsa tanpa konfirmasi ESP32`);
  }
  for (const d of db.prepare('SELECT * FROM device_state WHERE online=1').all())
    if (t - d.last_seen > OFFLINE_S) { db.prepare('UPDATE device_state SET online=0 WHERE device=?').run(d.device); ev('warning', 'koneksi', d.device === POND ? 'ESP32 Monitoring' : 'ESP32 Smart Feeder', 'Perangkat OFFLINE (tidak ada data)'); }
  db.prepare('DELETE FROM sessions WHERE exp<?').run(t);
  for (const [ip, f] of fails) if (f.until < Date.now()) fails.delete(ip);
}, 10000);
const prune = () => { const cut = now() - RETENTION_DAYS * 86400; for (const t of ['readings', 'energy', 'events', 'audit_log']) { try { db.prepare(`DELETE FROM ${t} WHERE ts<?`).run(cut); } catch (e) { console.error('pemangkasan', t, e.message); } } };
setInterval(prune, 6 * 3600e3);

const server = app.listen(PORT, () => console.log(`FISHYYY berjalan di port ${PORT} (${PROD ? 'produksi' : 'pengembangan'}). Database: ${DB_FILE}`));
let closing = false;
function shutdown(sig) {
  if (closing) return; closing = true; console.log(`${sig}: menghentikan server...`);
  server.close(() => { try { db.close(); } catch {} console.log('Selesai.'); process.exit(0); });
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT')); process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', e => { console.error('uncaughtException:', e); shutdown('uncaughtException'); });
process.on('unhandledRejection', e => console.error('unhandledRejection:', e));
