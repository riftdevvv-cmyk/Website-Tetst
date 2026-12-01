require('dotenv').config();
const readline = require('node:readline/promises');
const bcrypt = require('bcryptjs');
const { stdin, stdout } = require('node:process');
const { loadConfig } = require('../src/config/config');
const { openDatabase } = require('../src/database/database');

function readHidden(prompt) {
  if (!stdin.isTTY || !stdin.setRawMode) throw new Error('Run this command in an interactive terminal to enter the password securely.');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdout.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const onData = input => {
      for (const character of String(input)) {
        if (character === '\u0003') return finish(new Error('Cancelled.'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u007f' || character === '\b') { value = value.slice(0, -1); continue; }
        if (character >= ' ') value += character;
      }
    };
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

(async () => {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    let email = process.env.ADMIN_EMAIL?.trim().toLowerCase() || '';
    let passwordHash = process.env.ADMIN_PASSWORD_HASH || '';
    if (email && passwordHash) {
      if (!/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(passwordHash)) throw new Error('ADMIN_PASSWORD_HASH must be a valid bcrypt hash.');
      rl.close();
    } else {
      email = (await rl.question('Admin email: ')).trim().toLowerCase();
      rl.close();
      const password = await readHidden('Admin password (12+ characters, hidden): ');
      if (password.length < 12 || password.length > 200) throw new Error('Password must be 12-200 characters.');
      passwordHash = await bcrypt.hash(password, 12);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Provide a valid admin email.');
    const db = openDatabase(loadConfig().databasePath);
    const existing = db.prepare('SELECT id FROM admins WHERE email=?').get(email);
    if (existing) throw new Error('An admin with that email already exists.');
    db.prepare('INSERT INTO admins (email,password_hash) VALUES (?,?)').run(email, passwordHash);
    db.close();
    console.log('Admin account created. No password is stored in plaintext.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { rl.close(); }
})();
