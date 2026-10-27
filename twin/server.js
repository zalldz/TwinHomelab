// ==================== DIGITAL TWIN SERVER ====================
// Bridge MQTT (live pm/json) + PostgreSQL (riwayat) -> REST + SSE -> UI game.
// Tanpa dependensi baru: express, mqtt, pg sudah dipakai proyek ini.
//
// Endpoint:
//   GET /                    -> UI (twin/public/rumah-twin.html — House Power Twin)
//   GET /api/live            -> SSE stream pembacaan real-time
//   GET /api/summary         -> ringkasan: token, kWh hari ini/kemarin/minggu
//   GET /api/history?hours=  -> agregat 15 menit semua metrik (maks 168 jam)
//   GET /api/hourly?days=    -> kWh per jam dari continuous aggregate (maks 31 hari)

require("dotenv").config();
const path = require("path");
const express = require("express");
const mqtt = require("mqtt");
const { Pool } = require("pg");

// ==================== KONFIG ====================
const PORT = parseInt(process.env.TWIN_PORT || "4300", 10);
const DEVICE_ID = parseInt(process.env.DEVICE_ID || "1", 10);
const TZ_H = 7; // Asia/Jakarta (WIB) — dipakai frontend untuk format & grouping hari
const MAX_HISTORY_HOURS = 168;
const MAX_HOURLY_DAYS = 31;
// Batas fisik: daya tercatat maks ~1,6 kW -> konsumsi per jam tak mungkin > 5 kWh.
// Di atas itu = artefak reset meter di continuous aggregate, dibuang.
const MAX_KWH_PER_HOUR = 5;

const MQTT_CFG = {
    host: process.env.MQTT_HOST || "mqtt://127.0.0.1",
    username: process.env.MQTT_USERNAME || "user",
    password: process.env.MQTT_PASSWORD || "pass",
    base_topic: process.env.MQTT_BASE_TOPIC || "pm",
};

// sensor_id sesuai mapping .env (SENSORS_MAP_*)
const SENSOR = { voltage: 1, current: 2, power: 3, energy: 4, frequency: 5, pF: 6 };

const pool = new Pool({
    host: process.env.POSTGRES_HOST || "127.0.0.1",
    port: parseInt(process.env.POSTGRES_PORT || 5432, 10),
    user: process.env.POSTGRES_USER || "postgres",
    password: process.env.POSTGRES_PASSWORD || "pass",
    database: process.env.POSTGRES_DATABASE || "sensors",
    max: parseInt(process.env.POSTGRES_MAXPOOL || 5, 10),
});

// ==================== MQTT LIVE ====================
const sseClients = new Set(); // set of send(obj) functions
let lastReading = null;      // payload pm/json terakhir (retained)
let lastReadingAt = 0;
let mqttConnected = false;

function broadcast(obj) {
    for (const send of sseClients) {
        try { send(obj); } catch { /* client mati, dibersihkan di close handler */ }
    }
}

const mqttClient = mqtt.connect(MQTT_CFG.host, {
    username: MQTT_CFG.username,
    password: MQTT_CFG.password,
    reconnectPeriod: 4000,
});

mqttClient.on("connect", () => {
    mqttConnected = true;
    console.log(`[twin] MQTT connected: ${MQTT_CFG.host}`);
    mqttClient.subscribe(`${MQTT_CFG.base_topic}/json`, (err) => {
        if (err) console.error("[twin] subscribe error:", err.message);
    });
    broadcast({ type: "status", mqtt: "connected" });
});

mqttClient.on("message", (topic, payload) => {
    try {
        const data = JSON.parse(payload.toString());
        if (typeof data.timestamp !== "number") data.timestamp = Date.now();
        lastReading = data;
        lastReadingAt = Date.now();
        broadcast({ type: "reading", data });
    } catch (e) {
        console.error("[twin] payload tidak valid:", e.message);
    }
});

