// Install packages jika belum: npm install pg mqtt js-yaml
const { Client } = require('pg');
const mqtt = require('mqtt');
const fs = require("fs");
const yaml = require("js-yaml");

// --- KONFIGURASI ---
const config = yaml.load(fs.readFileSync("./config.yaml", "utf8"));

// Konfigurasi Database
const DB_CONFIG = {
    user: config.postgres.user,
    host: config.postgres.host,
    database: config.postgres.database,
    password: config.postgres.password,
    port: config.postgres.port,
};

// Konfigurasi MQTT
const MQTT_BROKER = config.mqtt.host;
const MQTT_BASE_TOPIC = config.mqtt.base_topic + '/consumption';

// Pengaturan
const DEVICE_ID = config.device_id;
const CONSUMPTION_INTERVAL = 60 * 60 * 1000; // 1 jam
const CAGG_HOURLY = 'hourly_consumption_kwh'; 

// Klien MQTT
const mqttClient = mqtt.connect(MQTT_BROKER, {
    username: config.mqtt.username,
    password: config.mqtt.password
});

// --- FUNGSI PENGAMBILAN & PUBLIKASI DATA ---
async function getAndPublishConsumption() {
    const dbClient = new Client(DB_CONFIG);
    try {
        await dbClient.connect();

        // ------------------ 1. QUERY HARIAN (Hari Kemarin Penuh) ------------------
        // Menghitung total konsumsi hari kemarin (00:00 hingga 23:59 WIB)
        const dailyQuery = `
            SELECT
                SUM(consumption_kwh) AS daily_kwh
            FROM ${CAGG_HOURLY}
            WHERE device_id = ${DEVICE_ID}
              AND hour >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Jakarta') - INTERVAL '1 day'
              AND hour < date_trunc('day', NOW() AT TIME ZONE 'Asia/Jakarta');
        `;
        
        const dailyRes = await dbClient.query(dailyQuery);
        
        if (dailyRes.rows.length > 0 && dailyRes.rows[0].daily_kwh !== null) {
            const data = dailyRes.rows[0]; 
            const yesterday = new Date(Date.now() - 86400000); 
            const dateOnly = yesterday.toISOString().split('T')[0];
            
            const payload = JSON.stringify({
                "date": dateOnly,
                "consumption_kwh": Number(data.daily_kwh).toFixed(3)
            });

            mqttClient.publish(`${MQTT_BASE_TOPIC}/daily`, payload);
            console.log(`[MQTT] Published daily consumption for ${dateOnly}: ${payload}`);
        }

        // ------------------ 2. QUERY PER JAM (Mencari Data Terbaru yang Tersedia) ------------------
        // Mencari bucket jam terbaru yang SANGAT MUNGKIN sudah selesai di-refresh.
        const hourlyQuery = `
            SELECT
                hour,
                consumption_kwh
            FROM ${CAGG_HOURLY}
            WHERE device_id = ${DEVICE_ID}
              -- Mencari data jam yang lebih lama dari jam saat ini dikurangi 1 jam.
              -- Ini adalah cara paling aman untuk mengambil data TERBARU yang sudah di-materialize.
              AND hour < date_trunc('hour', NOW() AT TIME ZONE 'Asia/Jakarta') - INTERVAL '1 hour'
            ORDER BY hour DESC
            LIMIT 1; 
        `;
        
        const hourlyRes = await dbClient.query(hourlyQuery);

        if (hourlyRes.rows.length > 0) { 
            const latestHourData = hourlyRes.rows[0]; 
            
            // Format waktu WIB untuk logging
            const localHour = latestHourData.hour.toLocaleString('en-US', { 
                timeZone: 'Asia/Jakarta', 
                hour12: false 
            });
            
            const payload = JSON.stringify({
                "hour": latestHourData.hour.toISOString(), 
                "consumption_kwh": Number(latestHourData.consumption_kwh).toFixed(3)
            });

            mqttClient.publish(`${MQTT_BASE_TOPIC}/hourly`, payload);
            console.log(`[MQTT] Published hourly consumption (WIB: ${localHour.substring(0, 16)}): ${payload}`);
        } else {
            // Log ini hanya muncul jika database belum memiliki data yang lebih lama dari 1 jam
            console.log(`[LOG] Hourly consumption query returned 0 rows. Data for current hour is still processing.`);
        }

    } catch (err) {
        console.error(`[ERROR] DB query or MQTT publish failed: ${err.message}`);
    } finally {
        await dbClient.end();
    }
}

// --- SCHEDULER ---
mqttClient.on('connect', () => {
    console.log(`[SCHEDULER] MQTT connected. Starting consumption scheduler (${CONSUMPTION_INTERVAL / 1000}s interval)...`);
    
    getAndPublishConsumption(); 
    
    setInterval(getAndPublishConsumption, CONSUMPTION_INTERVAL); 
});

mqttClient.on('error', (err) => {
    console.error(`[ERROR] MQTT connection error: ${err.message}`);
});
