// ==================== IMPORT ====================
const fs = require("fs");
const yaml = require("js-yaml");
const mqtt = require("mqtt");
const { Pool } = require("pg");

const winston = require("winston");
require("winston-daily-rotate-file");

// ==================== LOAD CONFIG ====================
const config = yaml.load(fs.readFileSync("./config.yaml", "utf8"));
const MQTT_CFG = config.mqtt;
const PG = config.postgres;
const DEVICE_ID = config.device_id;
const SENSOR_MAP = config.sensors_map;
const BASE = MQTT_CFG.base_topic || "pm";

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
logger.info("Connecting MQTT -> " + MQTT_CFG.host);
const mqttClient = mqtt.connect(MQTT_CFG.host, {
    username: MQTT_CFG.username,
    password: MQTT_CFG.password,
    reconnectPeriod: 1500,
});

mqttClient.on("connect", () => {
    logger.info("MQTT connected, subscribing...");

    const topic = `${BASE}/json`;

    mqttClient.subscribe(topic, (err) => {
        if (err) logger.error("MQTT Subscribe error: " + err.message);
        else logger.info("Subscribed to: " + topic);
    });
});

mqttClient.on("error", (err) => {
    logger.error("MQTT error: " + err.message);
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
            { key: "energy",   value: data.energy_wh },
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
