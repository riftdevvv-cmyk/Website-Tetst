const session = require('express-session');

class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
  }

  get(id, callback) {
    try {
      const row = this.db.prepare('SELECT sess, expired FROM admin_sessions WHERE sid = ?').get(id);
      if (!row) return callback(null, null);
      if (Date.parse(row.expired) <= Date.now()) {
        this.destroy(id, () => callback(null, null));
        return;
      }
      callback(null, JSON.parse(row.sess));
    } catch (error) { callback(error); }
  }

  set(id, sess, callback = () => {}) {
    try {
      const expiresAt = sess.cookie?.expires ? new Date(sess.cookie.expires).toISOString() : new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
      this.db.prepare(`INSERT INTO admin_sessions (sid, sess, expired) VALUES (?, ?, ?)
        ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired = excluded.expired`).run(id, JSON.stringify(sess), expiresAt);
      callback(null);
    } catch (error) { callback(error); }
  }

  touch(id, sess, callback = () => {}) { this.set(id, sess, callback); }
  destroy(id, callback = () => {}) {
    try { this.db.prepare('DELETE FROM admin_sessions WHERE sid = ?').run(id); callback(null); }
    catch (error) { callback(error); }
  }

  clear(callback = () => {}) {
    try { this.db.prepare('DELETE FROM admin_sessions').run(); callback(null); }
    catch (error) { callback(error); }
  }
}

module.exports = { SQLiteSessionStore };
