// ==================== IMPORT LIBRARIES ====================
const fs = require("fs");
const yaml = require("js-yaml");
const ModbusRTU = require("modbus-serial");
const mqtt = require("mqtt");

const winston = require("winston");
require("winston-daily-rotate-file");

// ==================== LOAD CONFIG ====================
const config = yaml.load(fs.readFileSync("./config.yaml", "utf8"));
const MOD = config.modbus;
const MQTT_CFG = config.mqtt;
const INTERVAL = config.interval_ms || 1000;
const BASE = MQTT_CFG.base_topic || "pm5350";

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
let connectingNow = false;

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
        logger.info("Modbus connected on " + MOD.port);
    } catch (err) {
        logger.error("Modbus connect failed: " + err.message);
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
    } catch {
        return 0;
    }
}

//function toUInt32BE(regs) {
//    return ((regs[0] << 16) | regs[1]) >>> 0;
//}

// FUNGSI BARU: Unsigned Int 32-bit Little Endian (Swapped Word)
function toUInt32LE_Swapped(regs) {
    // PM5350 seringkali menggunakan format Word Swapped: regs[1] = High Word, regs[0] = Low Word
    // Ini menukar urutan kata 16-bit
    return ((regs[1] << 16) | regs[0]) >>> 0;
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
        let energykwh = toUInt32LE_Swapped(e.data);
        let pfactor = toFloatBE(pf.data);

        // FORMATTING
        voltage = Math.round(voltage);        // no decimal
        current = Number(current.toFixed(2)); // 2 decimal
        power   = Number(power.toFixed(2));
        freq    = Number(freq.toFixed(2));
        energy  = Number(energy.toFixed(2));
        energykwh  = Number(energy.toFixed(3) / 1000);
        pfactor  = Number(pfactor.toFixed(2));

        const jsonData = {
            timestamp: Date.now(),
            voltage,
            current,
            power,
            frequency: freq,
            energy_wh: energy,
            energy_kwh: energykwh,
            pF: pfactor,
        };

        // ==================== MQTT PUBLISH ====================
        if (mqttClient.connected) {
            mqttClient.publish(`${BASE}/voltage`, String(voltage));
            mqttClient.publish(`${BASE}/current`, String(current));
            mqttClient.publish(`${BASE}/power`, String(power));
            mqttClient.publish(`${BASE}/frequency`, String(freq));
            mqttClient.publish(`${BASE}/energy`, String(energy));
            mqttClient.publish(`${BASE}/energykwh`, String(energykwh));
            mqttClient.publish(`${BASE}/pF`, String(pfactor));
            mqttClient.publish(`${BASE}/json`, JSON.stringify(jsonData)); // MAIN TOPIC
        }

        logger.info(`Data: ${JSON.stringify(jsonData)}`);

    } catch (err) {
        logger.error("Read error: " + err.message);

        modbusConnected = false;
        setTimeout(connectModbus, 2000);
    }
}

setInterval(readData, INTERVAL);
