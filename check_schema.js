const { Client } = require('pg');
require("dotenv").config();

const DB_CONFIG = {
    user: process.env.POSTGRES_USER || "postgres",
    host: process.env.POSTGRES_HOST || "127.0.0.1",
    database: process.env.POSTGRES_DATABASE || "sensors",
    password: process.env.POSTGRES_PASSWORD || "pass",
    port: parseInt(process.env.POSTGRES_PORT || 5432, 10),
};

async function checkSchema() {
    const client = new Client(DB_CONFIG);
    try {
        await client.connect();
        
        const tablesToCheck = ['v_meter_15m', 'v_meter_daily', 'v_daily_energy_total', 'meter_readings'];
        
        for (const table of tablesToCheck) {
            console.log(`\nSchema for ${table}:`);
            const res = await client.query(`
                SELECT column_name, data_type 
                FROM information_schema.columns 
                WHERE table_name = $1
            `, [table]);
            res.rows.forEach(row => console.log(` - ${row.column_name} (${row.data_type})`));
        }
        
    } catch (err) {
        console.error("Error connecting to DB:", err.message);
    } finally {
        await client.end();
    }
}

checkSchema();
