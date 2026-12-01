let csrfToken = '';
const message = document.getElementById('download-message');
(async () => { try { csrfToken = (await (await fetch('/api/csrf', { credentials: 'same-origin' })).json()).token || ''; } catch { message.textContent = 'Could not start a secure session. Refresh and try again.'; } })();
document.getElementById('download-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.currentTarget.querySelector('button'); button.disabled = true; message.textContent = 'Verifying purchase…';
  try {
    const token = new URLSearchParams(location.search).get('token');
    if (!token) throw new Error('This private download link is incomplete.');
    const response = await fetch(`/api/downloads/${encodeURIComponent(token)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ email: event.currentTarget.elements.email.value }) });
    if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(result.error || 'Download is unavailable.'); }
    const disposition = response.headers.get('content-disposition') || ''; const match = disposition.match(/filename="?([^";]+)"?/i); const filename = match ? decodeURIComponent(match[1]) : 'vexilstore-download';
    const link = document.createElement('a'); link.href = URL.createObjectURL(await response.blob()); link.download = filename; link.click(); URL.revokeObjectURL(link.href); message.textContent = 'Your download has started.';
  } catch (error) { message.textContent = error.message; button.disabled = false; }
});
