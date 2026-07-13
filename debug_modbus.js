// modbus-debugger.js – Debugger Universal untuk Power Meter
const Modbus = require("modbus-serial");
const readline = require("readline");

const client = new Modbus();
const rl = readline.createInterface(process.stdin, process.stdout);

// ==================== IMPORT ====================
require("dotenv").config();

// ==================== KONFIGURASI KONEKSI PM5350 ====================
// GANTI SESUAI INSTALASI KAMU
const PORT = process.env.MODBUS_PORT || "/dev/ttyUSB0"; // Windows: "COM3"
const SLAVE_ID = parseInt(process.env.MODBUS_SLAVE_ID || 1, 10);

// *PENTING: PM5350 default-nya sering menggunakan 19200 dan Even Parity*
const BAUDRATE = parseInt(process.env.MODBUS_BAUDRATE || 9600, 10);
const PARITY = process.env.MODBUS_PARITY || "none";
const READ_COUNT = 2; // Membaca 2 register (4 byte) untuk 32-bit data

// ==================== FUNGSI DECODING (Helpers) ====================

// --- Integer 32-bit ---
function u32(regs)   { return ((regs[0] << 16) | regs[1]) >>> 0; }
function u32swap(regs) { return ((regs[1] << 16) | regs[0]) >>> 0; }
function i32(regs)   { return (regs[0] << 16) | regs[1]; }
function i32swap(regs) { return (regs[1] << 16) | regs[0]; }

// --- Float 32-bit ---
// Mengambil 4 byte dari 2 register 16-bit
function getBuffer(regs, order) {
    const b = Buffer.alloc(4);
    switch (order) {
        // ABCD: Float Big Endian (High Word, Low Word) -> BE
        case 'BE':
            b.writeUInt16BE(regs[0], 0); // A B
            b.writeUInt16BE(regs[1], 2); // C D
            break;
        // CDAB: Float Swapped Word (Low Word, High Word) -> Swapped
        case 'SW':
            b.writeUInt16BE(regs[1], 0); // C D
            b.writeUInt16BE(regs[0], 2); // A B
            break;
        // BADC: Float Big Endian Byte Swapped (Sangat jarang, tapi ada)
        case 'BEBS':
            b.writeUInt16LE(regs[0], 0); // B A
            b.writeUInt16LE(regs[1], 2); // D C
            break;
        // DCBA: Float Little Endian (Jarang di Modbus TCP/RTU)
        case 'LE':
            b.writeUInt16LE(regs[1], 0); // D C
            b.writeUInt16LE(regs[0], 2); // B A
            break;
    }
    return b;
}

// Float Big Endian (ABCD)
function floatBE(regs) { return getBuffer(regs, 'BE').readFloatBE(0); }
// Float Swapped Word (CDAB)
function floatSW(regs) { return getBuffer(regs, 'SW').readFloatBE(0); }
// Float Swapped Byte and Word (LE)
function floatLE(regs) { return getBuffer(regs, 'LE').readFloatLE(0); }
// Float Byte Swapped (BADC)
function floatBEBS(regs) { return getBuffer(regs, 'BEBS').readFloatLE(0); }


// ==================== KONEKSI DAN MAIN LOOP ====================

async function connect() {
    console.log("Menghubungkan ke PM5350...");
    try {
        await client.connectRTUBuffered(PORT, {
            baudRate: BAUDRATE, 
            dataBits: 8,
            stopBits: 1,
            parity: PARITY 
        });
        client.setID(SLAVE_ID);
        client.setTimeout(3000);
        console.log(`TERHUBUNG! Baud: ${BAUDRATE}, Parity: ${PARITY}.`);
        console.log("Silakan masukkan register address (Holding Register, 4xxxx).\n");
    } catch (e) {
        console.log("Gagal koneksi:", e.message);
        process.exit();
    }
}

async function baca(addr) {
    try {
        const r = await client.readHoldingRegisters(addr, READ_COUNT);
        const d = r.data;
        
        // --- Bagian Hexadecimal ---
        const b = getBuffer(d, 'BE');
        const hex = `${d[0].toString(16).toUpperCase().padStart(4, '0')} ${d[1].toString(16).toUpperCase().padStart(4, '0')}`;

        console.log(`\nRegister ${addr}–${addr+1} → [${d[0]}, ${d[1]}]`);
        console.log(`Raw Hexadecimal → ${hex} (Word 1 Word 2)`);
        console.log("─".repeat(50));
        
        // --- Integers ---
        console.log(`Int32 BE (ABCD) : ${i32(d).toLocaleString()}`);
        console.log(`Int32 SW (CDAB) : ${i32swap(d).toLocaleString()}`);
        console.log(`UInt32 BE (ABCD): ${u32(d).toLocaleString()}`);
        console.log(`UInt32 SW (CDAB): ${u32swap(d).toLocaleString()}`);
        console.log(`UInt32 ÷1000   : ${(u32(d)/1000).toLocaleString(undefined, {maximumFractionDigits: 3})}`);
        
        console.log("─".repeat(50));
        
        // --- Floats ---
        console.log(`Float BE (ABCD) : ${floatBE(d).toLocaleString(undefined, {maximumFractionDigits: 6})}`);
        console.log(`Float SW (CDAB) : ${floatSW(d).toLocaleString(undefined, {maximumFractionDigits: 6})}`);
        console.log(`Float LE (DCBA) : ${floatLE(d).toLocaleString(undefined, {maximumFractionDigits: 6})}`);
        console.log(`Float BEBS (BADC): ${floatBEBS(d).toLocaleString(undefined, {maximumFractionDigits: 6})}`);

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
