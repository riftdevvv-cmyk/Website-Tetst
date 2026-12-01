const fs = require('node:fs');
const { google } = require('googleapis');

function createDriveService(config = {}) {
  const { clientId, clientSecret, refreshToken, folderId } = config;
  const values = [clientId, clientSecret, refreshToken, folderId];
  if (values.some(Boolean) && !values.every(Boolean)) throw new Error('Complete all Google Drive settings or leave them all empty');
  if (!values.every(Boolean)) return null;
  const auth = new google.auth.OAuth2(clientId, clientSecret);
  auth.setCredentials({ refresh_token: refreshToken });
  const drive = google.drive({ version: 'v3', auth });
  const locks = new Map();
  async function grantReader(id, email) {
    // Google warns concurrent permission operations on the same file are unsupported.
    const previous = locks.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      const permissions = await drive.permissions.list({ fileId: id, fields: 'nextPageToken,permissions(id,type,emailAddress,role)', supportsAllDrives: true });
      let page = permissions.data;
      while (true) {
        if ((page.permissions || []).some(p => p.type === 'user' && p.emailAddress?.toLowerCase() === email.toLowerCase())) return;
        if (!page.nextPageToken) break;
        page = (await drive.permissions.list({ fileId: id, pageToken: page.nextPageToken, fields: 'nextPageToken,permissions(id,type,emailAddress,role)', supportsAllDrives: true })).data;
      }
      await drive.permissions.create({ fileId: id, requestBody: { type: 'user', role: 'reader', emailAddress: email }, sendNotificationEmail: false, supportsAllDrives: true });
    });
    locks.set(id, task);
    try { await task; } finally { if (locks.get(id) === task) locks.delete(id); }
  }
  return {
    grantReader,
    async check() {
      const response = await drive.files.get({fileId: folderId, fields: 'id,mimeType,trashed,capabilities(canAddChildren)', supportsAllDrives: true});
      if (response.data.mimeType !== 'application/vnd.google-apps.folder' || response.data.trashed || response.data.capabilities?.canAddChildren !== true) throw Object.assign(new Error('Drive folder is unavailable or not writable'), { code: 'DRIVE_FOLDER_NOT_WRITABLE' });
      return true;
    },
    async upload(file) {
      const response = await drive.files.create({ requestBody: { name: file.originalname, parents: [folderId] }, media: { mimeType: file.mimetype, body: fs.createReadStream(file.path) }, fields: 'id', supportsAllDrives: true });
      return response.data.id;
    },
    async remove(id) { await drive.files.delete({ fileId: id, supportsAllDrives: true }); },
    async download(id) {
      const response = await drive.files.get({ fileId: id, alt: 'media', supportsAllDrives: true }, { responseType: 'stream' });
      return response.data;
    }
  };
}
function describeDriveError(error) {
  const data = error?.response?.data;
  const oauthCode = typeof data?.error === 'string' ? data.error : '';
  const status = Number(error?.response?.status || (typeof error?.code === 'number' ? error.code : 0));
  const code = String(error?.code || error?.cause?.code || '');
  if (oauthCode === 'invalid_grant') return { code: 'INVALID_GRANT', message: 'Refresh token ditolak atau kedaluwarsa. Buat token baru dengan client OAuth dan akun Drive yang sama.' };
  if (oauthCode === 'invalid_client' || status === 401) return { code: 'AUTH_FAILED', message: 'Autentikasi Google ditolak. Periksa client ID, client secret, dan refresh token dari OAuth client yang sama.' };
  if (oauthCode === 'access_denied') return { code: 'ACCESS_DENIED', message: 'Akses OAuth ditolak. Periksa izin aplikasi dan test user di Google Cloud.' };
  if (code === 'DRIVE_FOLDER_NOT_WRITABLE') return { code: 'FOLDER_NOT_WRITABLE', message: 'Folder Drive tidak tersedia atau tidak bisa ditulis. Periksa ID folder dan hak akses akun Google.' };
  if (status === 404) return { code: 'FOLDER_NOT_FOUND', message: 'Folder Drive tidak ditemukan atau akun tidak memiliki akses. Periksa folder ID dan akun Google.' };
  if (status === 403) return { code: 'FORBIDDEN', message: 'Google menolak akses. Periksa apakah Drive API aktif, scope Drive disetujui, dan akun berhak mengakses folder.' };
  if (['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ECONNABORTED','ENETUNREACH'].includes(code)) return { code: 'NETWORK', message: 'Server hosting tidak dapat menghubungi Google. Periksa akses internet/DNS/HTTPS dengan penyedia hosting.' };
  return { code: 'UNKNOWN', message: 'Google Drive gagal terhubung. Periksa OAuth, Drive API, izin folder, dan jaringan hosting.' };
}
module.exports = { createDriveService, describeDriveError };
