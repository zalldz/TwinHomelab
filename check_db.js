const { Client } = require('pg');
require("dotenv").config();

const DB_CONFIG = {
    user: process.env.POSTGRES_USER || "postgres",
    host: process.env.POSTGRES_HOST || "127.0.0.1",
    database: process.env.POSTGRES_DATABASE || "sensors",
    password: process.env.POSTGRES_PASSWORD || "pass",
    port: parseInt(process.env.POSTGRES_PORT || 5432, 10),
};

async function checkTables() {
    const client = new Client(DB_CONFIG);
    try {
        await client.connect();
        const res = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
        console.log("Tables in database:");
        res.rows.forEach(row => console.log(` - ${row.table_name}`));
    } catch (err) {
        console.error("Error connecting to DB:", err.message);
    } finally {
        await client.end();
    }
}

checkTables();
