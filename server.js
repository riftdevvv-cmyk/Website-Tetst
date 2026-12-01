require('dotenv').config();
const os = require('node:os');
const { loadConfig } = require('./src/config/config');
const { createApp } = require('./src/app');

const config = loadConfig();
const app = createApp({ config });
const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`VexilStore listening on http://0.0.0.0:${config.port}`);
  const lanAddresses=Object.values(os.networkInterfaces()).flat().filter(item=>item?.family==='IPv4'&&!item.internal).map(item=>item.address);
  for(const address of lanAddresses) console.log(`LAN URL: http://${address}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => {
    app.locals.db.close();
    process.exit(0);
  }));
}
