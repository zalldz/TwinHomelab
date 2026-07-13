// ==================== IMPORT ====================
require("dotenv").config();
const mqtt = require("mqtt");
const { Pool } = require("pg");

const winston = require("winston");
require("winston-daily-rotate-file");

// ==================== LOAD CONFIG ====================
// Konfigurasi MQTT
const MQTT_CFG = {
    host: process.env.MQTT_HOST || "mqtt://127.0.0.1",
    username: process.env.MQTT_USERNAME || "user",
    password: process.env.MQTT_PASSWORD || "pass",
    base_topic: process.env.MQTT_BASE_TOPIC || "pm"
};

// Konfigurasi PostgreSQL
const PG = {
    host: process.env.POSTGRES_HOST || "127.0.0.1",
    port: parseInt(process.env.POSTGRES_PORT || 5432, 10),
    user: process.env.POSTGRES_USER || "postgres",
    password: process.env.POSTGRES_PASSWORD || "pass",
    database: process.env.POSTGRES_DATABASE || "sensors",
    max: parseInt(process.env.POSTGRES_MAXPOOL || 5, 10)
};

// Device dan Sensor Mapping
const DEVICE_ID = parseInt(process.env.DEVICE_ID || 1, 10);
const SENSOR_MAP = {
    voltage: parseInt(process.env.SENSORS_MAP_VOLTAGE || 1, 10),
    current: parseInt(process.env.SENSORS_MAP_CURRENT || 2, 10),
    power: parseInt(process.env.SENSORS_MAP_POWER || 3, 10),
    energy: parseInt(process.env.SENSORS_MAP_ENERGY || 4, 10),
    frequency: parseInt(process.env.SENSORS_MAP_FREQUENCY || 5, 10),
    pF: parseInt(process.env.SENSORS_MAP_PF || 6, 10)
};

const BASE = MQTT_CFG.base_topic;

// ==================== LOGGER ====================
const transport = new winston.transports.DailyRotateFile({
    dirname: "./logs",
    filename: "db-%DATE%.log",
    datePattern: "YYYY-MM-DD",
    maxSize: "200k",
    maxFiles: "14d",
});

const logger = winston.createLogger({
    level: "info",
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(
            (info) => `${info.timestamp} [${info.level}]: ${info.message}`
        )
    ),
    transports: [transport, new winston.transports.Console()],
});

// ==================== POSTGRES ====================
const pool = new Pool({
    host: PG.host,
    port: PG.port,
    user: PG.user,
    password: PG.password,
    database: PG.database,
    max: PG.maxPool || 5,
});

pool.connect()
    .then(() => logger.info("PostgreSQL connected"))
    .catch((err) => logger.error("PostgreSQL ERROR: " + err.message));

// ==================== MQTT CONNECT ====================
let mqttReconnectAttempts = 0;
const MAX_MQTT_RECONNECT_ATTEMPTS = 15;
const MQTT_RECONNECT_DELAY_MS = [2000, 5000, 10000, 15000, 30000, 60000];

logger.info(`Connecting to MQTT -> ${MQTT_CFG.host}...`);
const mqttClient = mqtt.connect(MQTT_CFG.host, {
    username: MQTT_CFG.username,
    password: MQTT_CFG.password,
    reconnectPeriod: 5000,
});

mqttClient.on("connect", () => {
    mqttReconnectAttempts = 0;
    logger.info(`MQTT connected to ${MQTT_CFG.host}.`);

    const topic = `${BASE}/json`;

    mqttClient.subscribe(topic, (err) => {
        if (err) {
            logger.error(`MQTT Subscribe error: ${err.message} to topic ${topic}`);
        } else {
            logger.info(`Subscribed to: ${topic}`);
        }
    });
});

mqttClient.on("error", (err) => {
    mqttReconnectAttempts++;
    const delay = MQTT_RECONNECT_DELAY_MS[Math.min(mqttReconnectAttempts - 1, MQTT_RECONNECT_DELAY_MS.length - 1)];
    logger.error(`MQTT error: ${err.message}. Attempt ${mqttReconnectAttempts}/${MAX_MQTT_RECONNECT_ATTEMPTS}, reconnecting in ${delay}ms...`);
    setTimeout(() => {
        mqttClient.reconnect();
    }, delay);
});

mqttClient.on("disconnect", (packet) => {
    if (packet?.src !== 'keepalive') {
        logger.warn("MQTT disconnected unexpectedly.");
    }
});

mqttClient.on("offline", () => {
    logger.warn("MQTT client is offline.");
});

mqttClient.on("reconnect", () => {
    logger.info("MQTT reconnecting...");
});

// ==================== ON MESSAGE ====================
mqttClient.on("message", async (topic, payload) => {
    try {
        const data = JSON.parse(payload.toString());

        const ts = new Date(data.timestamp);

        const rows = [
            { key: "voltage",  value: data.voltage },
            { key: "current",  value: data.current },
            { key: "power",    value: data.power },
            { key: "energy",   value: data.energy_kwh },
            { key: "frequency",   value: data.frequency },
            { key: "pF",   value: data.pF }
        ];

        for (const row of rows) {
            const sensor_id = SENSOR_MAP[row.key];
            if (!sensor_id) {
                logger.error("Unknown sensor_key: " + row.key);
                continue;
            }

            const q = `
                INSERT INTO meter_readings (time, device_id, sensor_id, value)
                VALUES ($1, $2, $3, $4)
            `;

            await pool.query(q, [ts, DEVICE_ID, sensor_id, row.value]);
        }

        logger.info(
            `Saved -> V=${data.voltage} I=${data.current} P=${data.power} E=${data.energy_wh} F=${data.frequency} pF=${data.pF}`
        );

    } catch (err) {
        logger.error("DB Insert error: " + err.message);
    }
});
