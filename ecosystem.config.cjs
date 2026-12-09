// pm2 process definition: auto-restart, stable log file names for pm2-logrotate, no secrets in this file
// (the gateway reads .env itself). Usage:
//   npm run build && pm2 start ecosystem.config.cjs && pm2 save
//   pm2 install pm2-logrotate && pm2 set pm2-logrotate:max_size 20M && pm2 set pm2-logrotate:retain 7
//   pm2 reload aws-quick2api        # restart in place; pm2 logs aws-quick2api
// See docs/operations.md.
module.exports = {
  apps: [
    {
      name: "aws-quick2api",
      script: "dist/src/bootstrap.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      min_uptime: "20s",
      max_restarts: 10,
      restart_delay: 3000,
      // The gateway closes within ~4s of a stop signal (hard exit at 5s); leave headroom before pm2 force-kills.
      kill_timeout: 8000,
      max_memory_restart: "1500M",
      out_file: "gateway-out.log",
      error_file: "gateway-err.log",
      merge_logs: true,
      env: { NODE_ENV: "production" },
    },
  ],
};
