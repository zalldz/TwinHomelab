# TwinHomelab — Power Meter → MQTT → PostgreSQL → Digital Twin 3D

Pipeline monitoring daya real-time untuk power meter **Schneider PM5350** (Modbus RTU).
Membaca register meter via serial/RTU, menerbitkan ke MQTT, lalu menyerap ke
PostgreSQL (TimescaleDB-friendly) untuk penyimpanan & agregasi konsumsi energi.

Berjalan 24/7 di homelab self-hosted — pola arsitektur yang sama dipakai di
deployment IoT monitoring skala produktif (Modbus RTU/TCP, MQTT, PostgreSQL).

---

## Arsitektur

```
PM5350 (Modbus RTU)
      │  /dev/ttyUSB0 @9600 8N1
      ▼
modbus2mqtt.js   ── baca register, validasi, publish ke MQTT
      │
      ▼
MQTT broker (Mosquitto)
      │
      ├─► pm/json          (payload utama, semua metrik)
      ├─► pm/voltage ...   (topik per-metrik, optional)
      │
      ▼
mqtt2db.js       ── subscribe pm/json, INSERT ke meter_readings
      │
      ▼
PostgreSQL / TimescaleDB  (tabel meter_readings + continuous aggregate)
      │
      ▼
consumption.js   ── hitung konsumsi harian/jam, publish ke pm/consumption
```

---

## Metrik yang dibaca

| Metrik     | Register | Satuan |
|------------|----------|--------|
| Voltage    | 3035     | V      |
| Current    | 3009     | A      |
| Power      | 3053     | W      |
| Frequency  | 3109     | Hz     |
| Energy     | 3214     | Wh/kWh |
| Power Factor | 3191   | –      |

Dekoding menangani float big-endian (`toFloatBE`) dan uint32 word-swapped
(`toUInt32LE_Swapped`) — format umum PM5350.

---

## Komponen

| File               | Fungsi |
|--------------------|--------|
| `modbus2mqtt.js`   | **Entry point** (`npm start`). Poll Modbus, validasi, publish MQTT. Auto-reconnect Modbus & MQTT. |
| `mqtt2db.js`       | `npm run db`. Subscribe `pm/json`, tulis ke PostgreSQL (`meter_readings`). |
| `consumption.js`   | Hitung konsumsi harian & per-jam dari continuous aggregate, publish ke `pm/consumption`. |
| `token_manager.js` | Manajemen token/akses (HTTP, port 12345 di PM2). |
| `PM5350.js`        | Versi awal (legacy) — digantikan `modbus2mqtt.js`. |
| `debug_modbus.js` / `debug_raw.js` | Helper diagnostik register. |
| `simpel_energy.js` | REPL baca register interaktif (cari mapping register baru). |
| `check_db.js` / `check_schema.js` | Util cek tabel/schema PostgreSQL. |

---

## Setup

### 1. Dependencies
```bash
npm install
```

### 2. Environment
Salin & isi `.env` dari contoh:
```bash
cp .env.example .env
```
Semua konfigurasi (Modbus, MQTT, PostgreSQL, mapping sensor, interval) lewat env —
lihat `.env.example`. Tidak ada hardcode kredensial di source.

### 3. Jalankan
Dengan PM2 (production, semua proses sekaligus):
```bash
pm2 start ecosystem.config.js
```
Atau manual:
```bash
npm start              # modbus2mqtt.js
npm run db             # mqtt2db.js (di terminal lain)
```

### 4. Database
Tabel tujuan: `meter_readings(time, device_id, sensor_id, value)`.
Skema lengkap & continuous aggregate (`hourly_consumption_kwh`, view
`v_meter_15m`, `v_meter_daily`, `v_daily_energy_total`) ada di instance PostgreSQL
lo — cek dengan `node check_schema.js`.

---

## Endpoint / Topik MQTT

- `pm/json` — payload utama:
  ```json
  {
    "timestamp": 1753699200000,
    "voltage": 220,
    "current": 1.234,
    "power": 270.5,
    "frequency": 50.0,
    "energy_wh": 12345,
    "energy_kwh": 12.345,
    "pF": 0.95
  }
  ```
- `pm/voltage`, `pm/current`, `pm/power`, `pm/frequency`, `pm/energy_wh`,
  `pm/energy_kwh`, `pm/pF` — topik per-metrik (retained-friendly).
