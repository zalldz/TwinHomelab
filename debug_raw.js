const Modbus = require("modbus-serial");
require("dotenv").config();

const client = new Modbus();
const PORT = process.env.MODBUS_PORT || "/dev/ttyUSB0";
const SLAVE_ID = parseInt(process.env.MODBUS_SLAVE_ID || 1, 10);

function toFloatBE(regs) {
    const buf = Buffer.alloc(4);
    buf.writeUInt16BE(regs[0], 0);
    buf.writeUInt16BE(regs[1], 2);
    return buf.readFloatBE(0);
}

async function debugRaw() {
    try {
        await client.connectRTUBuffered(PORT, {
            baudRate: parseInt(process.env.MODBUS_BAUDRATE || 9600, 10),
            parity: process.env.MODBUS_PARITY || "none",
            dataBits: 8,
            stopBits: 1
        });
        client.setID(SLAVE_ID);
        client.setTimeout(2000);

        console.log("--- RAW MODBUS READINGS ---");
        
        // Current (3009)
        const cReg = await client.readHoldingRegisters(3009, 2);
        const cRaw = toFloatBE(cReg.data);
        console.log(`Current Raw (3009): ${cRaw}`);
        
        // Power (3053)
        const pReg = await client.readHoldingRegisters(3053, 2);
        const pRaw = toFloatBE(pReg.data);
        console.log(`Power Raw (3053):   ${pRaw}`);

        // Voltage (3035)
        const vReg = await client.readHoldingRegisters(3035, 2);
        const vRaw = toFloatBE(vReg.data);
        console.log(`Voltage Raw (3035): ${vRaw}`);

    } catch (e) {
        console.error("Error:", e.message);
    } finally {
        client.close();
    }
}

debugRaw();
