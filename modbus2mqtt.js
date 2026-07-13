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
let mqttReconnectAttempts = 0;
const MAX_MQTT_RECONNECT_ATTEMPTS = 10;
const MQTT_RECONNECT_DELAY_MS = [2000, 5000, 10000, 15000, 30000];

function connectMQTT() {
    if (mqttReconnectAttempts >= MAX_MQTT_RECONNECT_ATTEMPTS) {
        logger.error(`MQTT connection failed after ${MAX_MQTT_RECONNECT_ATTEMPTS} attempts. Check network and broker status.`);
        return;
    }

    logger.info("Connecting to MQTT broker...");

    mqttClient = mqtt.connect(MQTT_CFG.host, {
        username: MQTT_CFG.username,
        password: MQTT_CFG.password,
        reconnectPeriod: 5000,
    });

    mqttClient.on("connect", () => {
        mqttReconnectAttempts = 0;
        logger.info(`MQTT connected to ${MQTT_CFG.host}.`);
        
        // Subscribe ke topik jika diperlukan
    });

    mqttClient.on("error", (err) => {
        mqttReconnectAttempts++;
        const delay = MQTT_RECONNECT_DELAY_MS[Math.min(mqttReconnectAttempts - 1, MQTT_RECONNECT_DELAY_MS.length - 1)];
        logger.error(`MQTT error: ${err.message}. Attempt ${mqttReconnectAttempts}/${MAX_MQTT_RECONNECT_ATTEMPTS}, reconnecting in ${delay}ms...`);
        setTimeout(connectMQTT, delay);
    });

    mqttClient.on("disconnect", (packet) => {
        if (packet?.src !== 'keepalive') {
            logger.warn("MQTT disconnected unexpectedly.");
            mqttReconnectAttempts++;
            const delay = MQTT_RECONNECT_DELAY_MS[Math.min(mqttReconnectAttempts - 1, MQTT_RECONNECT_DELAY_MS.length - 1)];
            logger.info(`Reconnecting in ${delay}ms...`);
            setTimeout(connectMQTT, delay);
        }
    });

    mqttClient.on("offline", () => {
        logger.warn("MQTT client is offline.");
    });

    mqttClient.on("reconnect", () => {
        logger.info("MQTT reconnecting...");
    });

}

connectMQTT();

// ==================== MODBUS CLIENT ====================
const client = new ModbusRTU();
let modbusConnected = false;
let connectingNow = false;
let modbusReconnectAttempts = 0;

async function connectModbus() {
    if (connectingNow) return;
    connectingNow = true;

    try {
        logger.info("Connecting Modbus RTU...");

        await client.connectRTUBuffered(MOD.port, {
            baudRate: MOD.baudRate,
            dataBits: MOD.dataBits,
            stopBits: MOD.stopBits,
            parity: MOD.parity,
        });

        client.setID(MOD.slaveId);
        client.setTimeout(1500);

        modbusConnected = true;
        modbusReconnectAttempts = 0;
        logger.info("Modbus connected on " + MOD.port);
        
        // Start reading data once connected
        readData();
    } catch (err) {
        modbusReconnectAttempts++;
        logger.error(`Modbus connect failed (Attempt ${modbusReconnectAttempts}): ` + err.message);
        modbusConnected = false;
        setTimeout(connectModbus, 2000);
    }

    connectingNow = false;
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

// FUNGSI DECODING INTEGER
function toUInt32LE_Swapped(regs) {
    // PM5350 seringkali menggunakan format Word Swapped: regs[1] = High Word, regs[0] = Low Word
    // Ini menukar urutan kata 16-bit
    return ((regs[1] << 16) | regs[0]) >>> 0;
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
        // READ REGISTERS
        const v = await client.readHoldingRegisters(3035, 2);
        const c = await client.readHoldingRegisters(3009, 2);
        const p = await client.readHoldingRegisters(3053, 2);
        const f = await client.readHoldingRegisters(3109, 2);
        const e = await client.readHoldingRegisters(3214, 2);
        const pf = await client.readHoldingRegisters(3191, 2);

        // DECODE FLOAT/INTEGER
        let voltage = toFloatBE(v.data);
        let current = toFloatBE(c.data);
        let power = toFloatBE(p.data);
        let freq = toFloatBE(f.data);
        let energy = toUInt32LE_Swapped(e.data);
        let pfactor = toFloatBE(pf.data);

        logger.info(`RAW DATA -> V:${voltage}, I:${current}, P:${power}, F:${freq}, E:${energy}`);

        // VALIDASI DATA MODBUS
        voltage = validateModbusValue(voltage, "voltage", 0, 300);
        current = validateModbusValue(current, "current", 0, 150, 3);
        power   = validateModbusValue(power,  "power",  0, 10000, 3);
        freq    = validateModbusValue(freq,   "frequency", 40, 70, 2);
        energy  = validateModbusValue(energy, "energy", 0, 99999999);
        pfactor = validateModbusValue(pfactor,"pF", 0, 1, 3);

        // KONVERSI ENERGI
        let energy_wh  = energy;
        let energy_kwh = Number((energy_wh / 1000).toFixed(3));

        // FORMATTING
        voltage = Math.round(voltage);        // no decimal
        current = Number(current.toFixed(3)); // 3 decimal
        power   = Number(power.toFixed(3));
        freq    = Number(freq.toFixed(2));
        energy_wh = Number(energy_wh.toFixed(2));
        energy_kwh = Number(energy_kwh.toFixed(3));
        pfactor = Number(pfactor.toFixed(2));

        const jsonData = {
            timestamp: Date.now(),
            voltage,
            current,
            power,
            frequency: freq,
            energy_wh: energy,
            energy_kwh: energy_kwh,
            pF: pfactor,
        };

        // ==================== MQTT PUBLISH ====================
        if (mqttClient?.connected) {
            mqttClient.publish(`${BASE}/voltage`, String(voltage));
            mqttClient.publish(`${BASE}/current`, String(current));
            mqttClient.publish(`${BASE}/power`, String(power));
            mqttClient.publish(`${BASE}/frequency`, String(freq));
            mqttClient.publish(`${BASE}/energy_wh`, String(energy_wh));
            mqttClient.publish(`${BASE}/energy_kwh`, String(energy_kwh));
            mqttClient.publish(`${BASE}/pF`, String(pfactor));
            mqttClient.publish(`${BASE}/json`, JSON.stringify(jsonData)); // MAIN TOPIC
        }

        logger.info(`Data published: ${JSON.stringify(jsonData)}`);

    } catch (err) {
        logger.error(`Read error: ${err.message}. Stack: ${err.stack}`);
        logger.error(`Modbus register addresses attempted: voltage@3035, current@3009, power@3053, freq@3109, energy@3214, pf@3191.`);

        modbusConnected = false;
        const modbusDelay = [1000, 2000, 5000, 10000];
        const retryDelay = modbusDelay[Math.min(modbusReconnectAttempts, modbusDelay.length - 1)];
        logger.warn(`Attempting to reconnect Modbus in ${retryDelay}ms...`);
        setTimeout(connectModbus, retryDelay);
    }

    // Schedule next read only if Modbus is connected
    if (modbusConnected) {
        setTimeout(readData, INTERVAL);
    }
}
