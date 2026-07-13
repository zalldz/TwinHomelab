const express = require('express');
const { Pool } = require('pg');
const mqtt = require('mqtt');
require('dotenv').config();

const app = express();
app.use(express.json());

// CONFIG
const PORT = process.env.WEB_PORT || 12345; // Menggunakan port unik
const DEVICE_ID = parseInt(process.env.DEVICE_ID || 1, 10);
const MQTT_BROKER = process.env.MQTT_HOST || "mqtt://127.0.0.1";
const MQTT_TOPIC = (process.env.MQTT_BASE_TOPIC || "pm") + '/json';
const MQTT_REPLY = (process.env.MQTT_BASE_TOPIC || "pm") + '/token/balance';

const DB_CONFIG = {
    user: process.env.POSTGRES_USER || "postgres",
    host: process.env.POSTGRES_HOST || "127.0.0.1",
    database: process.env.POSTGRES_DATABASE || "sensors",
    password: process.env.POSTGRES_PASSWORD || "pass",
    port: parseInt(process.env.POSTGRES_PORT || 5432, 10),
};

const pool = new Pool(DB_CONFIG);
const mqttClient = mqtt.connect(MQTT_BROKER, {
    username: process.env.MQTT_USERNAME || "user",
    password: process.env.MQTT_PASSWORD || "pass"
});

// INITIALIZE TOKEN ROW IF NOT EXISTS
async function initToken() {
    try {
        await pool.query('INSERT INTO meter_tokens (device_id, balance, last_energy_kwh) VALUES ($1, 0, 0) ON CONFLICT (device_id) DO NOTHING', [DEVICE_ID]);
    } catch (e) { console.error('Init DB Error:', e.message); }
}
initToken();

// LOGIC: KURANGI TOKEN SAAT ADA DATA BARU
mqttClient.on('connect', () => {
    console.log('Token Manager connected to MQTT');
    mqttClient.subscribe(MQTT_TOPIC);
});

mqttClient.on('message', async (topic, payload) => {
    try {
        const data = JSON.parse(payload.toString());
        const current_kwh = parseFloat(data.energy_kwh);
        
        if (isNaN(current_kwh)) return;

        // Ambil saldo terakhir dan last_energy_kwh
        const res = await pool.query('SELECT balance, last_energy_kwh FROM meter_tokens WHERE device_id = $1', [DEVICE_ID]);
        if (res.rows.length === 0) return;

        let { balance, last_energy_kwh } = res.rows[0];
        
        // Hitung delta konsumsi
        if (last_energy_kwh > 0 && current_kwh > last_energy_kwh) {
            const consumption = current_kwh - last_energy_kwh;
            balance -= consumption; // Kurangi saldo (1 kWh = 1 token unit)
            
            // Update saldo dan last_energy ke DB
            await pool.query('UPDATE meter_tokens SET balance = $1, last_energy_kwh = $2, updated_at = NOW() WHERE device_id = $3', [balance, current_kwh, DEVICE_ID]);
            
            // Kirim ke MQTT
            mqttClient.publish(MQTT_REPLY, balance.toFixed(2));
        } else if (last_energy_kwh === 0 || current_kwh < last_energy_kwh) {
            // Jika baru mulai atau counter modbus reset (reset energy)
            await pool.query('UPDATE meter_tokens SET last_energy_kwh = $1 WHERE device_id = $2', [current_kwh, DEVICE_ID]);
        }
    } catch (e) { console.error('Token Logic Error:', e.message); }
});

// WEB API & UI
app.get('/', async (req, res) => {
    try {
        const dbRes = await pool.query('SELECT balance FROM meter_tokens WHERE device_id = $1', [DEVICE_ID]);
        const balance = dbRes.rows[0]?.balance || 0;

        res.send(`
            <html>
            <head>
                <title>Token Manager PM5350</title>
                <style>
                    body { font-family: sans-serif; text-align: center; padding: 50px; background: #f4f4f4; }
                    .card { background: #fff; padding: 20px; border-radius: 10px; display: inline-block; box-shadow: 0 4px 8px rgba(0,0,0,0.1); }
                    h1 { color: #333; }
                    .balance { font-size: 3em; color: #e67e22; font-weight: bold; margin: 20px 0; }
                    input { padding: 10px; margin: 10px; width: 150px; }
                    button { padding: 10px 20px; cursor: pointer; background: #27ae60; color: #fff; border: none; border-radius: 5px; }
                    .btn-adjust { background: #2980b9; }
                </style>
            </head>
            <body>
                <div class="card">
                    <h1>Sisa Token</h1>
                    <div class="balance">${parseFloat(balance).toFixed(2)} kWh</div>
                    <hr>
                    <h3>Top Up / Tambah</h3>
                    <input type="number" id="topupVal" placeholder="Jumlah kWh">
                    <button onclick="action('topup')">Isi Token</button>
                    <hr>
                    <h3>Adjust / Set Saldo</h3>
                    <input type="number" id="setVal" placeholder="Set Saldo Baru">
                    <button class="btn-adjust" onclick="action('set')">Update Saldo</button>
                </div>

                <script>
                    async function action(type) {
                        const val = document.getElementById(type + 'Val').value;
                        if (!val) return alert('Isi nilai dulu');
                        
                        const res = await fetch('/' + type, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ value: parseFloat(val) })
                        });
                        
                        if (res.ok) location.reload();
                        else alert('Gagal update');
                    }
                </script>
            </body>
            </html>
        `);
    } catch (e) {
        res.status(500).send(e.message);
    }
});

app.post('/topup', async (req, res) => {
    try {
        const { value } = req.body;
        await pool.query('UPDATE meter_tokens SET balance = balance + $1 WHERE device_id = $2', [value, DEVICE_ID]);
        res.sendStatus(200);
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/set', async (req, res) => {
    try {
        const { value } = req.body;
        await pool.query('UPDATE meter_tokens SET balance = $1 WHERE device_id = $2', [value, DEVICE_ID]);
        res.sendStatus(200);
    } catch (e) { res.status(500).send(e.message); }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log('Token Manager Web UI running at http://0.0.0.0:' + PORT);
});