mqttClient.on("error", (e) => console.error("[twin] MQTT error:", e.message));
for (const ev of ["close", "offline", "reconnect"]) {
    mqttClient.on(ev, () => {
        if (ev !== "reconnect") { mqttConnected = false; broadcast({ type: "status", mqtt: "reconnecting" }); }
        else broadcast({ type: "status", mqtt: "reconnecting" });
    });
}

// ==================== EXPRESS ====================
const app = express();
app.use(express.json());

// Halaman default = House Power Twin (rumah-twin.html).
// index.html (POWER QUEST) & rumah3d.html tetap bisa diakses via /index.html & /rumah3d.html.
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "rumah-twin.html")));
app.use(express.static(path.join(__dirname, "public"), {
    setHeaders(res, filePath) {
        if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    }
}));

// ---- SSE: stream live ----
app.get("/api/live", (req, res) => {
    res.set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    send({
        type: "hello",
        mqtt: mqttConnected ? "connected" : "reconnecting",
        age_ms: lastReadingAt ? Date.now() - lastReadingAt : null,
        data: lastReading,
    });
    sseClients.add(send);

    const hb = setInterval(() => {
        send({ type: "ping", ts: Date.now(), mqtt: mqttConnected ? "connected" : "reconnecting" });
    }, 15000);

    req.on("close", () => {
        clearInterval(hb);
        sseClients.delete(send);
    });
});

// ---- Riwayat 15 menit semua metrik ----
app.get("/api/history", async (req, res) => {
    const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), MAX_HISTORY_HOURS);
    try {
        const q = await pool.query(
            `SELECT bucket, sensor_id, avg_value
             FROM v_meter_15m
             WHERE device_id = $1 AND bucket > now() - ($2 || ' hours')::interval
             ORDER BY bucket`,
            [DEVICE_ID, hours]
        );

        // pivot baris (bucket, sensor) -> kolom per metrik
        const s = { t: [], voltage: [], current: [], power: [], frequency: [], pF: [], energy: [] };
        const idx = new Map();
        const colFor = {
            [SENSOR.voltage]: "voltage",
            [SENSOR.current]: "current",
            [SENSOR.power]: "power",
            [SENSOR.frequency]: "frequency",
            [SENSOR.pF]: "pF",
            [SENSOR.energy]: "energy",
        };
        for (const r of q.rows) {
            const col = colFor[r.sensor_id];
            if (!col) continue;
            const t = r.bucket.getTime();
            let i = idx.get(t);
            if (i === undefined) {
                i = s.t.length;
                idx.set(t, i);
                s.t.push(t);
                for (const c of ["voltage", "current", "power", "frequency", "pF", "energy"]) s[c].push(null);
            }
            // register 3053 = kW -> W agar konsisten dengan tampilan
            s[col][i] = col === "power" ? +(r.avg_value * 1000).toFixed(1) : +(+r.avg_value).toFixed(3);
        }
        res.json({ hours, points: s.t.length, series: s });
    } catch (e) {
        res.status(503).json({ error: "DB: " + e.message });
    }
});

// ---- kWh per jam (untuk heatmap, harian, lencana) ----
app.get("/api/hourly", async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), MAX_HOURLY_DAYS);
    try {
        // hour bertipe timestamp tanpa zona & berisi jam UTC -> dikembalikan sebagai epoch UTC benar
        const q = await pool.query(
            `SELECT (hour AT TIME ZONE 'UTC') AS hour_utc, consumption_kwh
             FROM hourly_consumption_kwh
             WHERE device_id = $1
               AND hour > (now() AT TIME ZONE 'UTC') - ($2 || ' days')::interval
             ORDER BY 1`,
            [DEVICE_ID, days]
        );
        const rows = q.rows
            .map((r) => ({ t: r.hour_utc.getTime(), kwh: +(+r.consumption_kwh).toFixed(3) }))
            .filter((r) => r.kwh >= 0 && r.kwh <= MAX_KWH_PER_HOUR);
        res.json({ days, rows });
    } catch (e) {
        res.status(503).json({ error: "DB: " + e.message });
    }
});