- `pm/consumption/daily`, `pm/consumption/hourly` — hasil agregasi.

---

## Digital Twin (game-like dashboard)

`twin/` berisi dashboard interaktif bergaya game — "POWER QUEST" — yang
mereplikasi jaringan listrik rumah secara visual dari data nyata:

```bash
npm run twin          # http://localhost:4300
# atau via PM2:
pm2 start ecosystem.config.js --only digital-twin
```

- **Live**: SSE dari MQTT `pm/json` — partikel energi di kabel, jendela rumah
  menyala mengikuti status Home Assistant (atau estimasi daya 25/120/300/600/1000 W),
  LED meter berkedip, langit mengikuti jam WIB.
- **Karakter RPG**: jalan pakai `WASD`/panah (`Shift` = lari), dekati objek lalu
  tekan `E` untuk memeriksa; karakter membawa lentera saat malam.
- **Interaktif**: klik tiang/trafo/meter/rumah/orb-token untuk kartu metrik +
  sparkline; gauge vital dengan zona aman; Mission Log untuk kejadian
  (sag/swell tegangan, lonjakan beban, meter reset).
- **Smart Home (Home Assistant)**: panel `🏠 SMART HOME` menampilkan kondisi
  lampu/kipas/TV/AC/dapur (NYALA/MATI) + tombol toggle via HA REST API. Isi
  `HASS_URL` & `HASS_TOKEN` di `.env` (long-lived access token), lalu
  `pm2 restart digital-twin`. Tanpa token, twin tetap jalan dengan estimasi.
- **Berguna**: estimasi biaya (tarif dapat diubah), kWh harian/mingguan +
  chart 24 jam/30 hari/heatmap 7×24 jam, sisa token prabayar + perkiraan hari
  habis, **isi token / set saldo langsung dari twin** (di-proxy ke
  `token_manager.js` port 12345 — penulis tunggal `meter_tokens`),
  lencana (achievement) dari data historis, dan **Time Travel** untuk
  menelusuri 24 jam terakhir (replay per 15 menit).

Endpoint `twin/server.js`: `/api/live` (SSE), `/api/summary`, `/api/history`,
`/api/hourly`, `/api/token/topup` & `/api/token/set` (proxy token_manager),
`/api/ha/status|states|toggle` (Home Assistant), `/api/health`. Tanpa
dependensi baru.

### Denah Rumah 3D (`/rumah3d.html`)

Model 3D denah rumah (Three.js via CDN importmap + OrbitControls, tanpa build
step) sesuai ukuran tanah 6×10 m:

| Ruang | Ukuran | Posisi |
|-------|--------|--------|
| Carport + Teras | 3×6 m | strip depan (carport kiri, teras kanan) |
| Ruang Tamu → Dapur | 3×3,5 + 3×3,5 tembus | kolom kiri — pintu depan langsung tembus ke dapur (garis sumbu pandang digambar) |
| Kamar 1 | 3×2,5 m | kanan, di atas carport |
| KM 1 | 3×1 m | kanan tengah |
| Kamar 2 | 3×3,5 m | kanan belakang |
| KM 2 | 1,5×0,5 m | sudut belakang dapur |

Fitur: mode dinding **POTONGAN/PENUH** (tombol / `M`), label ruangan + ukuran,
mebel sederhana + mobil, langit ikut jam WIB, jendela & lampu ruangan menyala
mengikuti Home Assistant (fallback: ambang daya), HUD live (W/V/token) dari
API twin yang sama. Parameter `?hold=detik` menunda event load — berguna
untuk screenshot headless.

### House Power Twin (`/rumah-twin.html`)

