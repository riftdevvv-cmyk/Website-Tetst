const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { openDatabase } = require('./database/database');
const { SQLiteSessionStore } = require('./middleware/sqlite-session-store');
const { csrfToken, verifyCsrf, audit } = require('./middleware/security');
const { createEmailService } = require('./services/email');
const { createDriveService } = require('./services/drive');
const { createDeliveryService } = require('./services/delivery');
const { createPublicRouter } = require('./routes/public');
const { createAdminRouter } = require('./routes/admin');
const { createPaymentRouter } = require('./routes/payment');

function createApp(options = {}) {
  const config = options.config || require('./config/config').loadConfig();
  const db = options.db || openDatabase(config.databasePath);
  const emailService = options.emailService || createEmailService(db, { ...config.smtp, adminEmail: config.adminEmail });
  const deliveryService = options.deliveryService || createDeliveryService(db, { baseUrl: config.baseUrl, drive: options.driveService || createDriveService(config.drive) });
  const app = express();
  app.disable('x-powered-by');
  if (config.production) app.set('trust proxy', 1);
  app.locals.db = db;
  app.locals.config = config;

  app.use((req, res, next) => {
    if (config.production && !req.secure) return res.status(426).send('HTTPS is required.');
    next();
  });

  app.use(helmet({
    contentSecurityPolicy: config.production ? { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ["'self'", 'https://fonts.gstatic.com'], imgSrc: ["'self'", 'data:', 'https://images.unsplash.com'], connectSrc: ["'self'"], objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'none'"] } } : false,
    crossOriginEmbedderPolicy: false
  }));
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (!origin) return next();
    let lanOrigin=false;
    if (!config.production) {
      try {
        const url=new URL(origin);
        lanOrigin=url.protocol==='http:'&&(/^(localhost|127\.0\.0\.1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})$/.test(url.hostname));
      } catch {}
    }
    if (!lanOrigin&&!config.corsOrigins.includes(origin)) return res.status(403).json({ error: 'Origin not allowed' });
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, X-Device-Key, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  const defaultJsonParser=express.json({limit:'64kb',strict:true});
  const bridgeJsonParser=express.json({limit:'16kb',strict:true});
  app.use((req,res,next)=>(req.path==='/api/payment/notification'?bridgeJsonParser:defaultJsonParser)(req,res,next));
  app.use(session({
    name: 'vexil.sid',
    secret: config.sessionSecret,
    store: new SQLiteSessionStore(db),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 }
  }));
  app.use(csrfToken);
  app.use('/api/payment', createPaymentRouter({ db, deliveryService, emailService }));
  app.use('/api', verifyCsrf);

  const apiLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 240, standardHeaders: true, legacyHeaders: false });
  app.use('/api', apiLimit);
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
  app.post('/api/auth/login', loginLimit, async (req, res, next) => {
    try {
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');
      if (email.length > 254 || password.length > 200) return res.status(400).json({ error: 'Invalid email or password' });
      const recentFailures = db.prepare(`SELECT COUNT(*) AS count FROM login_attempts WHERE email=? AND ip_address=? AND succeeded=0
        AND attempted_at >= datetime('now','-15 minutes')`).get(email, req.ip).count;
      if (recentFailures >= 5) return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
      const admin = db.prepare('SELECT id,email,password_hash FROM admins WHERE email=?').get(email);
      const passwordOkay = await bcrypt.compare(password, admin?.password_hash || '$2a$12$SKdvU5VIZXKpwLE56H7GCOHinVEzyHevg4Gkd9LonifO0cek7ncSa');
      const success = Boolean(admin && passwordOkay);
      db.prepare('INSERT INTO login_attempts (email,ip_address,succeeded) VALUES (?,?,?)').run(email, req.ip, success ? 1 : 0);
      if (!success) return res.status(401).json({ error: 'Invalid email or password' });
      req.session.regenerate(error => {
        if (error) return next(error);
        req.session.adminId = admin.id;
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');
        if (req.body.remember === true) req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;
        db.prepare("UPDATE admins SET last_login_at=datetime('now') WHERE id=?").run(admin.id);
        audit(db, req, 'admin.login', 'admin', admin.id);
        res.json({ authenticated: true, csrfToken: req.session.csrfToken });
      });
    } catch (error) { next(error); }
  });
  app.post('/api/auth/logout', (req, res, next) => {
    if (!req.session?.adminId) return res.status(204).end();
    audit(db, req, 'admin.logout', 'admin', req.session.adminId);
    req.session.destroy(error => {
      if (error) return next(error);
      res.clearCookie('vexil.sid', { httpOnly: true, secure: config.production, sameSite: 'lax' });
      res.json({ loggedOut: true });
    });
  });
  app.get('/api/auth/me', (req, res) => res.json({ authenticated: Boolean(req.session?.adminId), csrfToken: req.session.csrfToken }));
  app.use('/api/admin', createAdminRouter({ db, emailService, deliveryService }));
  app.use((req, res, next) => {
    const maintenance = db.prepare("SELECT value FROM settings WHERE key='maintenance_mode'").get()?.value === 'true';
    const adminOrAsset = req.path.startsWith('/control-center') || req.path.startsWith('/api/admin') || req.path.startsWith('/admin-assets') || req.path.startsWith('/admin-scripts') || req.path.startsWith('/css/') || req.path.startsWith('/js/') || req.path.startsWith('/assets/');
    if (!maintenance || adminOrAsset) return next();
    if (req.path.startsWith('/api/')) return res.status(503).json({ error: 'Store is temporarily unavailable' });
    res.status(503).send('<!doctype html><meta charset="utf-8"><title>Back soon | VexilStore</title><p>VexilStore is temporarily unavailable. Please check back soon.</p>');
  });
  app.use('/api', createPublicRouter({ db, qrisDynamicConfig: config.qrisDynamic, deliveryService, emailService }));

  const publicDir = path.resolve(__dirname, '..', 'public');
  const adminDir = path.resolve(__dirname, '..', 'admin');
  app.get('/checkout.html', (_req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.sendFile(path.resolve(__dirname,'../views/checkout.html'));
  });
  app.use('/assets', express.static(path.join(publicDir, 'assets'), { fallthrough: false, dotfiles: 'deny' }));
  app.use('/css', (_req,res,next)=>{res.setHeader('Cache-Control','no-cache, no-store, must-revalidate');next();}, express.static(path.join(publicDir, 'css'), { dotfiles: 'deny' }));
  app.use('/js', (_req,res,next)=>{res.setHeader('Cache-Control','no-cache, no-store, must-revalidate');next();}, express.static(path.join(publicDir, 'js'), { dotfiles: 'deny' }));
  app.use('/admin-assets', (_req,res,next)=>{res.setHeader('Cache-Control','no-cache, no-store, must-revalidate');next();}, express.static(path.join(adminDir, 'css'), { dotfiles: 'deny' }));
  app.use('/admin-scripts', (_req,res,next)=>{res.setHeader('Cache-Control','no-cache, no-store, must-revalidate');next();}, express.static(path.join(adminDir, 'js'), { dotfiles: 'deny' }));
  app.get('/control-center/login', (req, res) => res.sendFile(path.join(adminDir, 'login.html')));
  app.get(['/control-center', '/control-center/dashboard', '/control-center/*'], (req, res) => {
    if (!req.session?.adminId) return res.redirect('/control-center/login');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(adminDir, 'dashboard.html'));
  });
  app.use(express.static(publicDir, { index: 'index.html', dotfiles: 'deny', maxAge: config.production ? '1h' : 0 }));
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
    res.status(404).send('Page not found');
  });
  app.use((error, req, res, _next) => {
    console.error('Request error:', error.message);
    if (res.headersSent) return;
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Internal server error' });
  });
  return app;
}

module.exports = { createApp };