// ---- Ringkasan untuk dashboard ----
app.get("/api/summary", async (req, res) => {
    const out = { live: lastReading, live_age_ms: lastReadingAt ? Date.now() - lastReadingAt : null, token: null, days: null, power_stats: null, db: "ok" };
    try {
        const tk = await pool.query(
            "SELECT balance, last_energy_kwh, updated_at FROM meter_tokens WHERE device_id = $1",
            [DEVICE_ID]
        );
        if (tk.rows.length) {
            out.token = {
                balance_kwh: +(+tk.rows[0].balance).toFixed(3),
                updated_at: tk.rows[0].updated_at ? tk.rows[0].updated_at.getTime() : null,
            };
        }
    } catch (e) { out.db = "error: " + e.message; }

    try {
        // 8 hari terakhir cukup untuk hari ini/kemarin/minggu ini + lencana
        const q = await pool.query(
            `SELECT (hour AT TIME ZONE 'UTC') AS hour_utc, consumption_kwh
             FROM hourly_consumption_kwh
             WHERE device_id = $1
               AND hour > (now() AT TIME ZONE 'UTC') - interval '9 days'
             ORDER BY 1`,
            [DEVICE_ID]
        );
        out.days = q.rows
            .map((r) => ({ t: r.hour_utc.getTime(), kwh: +(+r.consumption_kwh).toFixed(3) }))
            .filter((r) => r.kwh >= 0 && r.kwh <= MAX_KWH_PER_HOUR);
    } catch (e) { out.db = "error: " + e.message; }

    try {
        // awal hari ini WIB: konversi eksplisit, tidak bergantung timezone sesi
        const p = await pool.query(
            `SELECT min(avg_value) mn, max(avg_value) mx, avg(avg_value) av
             FROM v_meter_15m
             WHERE device_id = $1 AND sensor_id = $2
               AND bucket >= ((now() AT TIME ZONE 'Asia/Jakarta')::date AT TIME ZONE 'Asia/Jakarta')`,
            [DEVICE_ID, SENSOR.power]
        );
        if (p.rows.length && p.rows[0].mn !== null) {
            out.power_stats = {
                today_min_w: +(p.rows[0].mn * 1000).toFixed(0),
                today_max_w: +(p.rows[0].mx * 1000).toFixed(0),
                today_avg_w: +(p.rows[0].av * 1000).toFixed(0),
            };
        }
    } catch (e) { out.db = "error: " + e.message; }

    res.json(out);
});

// ---- Token: proxy ke token_manager.js (port 12345) ----
// token_manager tetap satu-satunya penulis tabel meter_tokens;
// twin hanya meneruskan permintaan isi ulang / set saldo.
const TOKEN_API = process.env.TOKEN_API_URL || `http://127.0.0.1:${process.env.WEB_PORT || 12345}`;

