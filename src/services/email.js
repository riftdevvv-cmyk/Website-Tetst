const nodemailer = require('nodemailer');

function createEmailService(db, smtpConfig) {
  const configured = Boolean(smtpConfig.host && smtpConfig.user && smtpConfig.password && smtpConfig.from);
  const transport = configured ? nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.port === 465,
    auth: { user: smtpConfig.user, pass: smtpConfig.password }
  }) : null;

  async function send({ to, subject, html, template, orderId = null }) {
    if (!transport) {
      db.prepare('INSERT INTO email_logs (order_id, recipient, template, status, error) VALUES (?, ?, ?, ?, ?)')
        .run(orderId, to, template, 'failed', 'SMTP is not configured');
      return { sent: false, reason: 'SMTP is not configured' };
    }
    try {
      await transport.sendMail({ from: smtpConfig.from, to, subject, html });
      db.prepare('INSERT INTO email_logs (order_id, recipient, template, status, sent_at) VALUES (?, ?, ?, ?, datetime(\'now\'))')
        .run(orderId, to, template, 'sent');
      return { sent: true };
    } catch (error) {
      db.prepare('INSERT INTO email_logs (order_id, recipient, template, status, error) VALUES (?, ?, ?, ?, ?)')
        .run(orderId, to, template, 'failed', String(error.message).slice(0, 500));
      return { sent: false, reason: 'Email delivery failed' };
    }
  }

  async function sendOnce(message) {
    const reserve = db.prepare(`INSERT INTO email_logs (order_id, recipient, template, status)
      VALUES (?, ?, ?, 'queued') ON CONFLICT DO NOTHING`).run(message.orderId, message.to, message.template);
    if (!reserve.changes) return { sent: false, reason: 'already_sent' };
    if (!transport) {
      db.prepare("UPDATE email_logs SET status='failed', error=? WHERE id=?").run('SMTP is not configured', reserve.lastInsertRowid);
      return { sent: false, reason: 'SMTP is not configured' };
    }
    try {
      await transport.sendMail({ from: smtpConfig.from, to: message.to, subject: message.subject, html: message.html });
      db.prepare("UPDATE email_logs SET status='sent', sent_at=datetime('now') WHERE id=?").run(reserve.lastInsertRowid);
      return { sent: true };
    } catch (error) {
      db.prepare("UPDATE email_logs SET status='failed', error=? WHERE id=?").run(String(error.message).slice(0, 500), reserve.lastInsertRowid);
      return { sent: false, reason: 'Email delivery failed' };
    }
  }

  return { configured, adminEmail: smtpConfig.adminEmail || '', send, sendOnce };
}

module.exports = { createEmailService };
