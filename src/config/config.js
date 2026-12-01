const path = require('node:path');

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  if (production && (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32)) {
    throw new Error('SESSION_SECRET must contain at least 32 characters in production');
  }
  const baseUrl = env.BASE_URL || 'https://VexilStore.web.id';
  let parsedBase;
  try { parsedBase = new URL(baseUrl); } catch { throw new Error('BASE_URL must be a valid URL'); }
  if (parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash || parsedBase.pathname !== '/' || !['http:', 'https:'].includes(parsedBase.protocol)) throw new Error('BASE_URL must be an origin without credentials, path, query or fragment');
  if (production && (parsedBase.protocol !== 'https:' || parsedBase.hostname !== 'vexilstore.web.id' || parsedBase.port)) throw new Error('Production BASE_URL must be https://VexilStore.web.id');
  return {
    port: Number(env.PORT || 3000),
    nodeEnv: env.NODE_ENV || 'development',
    production,
    baseUrl: parsedBase.origin,
    databasePath: env.DATABASE_PATH || path.join(process.cwd(), 'data', 'vexilstore.sqlite'),
    adminEmail: env.ADMIN_EMAIL || '',
    sessionSecret: env.SESSION_SECRET || 'development-only-change-this-session-secret',
    corsOrigins: (env.CORS_ORIGINS || 'https://vexilstore.web.id').split(',').map(value => value.trim()),
    qrisDynamic: {
      enabled: env.QRIS_DYNAMIC_ENABLED === 'true',
      provider: String(env.QRIS_DYNAMIC_PROVIDER || '').trim(),
      baseUrl: String(env.QRIS_DYNAMIC_BASE_URL || '').trim(),
      apiKeyConfigured: Boolean(env.QRIS_DYNAMIC_API_KEY),
      apiSecretConfigured: Boolean(env.QRIS_DYNAMIC_API_SECRET),
      callbackSecretConfigured: Boolean(env.QRIS_DYNAMIC_CALLBACK_SECRET)
    },
    drive: { clientId: env.GOOGLE_DRIVE_CLIENT_ID, clientSecret: env.GOOGLE_DRIVE_CLIENT_SECRET, refreshToken: env.GOOGLE_DRIVE_REFRESH_TOKEN, folderId: env.GOOGLE_DRIVE_FOLDER_ID },
    smtp: {
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 587),
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
      from: env.SMTP_FROM
    }
  };
}

module.exports = { loadConfig };
