// ==================== IMPORT LIBRARIES ====================
require("dotenv").config();
const ModbusRTU = require("modbus-serial");
const mqtt = require("mqtt");

const winston = require("winston");
require("winston-daily-rotate-file");

// ==================== LOAD CONFIG ====================
// Konfigurasi Modbus
const MOD = {
    port: process.env.MODBUS_PORT || "/dev/ttyUSB0",
    baudRate: parseInt(process.env.MODBUS_BAUDRATE || 9600, 10),
    parity: process.env.MODBUS_PARITY || "none",
    dataBits: parseInt(process.env.MODBUS_DATABITS || 8, 10),
    stopBits: parseInt(process.env.MODBUS_STOPBITS || 1, 10),
    slaveId: parseInt(process.env.MODBUS_SLAVE_ID || 1, 10)
};

// Konfigurasi MQTT
const MQTT_CFG = {
    host: process.env.MQTT_HOST || "mqtt://127.0.0.1",
    username: process.env.MQTT_USERNAME || "user",
    password: process.env.MQTT_PASSWORD || "pass",
    base_topic: process.env.MQTT_BASE_TOPIC || "pm"
};

const INTERVAL = parseInt(process.env.INTERVAL_MS || 10000, 10);
const BASE = MQTT_CFG.base_topic;

// ==================== LOGGER ====================
const transport = new winston.transports.DailyRotateFile({
    dirname: "./logs",
    filename: "pm5350-%DATE%.log",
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

// ==================== MQTT CLIENT ====================
let mqttClient;
function connectMQTT() {
    logger.info("Connecting to MQTT...");

    mqttClient = mqtt.connect(MQTT_CFG.host, {
        username: MQTT_CFG.username,
        password: MQTT_CFG.password,
        reconnectPeriod: 2000,
    });

    mqttClient.on("connect", () => {
        logger.info("MQTT connected.");
    });

    mqttClient.on("error", (err) => {
        logger.error("MQTT error: " + err.message);
    });
}

connectMQTT();

// ==================== MODBUS CLIENT ====================
const client = new ModbusRTU();
let modbusConnected = false;

async function connectModbus() {
    try {
        logger.info("Connecting Modbus RTU...");

        await client.connectRTUBuffered(MOD.port, {
            baudRate: MOD.baudRate,
            dataBits: MOD.dataBits,
            stopBits: MOD.stopBits,
            parity: MOD.parity,
        });

        client.setID(MOD.slaveId);
        modbusConnected = true;

        logger.info("Modbus connected on " + MOD.port);
    } catch (err) {
        logger.error("Modbus connect failed: " + err.message);
        modbusConnected = false;

        setTimeout(connectModbus, 2000);
    }
}

connectModbus();

// ==================== HELPERS ====================
function toFloatBE(regs) {
    try {
        const buf = Buffer.alloc(4);
        buf.writeUInt16BE(regs[0], 0);
        buf.writeUInt16BE(regs[1], 2);
        return buf.readFloatBE(0);
    } catch (err) {
        logger.error("Failed to decode float: " + err.message);
        return 0;
    }
}

function toUInt32BE(regs) {
    return ((regs[0] << 16) | regs[1]) >>> 0;
}

// ==================== VALIDATION ====================
function validateModbusValue(value, name, min, max, precision = 0) {
    // Handle NaN
    if (isNaN(value)) {
        logger.warn(`Invalid ${name} detected (NaN). Defaulting to 0.`);
        return 0;
    }

    // Handle negative values (unless expected like power factor which can be positive only, but min > 0)
    if (value < min) {
        logger.warn(`Invalid ${name} detected: ${value} < ${min}. Defaulting to ${min}.`);
        return min;
    }

    // Handle too large values
    if (value > max) {
        logger.warn(`Invalid ${name} detected: ${value} > ${max}. Defaulting to ${max}.`);
        return max;
    }

    // Round to precision decimal places
    return Number(value.toFixed(precision));
}

// ==================== MAIN READ LOOP ====================
async function readData() {
    if (!modbusConnected) return;

    try {
        const v = await client.readHoldingRegisters(3035, 2);
        const c = await client.readHoldingRegisters(2999, 2);
        const p = await client.readHoldingRegisters(3053, 2);
        const f = await client.readHoldingRegisters(3109, 2);
        const e = await client.readHoldingRegisters(4001, 2);

        // Raw float
        let voltage = toFloatBE(v.data);
        let current = toFloatBE(c.data);
        let power = toFloatBE(p.data);
        let freq = toFloatBE(f.data);
        let energy = toUInt32BE(e.data);

        // VALIDASI DATA MODBUS
        voltage = validateModbusValue(voltage, "voltage", 0, 300);
        current = validateModbusValue(current, "current", 0, 150, 3);
        power   = validateModbusValue(power,  "power",  0, 10000, 3);
        freq    = validateModbusValue(freq,   "frequency", 40, 70, 2);
        energy  = validateModbusValue(energy, "energy", 0, 99999999);

        // KONVERSI ENERGI
        energy = energy / 1000;

        // ==================== FORMATTING ====================
        voltage = Math.round(voltage);                   // tanpa desimal
        current = Number(current.toFixed(3));            // 3 desimal
        power   = Number(power.toFixed(3));              // 3 desimal
        freq    = Number(freq.toFixed(2));               // 2 desimal
        energy  = Number(energy.toFixed(3));             // 3 desimal

        const jsonData = {
            timestamp: Date.now(),
            voltage,
            current,
            power,
            frequency: freq,
            energy_kwh: energy,
        };

        // ========== MQTT Publish ==========
        if (mqttClient.connected) {
            mqttClient.publish(`${BASE}/voltage`, String(voltage));
            mqttClient.publish(`${BASE}/current`, String(current));
            mqttClient.publish(`${BASE}/power`, String(power));
            mqttClient.publish(`${BASE}/frequency`, String(freq));
            mqttClient.publish(`${BASE}/energy`, String(energy));
            mqttClient.publish(`${BASE}/json`, JSON.stringify(jsonData));
        }

        logger.info(`Data: ${JSON.stringify(jsonData)}`);

    } catch (err) {
        logger.error("Read error: " + err.message);

        // Lost connection → reconnect
        modbusConnected = false;
        setTimeout(connectModbus, 2000);
    }
}
setInterval(readData, INTERVAL);
