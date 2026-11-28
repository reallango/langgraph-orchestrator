const loginForm = document.getElementById('login');
const setupForm = document.getElementById('setup');
const loginError = document.getElementById('error');
const setupError = document.getElementById('setup-error');

fetch('/api/state').then(r => r.json()).then(s => {
  if (s.user) loginForm.querySelector('input[name="user"]').value = s.user;
  if (s.setup) {
    loginForm.hidden = true;
    setupForm.hidden = false;
    setupForm.querySelector('input[name="code"]').focus();
  } else {
    loginForm.querySelector('input[name="password"]').focus();
  }
}).catch(() => {});

loginForm.addEventListener('submit', async e => {
  e.preventDefault();
  loginError.textContent = '';
  const data = new FormData(loginForm);
  try {
    const r = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: data.get('user'), password: data.get('password') }),
    });
    if (r.ok) { location.href = '/'; return; }
    loginError.textContent = (await r.json().catch(() => ({}))).error || `Sign-in failed (${r.status})`;
  } catch {
    loginError.textContent = 'local-coder is not reachable.';
  }
});

setupForm.addEventListener('submit', async e => {
  e.preventDefault();
  setupError.textContent = '';
  const data = new FormData(setupForm);
  if (data.get('password') !== data.get('password2')) {
    setupError.textContent = 'The passwords do not match.';
    return;
  }
  try {
    const r = await fetch('/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: data.get('code'), password: data.get('password') }),
    });
    if (r.ok) { location.href = '/'; return; }
    setupError.textContent = (await r.json().catch(() => ({}))).error || `Setup failed (${r.status})`;
  } catch {
    setupError.textContent = 'local-coder is not reachable.';
  }
});
