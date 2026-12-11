// PM2 keeps the website running 24/7 and restarts it if the server reboots.
// Start with:  pm2 start deploy/ecosystem.config.js && pm2 save && pm2 startup
module.exports = {
  apps: [{ name: 'wholesale-site', script: 'server.js', cwd: __dirname + '/..', instances: 1, autorestart: true, max_memory_restart: '2G', env: { NODE_ENV: 'production' } }],
};