Dashboard twin (Three.js + IBM Plex, tanpa build step) dengan **data nyata** —
bukan simulasi; semua angka berasal dari PM5350. Tata letak terinspirasi
[Ruang](https://github.com/yugienugraha/ruang): header mono tipis berisi chip
status yang bisa diklik (PLN, tegangan, token, ruang aktif, HA, sumber data),
**scene 3D layar penuh**, dan **panel samping ber-tab** — *Statistik*, *Ruang*,
*Aktivitas*, *Token* (◧ PANEL untuk buka/tutup). Langit siang/malam mengikuti
jam WIB.

- **Scene 3D**: cutaway cutaway denah rumah + **titik aliran energi** dari
  meter PLN (kecepatan ∝ beban; **mati standar** — nyalakan via tombol
  ⚡ ALIRAN, preferensi tersimpan di localStorage), **beacon per lampu**
  (hijau = lampu nyala dari Home Assistant; Kamar 2 punya dua titik —
  biru & putih sesuai lampunya; bukan indikator beban),
  **nama ruangan hanya muncul saat hover**
  (denah bersih; di layar sentuh lewat kartu popup),
  **teknisi mini** yang bisa dikendalikan WASD (gelembung di atas kepala =
  perkiraan watt ruangan), **klik ruangan di denah** → kartu popup perangkat
  ruangan itu + toggle Home Assistant langsung dari scene (lantai ruangan
  terpilih disorot teal), **🎬 SINEMA** (kamera orbit otomatis), sudut
  DEPAN/ISO/ATAS, **putar ulang 24 jam** (scrubber + tanda kejadian
  sag/swell/lonjakan), KPI ber-sparkline (**▲▼ kWh vs kemarin**), dan log
  kejadian real-time (deteksi sag/swell/frekuensi/lonjakan/reset meter dari
  SSE).
- **Statistik**: kartu kanal V/A/W/Hz (status NORMAL/PERIKSA), grafik 24 jam
  dengan kursor detail, peta panas konsumsi 7×24 jam, **⬇ CSV 24 jam** dan
  **📷 PNG denah** (render frame terkini).
- **Token**: toggle perangkat Home Assistant,
  isi token / set saldo, tarif listrik (tersimpan di localStorage), dan
  **🧮 simulasi biaya perangkat** (pilih perangkat / watt kustom + jam pakai →
  kWh & rupiah per hari/bulan, porsi terhadap rata-rata harian, dan
  perkiraan berapa hari sisa token cukup).
- **Ruang**: rincian perangkat per ruangan (lampu, kipas,
  blower, kulkas, magiccom, mesincuci, mesin air, AC — watt sesuai instalasi
  asli). Perangkat yang punya entity HA mengikuti status nyata; sisanya
  dialokasikan dari daya terukur (est).
- **❓ BANTUAN** (header): modal panduan tur + glosarium — tersembunyi agar
  layar tetap lapang.
- **Ringan**: satu file HTML, nol dependensi/aset tambahan (vanilla JS);
  render 3D dijeda saat tab tersembunyi dan resize di-debounce.
- **Keandalan data**: first-paint instan dari `/api/summary` (tak menunggu
  SSE pertama), chip MQTT tampil `PUTUS ↻` saat EventSource reconnect,
  judul tab menampilkan daya live, log kejadian bertahan reload
  (localStorage, 40 terakhir), dan index replay di-clamp saat data
  24 jam diperbarui.
- **Kejujuran estimasi**: alokasi `est` tidak pernah melebihi daya terukur
  (kulkas ikut dialokasikan dari sisa daya, bukan selalu-on); tabel
  Status Ruangan menampilkan peringatan bila total est meleset jauh
  dari daya live (mis. meter tertinggal setelah toggle). KPI kWh hari
  ini memuat proyeksi akhir hari dari laju pemakaian.
- **🌐 LAYANAN** (header): daftar web yang berjalan di server ini (Token
  Manager, BERUS Trading, BooHome, Home Miniapp, Jellyfin, Vaultwarden,
  Cockpit). Layanan yang mengizinkan iframe terbuka **di dalam modal**
  (tidak meninggalkan twin, bisa ↻ reload / ↗ tab baru); Vaultwarden &
  Cockpit memblokir framing (`X-Frame-Options`) sehingga dibuka tab baru.
- **Responsif mobile**: grid adaptif `minmax(min(...))` (kartu menyusut,
  tidak meluber), heatmap 7×24 bisa di-scroll horizontal, overlay scene
  & popover menyesuaikan lebar layar, tinggi 3D 72vh di ponsel.

---

## Fitur reliability

- **Auto-reconnect** Modbus & MQTT dengan backoff bertahap (2s → 30s).
- **Validasi range** tiap nilai (`validateModbusValue`) — NaN / di luar batas
  di-clamp, log warning, hindari data sampah masuk DB.
- **Rotasi log** harian (winston-daily-rotate-file, 14 hari).
- **PM2** `autorestart` + `max_memory_restart: 200M` per proses.

---

## Stack

Node.js · modbus-serial · mqtt · pg (PostgreSQL) · winston · PM2

---

## Lisensi

ISC
