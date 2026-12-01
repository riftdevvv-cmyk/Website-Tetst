const crypto = require('node:crypto');

function csrfToken(req, res, next) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  res.locals.csrfToken = req.session.csrfToken;
  next();
}

function verifyCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path.startsWith('/api/webhooks/')) return next();
  const expected = req.session?.csrfToken;
  const actual = req.get('x-csrf-token');
  if (!expected || !actual || expected.length !== actual.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual))) {
    return res.status(403).json({ error: 'CSRF validation failed' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session?.adminId) return res.status(401).json({ error: 'Authentication required' });
  next();
}

function audit(db, req, action, entityType = null, entityId = null, details = {}) {
  db.prepare('INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, ip_address, details) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.session?.adminId || null, action, entityType, entityId === null ? null : String(entityId), req.ip, JSON.stringify(details));
}

module.exports = { csrfToken, verifyCsrf, requireAdmin, audit };
