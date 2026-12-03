'use strict';
// Simulator uji backend (BUKAN perangkat nyata). Semua data dikirim dengan simulated:true.
// Pakai: BASE=http://localhost:3000 DEVICE_KEY=... node simulator.js
const BASE = process.env.BASE || 'http://localhost:3000', KEY = process.env.DEVICE_KEY, EVERY = +process.env.EVERY_S || 5;
if (!KEY) { console.error('Set DEVICE_KEY'); process.exit(1); }
const POND = process.env.POND_DEVICE_ID || 'smartpond-esp32-1', FEEDER = process.env.FEEDER_DEVICE_ID || 'smartfeeder-esp32-2';
const post = async (p, b) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Key': KEY }, body: JSON.stringify(b) }); return r.json(); };
const rnd = (a, b) => a + Math.random() * (b - a);

const pond = { manual: false, aer: false, fill: false, drain: false, level: 55, ack: 0, t0: Date.now() };
const feeder = { motor: 'idle', dist: 12, ack: 0, ackOk: true, ackReason: '', events: [] };

// Logika kendali meniru aturan firmware: DO ON <4.0 / OFF >=4.5 (hysteresis); pompa isi ON <=50 / OFF >=70; pompa buang ON >=80 / OFF <=70.
const LMIN = 50, LMAX = 80, LMID = 70;
function applyControl(doV) {
  const alarms = [];
  if (pond.level <= LMIN) alarms.push('LEVEL_LOW'); if (pond.level >= LMAX) alarms.push('LEVEL_HIGH'); if (doV < 4) alarms.push(doV < 2 ? 'DO_CRIT' : 'DO_LOW');
  // interlock level berlaku di semua mode
  if (pond.fill && pond.level >= LMAX) { pond.fill = false; if (pond.manual) alarms.push('MANUAL_BLOCKED'); }
  if (pond.drain && pond.level <= LMIN) { pond.drain = false; if (pond.manual) alarms.push('MANUAL_BLOCKED'); }
  if (!pond.manual) {
    if (doV < 4.0) pond.aer = true; else if (doV >= 4.5) pond.aer = false;
    if (pond.level <= LMIN) pond.fill = true; else if (pond.level >= LMID) pond.fill = false;
    if (pond.level >= LMAX) pond.drain = true; else if (pond.level <= LMID) pond.drain = false;
  }
  if (pond.fill && pond.drain) { pond.fill = pond.drain = false; alarms.push('CMD_CONFLICT'); }
  return alarms;
}
async function tickPond() {
  const doV = rnd(3.4, 5.2);
  const alarms = applyControl(doV);
  if (pond.fill) pond.level = Math.min(85, pond.level + 2); if (pond.drain) pond.level = Math.max(45, pond.level - 2);
  const r = await post('/api/device/ingest', {
    device: POND, uptime_s: Math.floor((Date.now() - pond.t0) / 1000), mode: pond.manual ? 'manual' : 'auto', simulated: true,
    sensors: { temp_c: rnd(27, 29), ph: rnd(7.0, 7.6), do_mgl: doV, tan_mgl: rnd(0.1, 0.5), nh3u_mgl: rnd(0.003, 0.02), turb_ntu: rnd(20, 60), level_cm: pond.level },
    actuators: { aerator: pond.aer, fill_pump: pond.fill, drain_pump: pond.drain }, alarms, ack_id: pond.ack || undefined
  });
  pond.ack = 0;
  if (r.cmd_id) { // meniru ESP32: perintah manual tetap lewat interlock level dan isi/buang tidak boleh bersamaan
    if (r.mode) pond.manual = r.mode === 'manual';
    if (r.aerator !== undefined) pond.aer = !!r.aerator;
    if (r.fill !== undefined) pond.fill = !!r.fill && pond.level < LMAX; if (r.drain !== undefined) pond.drain = !!r.drain && pond.level > LMIN;
    if (pond.fill && pond.drain) pond.fill = pond.drain = false;
    pond.ack = r.cmd_id;
  }
  console.log('[pond]', JSON.stringify(r));
}
async function tickFeeder() {
  const r = await post('/api/device/feeder/ingest', { device: FEEDER, simulated: true, hopper_distance_cm: feeder.dist, motor: feeder.motor, feed_events: feeder.events, ack_id: feeder.ack || undefined, ack_ok: feeder.ackOk, ack_reason: feeder.ackReason });
  feeder.events = []; feeder.ack = 0;
  if (r.feed_grams) { feeder.events.push({ grams: r.feed_grams, source: 'manual', ok: true }); feeder.ack = r.cmd_id; feeder.ackOk = true; feeder.dist = Math.min(40, feeder.dist + r.feed_grams / 1000 * 0.8); }
  console.log('[feeder]', JSON.stringify({ ...r, schedules: (r.schedules || []).length }));
}
const loop = () => Promise.allSettled([tickPond(), tickFeeder()]).then(rs => rs.forEach(x => x.status === 'rejected' && console.error(x.reason.message)));
loop(); setInterval(loop, EVERY * 1000);
