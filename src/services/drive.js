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
      if (response.data.mimeType !== 'application/vnd.google-apps.folder' || response.data.trashed || response.data.capabilities?.canAddChildren !== true) throw new Error('Drive folder is unavailable or not writable');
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
module.exports = { createDriveService };
