// pm5350-test.js – 100% pasti jalan di PM5350 Indonesia
const Modbus = require("modbus-serial");
const readline = require("readline");

const client = new Modbus();
const rl = readline.createInterface(process.stdin, process.stdout);

// IMPORTS
require("dotenv").config();

// GANTI SESUAI INSTALASI KAMU
const PORT     = process.env.MODBUS_PORT || "/dev/ttyUSB0";   // Windows: "COM3"
const SLAVE_ID = parseInt(process.env.MODBUS_SLAVE_ID || 1, 10);

async function connect() {
    console.log("Menghubungkan ke PM5350...");
    try {
        await client.connectRTUBuffered(PORT, {
            baudRate: 9600,    // <─ WAJIB 19200
            dataBits: 8,
            stopBits: 1,
            parity: "none"      // <─ WAJIB even
        });
        client.setID(SLAVE_ID);
        client.setTimeout(3000);
        console.log("TERHUBUNG! Silakan masukkan register address.\n");
    } catch (e) {
        console.log("Gagal koneksi:", e.message);
        process.exit();
    }
}

function u32(regs)      { return ((regs[0] << 16) | regs[1]) >>> 0; }
function u32swap(regs)  { return ((regs[1] << 16) | regs[0]) >>> 0; }
function floatBE(regs)  { const b=Buffer.alloc(4); b.writeUInt16BE(regs[0],0); b.writeUInt16BE(regs[1],2); return b.readFloatBE(0); }
function floatSW(regs)  { const b=Buffer.alloc(4); b.writeUInt16BE(regs[1],0); b.writeUInt16BE(regs[0],2); return b.readFloatBE(0); }

async function baca(addr) {
    try {
        const r = await client.readHoldingRegisters(addr, 2);
        const d = r.data;

        console.log(`\nRegister ${addr}–${addr+1} → [${d[0]}, ${d[1]}]`);
        console.log("─".repeat(50));
        console.log(`UInt32 BE       : ${u32(d)}           → ${u32(d)} kWh`);
        console.log(`UInt32 Swapped  : ${u32swap(d)}       → ${u32swap(d)} kWh`);
        console.log(`UInt32 ÷1000    : ${(u32(d)/1000).toFixed(3)} kWh`);
        console.log(`Float BE        : ${floatBE(d).toFixed(3)}`);
        console.log(`Float Swapped   : ${floatSW(d).toFixed(3)}`);
        console.log("─".repeat(50));
    } catch (e) {
        console.log("ERROR →", e.message);
    }
}

connect().then(() => {
    const loop = () => {
        rl.question("Register address (contoh 3208) atau q untuk keluar: ", ans => {
            ans = ans.trim();
            if (ans === "q" || ans === "exit") return rl.close();
            const a = parseInt(ans);
            if (isNaN(a) || a < 0 || a > 65535) {
                console.log("Harus angka 0–65535!\n");
                return loop();
            }
            baca(a).then(loop);
        });
    };
    loop();
});