async function tokenAction(path, value) {
    const r = await fetch(`${TOKEN_API}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value }),
        signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`token_manager HTTP ${r.status}`);
}

app.post("/api/token/topup", async (req, res) => {
    const v = Number(req.body?.value);
    if (!Number.isFinite(v) || v <= 0 || v > 100000) {
        return res.status(400).json({ error: "nilai topup tidak valid (kWh, > 0)" });
    }
    try {
        await tokenAction("/topup", v);
        res.json({ ok: true });
    } catch (e) {
        res.status(502).json({ error: "token_manager tidak terjangkau di " + TOKEN_API + " — cek: pm2 ls" });
    }
});

app.post("/api/token/set", async (req, res) => {
    const v = Number(req.body?.value);
    // boleh negatif: set dipakai juga untuk koreksi saldo (mis. saldo minus saat ini)
    if (!Number.isFinite(v) || v < -100000 || v > 100000) {
        return res.status(400).json({ error: "nilai saldo tidak valid (kWh)" });
    }
    try {
        await tokenAction("/set", v);
        res.json({ ok: true });
    } catch (e) {
        res.status(502).json({ error: "token_manager tidak terjangkau di " + TOKEN_API + " — cek: pm2 ls" });
    }
});

// ---- Home Assistant (opsional, via REST API) ----
// Set HASS_URL & HASS_TOKEN di .env (long-lived access token dari profil HA).
const HA_URL = (process.env.HASS_URL || "http://192.168.1.65:8123").replace(/\/+$/, "");
const HA_TOKEN = process.env.HASS_TOKEN || "";
const haCache = { states: null, at: 0, connected: null, checkedAt: 0, error: null };
const HA_DOMAINS = new Set(["light", "switch", "fan", "media_player", "climate", "cover"]);

async function haFetch(path, opts = {}, timeoutMs = 4000) {
    const r = await fetch(`${HA_URL}${path}`, {
        ...opts,
        headers: { Authorization: `Bearer ${HA_TOKEN}`, "Content-Type": "application/json", ...(opts.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 401) { const e = new Error("token ditolak (401)"); e.code = 401; throw e; }
    if (!r.ok) throw new Error(`HA HTTP ${r.status}`);
    return r.json();
}

async function haCheck() {
    if (!HA_TOKEN) { haCache.connected = false; haCache.error = "HASS_TOKEN belum diisi di .env"; haCache.checkedAt = Date.now(); return; }
    try { await haFetch("/api/"); haCache.connected = true; haCache.error = null; }
    catch (e) { haCache.connected = false; haCache.error = e.message; }
    haCache.checkedAt = Date.now();
}

app.get("/api/ha/status", async (req, res) => {
    if (Date.now() - haCache.checkedAt > 30000) await haCheck();
    res.json({ url: HA_URL, has_token: !!HA_TOKEN, connected: haCache.connected, error: haCache.error });
});

app.get("/api/ha/states", async (req, res) => {
    if (!HA_TOKEN) {
        return res.json({ available: true, connected: false, url: HA_URL, error: haCache.error, entities: [] });
    }
    if (haCache.states && Date.now() - haCache.at < 3000) {
        return res.json({ available: true, connected: true, url: HA_URL, entities: haCache.states });
    }
    try {
        const all = await haFetch("/api/states", {}, 6000);
        haCache.states = all
            .filter((e) => HA_DOMAINS.has(e.entity_id.split(".")[0]))
            .map((e) => ({
                entity_id: e.entity_id,
                name: e.attributes.friendly_name || e.entity_id,
                state: e.state,
                domain: e.entity_id.split(".")[0],
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
        haCache.at = Date.now();
        haCache.connected = true; haCache.error = null; haCache.checkedAt = Date.now();
        res.json({ available: true, connected: true, url: HA_URL, entities: haCache.states });
    } catch (e) {
        haCache.connected = false; haCache.error = e.message; haCache.checkedAt = Date.now();
        res.json({ available: true, connected: false, url: HA_URL, error: haCache.error, entities: [] });
    }
});

app.post("/api/ha/toggle", async (req, res) => {
    const eid = String(req.body?.entity_id || "");
    if (!HA_TOKEN) return res.status(400).json({ error: haCache.error || "HASS_TOKEN belum diisi" });
    const domain = eid.split(".")[0];
    if (!HA_DOMAINS.has(domain)) return res.status(400).json({ error: "domain tidak didukung: " + domain });
    try {
        await haFetch(`/api/services/${domain}/toggle`, { method: "POST", body: JSON.stringify({ entity_id: eid }) }, 6000);
        haCache.at = 0; // paksa refresh state
        res.json({ ok: true });
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
});

haCheck(); // cek awal (non-blocking)

app.get("/api/health", (req, res) => {
    res.json({ ok: true, mqtt: mqttConnected ? "connected" : "reconnecting", sse_clients: sseClients.length });
});

app.listen(PORT, () => {
    console.log(`[twin] Digital twin berjalan di http://localhost:${PORT}`);
});
