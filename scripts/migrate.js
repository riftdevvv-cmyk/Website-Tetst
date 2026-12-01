require('dotenv').config();
const { loadConfig } = require('../src/config/config');
const { openDatabase } = require('../src/database/database');
const db = openDatabase(loadConfig().databasePath);
const migrations = db.prepare('SELECT name, applied_at FROM schema_migrations ORDER BY name').all();
console.log(`Applied ${migrations.length} migration(s): ${migrations.map(row => row.name).join(', ')}`);
db.close();
