module.exports = {
  apps: [
    {
      name: "modbus-reader",
      script: "./modbus2mqtt.js",
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: "200M",
      env: {
        NODE_ENV: "production"
      }
    },
    {
      name: "mqtt-handler",
      script: "./mqtt2db.js",
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: "200M",
      env: {
        NODE_ENV: "production"
      }
    }
  ]
};
