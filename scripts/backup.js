require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');
const { loadConfig } = require('../src/config/config');

(async () => {
  const config = loadConfig();
  const source = new DatabaseSync(path.resolve(config.databasePath), { readOnly: true });
  const directory = path.resolve(process.env.BACKUP_DIRECTORY || './backups');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const destination = path.join(directory, `vexilstore-${stamp}.sqlite`);
  try {
    await backup(source, destination);
    fs.chmodSync(destination, 0o600);
    console.log(`Database backup created: ${destination}`);
  } finally { source.close(); }
})().catch(error => { console.error(`Backup failed: ${error.message}`); process.exitCode = 1; });
