let csrfToken = '';
async function loadToken() {
  const response = await fetch('/api/csrf', { credentials: 'same-origin' });
  const data = await response.json(); csrfToken = data.token || '';
}
document.getElementById('show-password').addEventListener('click', event => {
  const input = document.querySelector('[name="password"]');
  const visible = input.type === 'password'; input.type = visible ? 'text' : 'password';
  event.currentTarget.textContent = visible ? 'Hide' : 'Show';
  event.currentTarget.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
});
document.getElementById('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]'); const message = document.getElementById('login-message');
  button.disabled = true; button.querySelector('span').textContent = 'Signing in…'; message.textContent = '';
  try {
    if (!csrfToken) await loadToken();
    const values = new FormData(form);
    const response = await fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ email: values.get('email'), password: values.get('password'), remember: values.get('remember') === 'on' }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Unable to sign in');
    location.assign('/control-center/dashboard');
  } catch (error) { message.textContent = error.message; button.disabled = false; button.querySelector('span').textContent = 'Sign in'; }
});
loadToken().catch(() => { document.getElementById('login-message').textContent = 'Could not start a secure session. Refresh and try again.'; });
