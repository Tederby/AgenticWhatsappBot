module.exports = {
  apps: [
    {
      name: "wa-gateway",
      script: "src/gateway/index.js",
      cwd: __dirname,
      exec_mode: "fork",
      instances: 1,
      autorestart: false,
      watch: false,
      kill_timeout: 5000,
      env: {
        NODE_ENV: "production"
      }
    },
    {
      name: "agent-daemon",
      script: "src/agent-daemon/index.js",
      cwd: __dirname,
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      max_restarts: 15,
      restart_delay: 2000,
      watch: false,
      kill_timeout: 6000,
      env: {
        NODE_ENV: "production"
      }
    }
  ]
};
