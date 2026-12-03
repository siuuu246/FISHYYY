# FISHYYY — Smart Pond (backend + website + integrasi Wokwi)

Arsitektur: `ESP32 #1 / #2 → HTTPS JSON → Express API → SQLite → Website`.
Teknologi: Node.js + Express (ringan, satu proses), SQLite (tanpa server DB terpisah, cukup untuk satu kolam), frontend HTML/JS tanpa build.

## Status jujur
- Backend diuji lokal dengan `simulator.js`: login, ingest, perintah + acknowledgement, interlock isi/buang, ekspor CSV, penolakan device key salah. **Belum diuji dengan Wokwi sungguhan**, dan UI belum diuji di browser oleh penyusun.
- `wokwi-esp32-1/sketch.ino` hasil patch **belum dikompilasi**. Perubahan hanya: HTTPS (`setInsecure()` = khusus simulasi), header `X-Device-Key`, dan `ack_id`. Logika kendali (`control_logic.h`) tidak diubah.
- Firmware ESP32 #2 (feeder) **tidak dibuat**: pin dan aktuatornya belum ditentukan di materi. Kontrak API tersedia di bawah; `simulator.js` meniru feeder.
- Sensor energi surya belum ada, jadi halaman Energi menampilkan "Belum Terhubung" sampai ada data di `/api/device/energy`.
- Waktu data = waktu terima di server (ESP32 hanya mengirim uptime).
- Stok pakan tampil hanya setelah kalibrasi jarak penuh/kosong diisi di Pengaturan, dan selalu berstatus estimasi.

## Menjalankan
```
npm install
DEVICE_KEY=<acak, min 16 karakter> ADMIN_PASS=<password admin> npm start
# uji tanpa Wokwi:
BASE=http://localhost:3000 DEVICE_KEY=<sama> node simulator.js
```
Tanpa `ADMIN_PASS`, password admin acak dicetak sekali di log. Env opsional: `PORT`, `DB_PATH`, `OFFLINE_AFTER_S` (180), `CMD_TIMEOUT_S` (120).

## Integrasi Wokwi (penting)
Wokwi gratis hanya bisa menjangkau **server publik**, bukan `localhost`. Deploy folder ini ke hosting Node.js ber-HTTPS dengan disk persisten untuk file SQLite (mis. Render, Railway, Fly, atau VPS), set `DEVICE_KEY`, lalu:
1. Di proyek Wokwi, ganti `sketch.ino` dengan `wokwi-esp32-1/sketch.ino` (file lain tetap).
2. Isi `SERVER_URL` (domain server) dan `DEVICE_KEY` (sama dengan env server).
3. Jalankan simulasi. Data masuk tiap 15 detik (`SIM_FAST`) dan tampil di website berlabel **SIMULASI**.
4. Alur perintah: website → balasan POST berikutnya → dieksekusi ESP32 → dilaporkan lewat `ack_id` di POST berikutnya → status **DIJALANKAN** atau **DITOLAK** beserta alasan (alarm interlock). Karena siklus 15 detik, konfirmasi bisa memakan hingga ±30 detik.

## Kontrak API perangkat (header `X-Device-Key`)
- `POST /api/device/ingest` — JSON dari sketch (`sensors`, `actuators`, `alarms`, `mode`, `simulated`, `ack_id`). Balasan: `{}` atau `{cmd_id, mode, aerator?, fill?, drain?, reset?}`.
- `POST /api/device/feeder/ingest` — `{device, simulated, hopper_distance_cm, motor:"idle|running|fault", feed_events:[{grams,source:"manual|jadwal",ok}], ack_id, ack_ok, ack_reason}`. Balasan: `{cmd_id?, feed_grams?, auto_enabled, schedules:[{id,time,grams,days}]}`. Jadwal dijalankan lokal oleh ESP32 #2.
- `POST /api/device/energy` — `{panel_v, panel_a, panel_w, batt_v, soc, load_w, simulated}`.

Website memakai login cookie HttpOnly dengan peran viewer / operator / admin.

## Keamanan
Secret hanya di environment server. `DEVICE_KEY` di firmware tidak boleh masuk repo publik. Untuk produksi: ganti `setInsecure()` dengan verifikasi sertifikat dan beri key terpisah per perangkat.

## Perubahan: proteksi output (Des 2026)
- `server.js`: perintah manual pompa dari website ditolak (409) bila level air tidak valid/`SENSOR_FAULT`, pompa isi bila level ≥ `LEVEL_MAX_CM` (80), pompa buang bila level ≤ `LEVEL_MIN_CM` (50). Batas bisa diubah di `.env`.
- `simulator.js`: logika kendali meniru aturan firmware (DO ON <4,0 / OFF ≥4,5; isi ON ≤50 / OFF ≥70; buang ON ≥80 / OFF ≤70; interlock level di semua mode). Sebelumnya aerator tanpa hysteresis dan batas level 20 cm.
- Diuji: `npm test` 27/27 (stub Express). Belum diuji di Express asli, browser, atau Wokwi.
- **Tidak termasuk:** firmware ESP32 (`sketch.ino`, `control_logic.h`), `diagram.json`, dan tampilan touchscreen tidak ada di ZIP ini, jadi tidak diubah.


## Integrasi dua simulasi Wokwi
Lihat `../INTEGRASI-DUA-SISTEM.md`. Source Smart Pond ESP32 #1 ada di `../integrations/smart-pond-esp32-1/`. Bridge feeder ada di `../integrations/smart-fish-feeder-esp32-2/`. Backend dan website sudah menyediakan dua device ingest dalam satu dashboard. Sketch feeder Wokwi masih perlu pemanggilan bridge dan pengaitan event motor sebelum integrasi end-to-end aktif.
