// local-coder web UI. All server output is inserted with textContent, never as HTML.
const $ = s => document.querySelector(s);
const view = $('#view');

const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
};

const state = {
  me: null, tasks: [], cursor: 0, selected: null, stepsCursor: 0, stepsLoaded: false,
  route: 'tasks', filter: 'active', search: '', tasksBuilt: false, firstLoad: true,
  editingCredential: null, editingProfile: null, newToken: null,
};

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = state.me?.csrf || '';
  const r = await fetch(path, { ...opts, headers, credentials: 'same-origin' });
  if (r.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}

const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
  } catch { /* clipboard permission denied; fall through */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  document.body.append(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* the code is still visible for manual copy */ }
  ta.remove();
}
const parseTs = t => { const v = Date.parse(t || ''); return Number.isFinite(v) ? v : NaN; };
function ago(t) {
  const v = parseTs(t);
  if (!Number.isFinite(v)) return '';
  const s = Math.max(0, Math.round((Date.now() - v) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const clock = t => {
  const v = parseTs(t);
  return Number.isFinite(v) ? new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
};
const pill = s => el('span', { class: `pill s-${String(s).replace(/\s+/g, '-')}`, text: s });
const active = s => s === 'queued' || s === 'running';

function toast(a) {
  const kind = a.what === 'pr' || a.status === 'passed' ? 'ok'
    : ['error', 'failed', 'cancelled'].includes(a.status) ? 'bad' : 'warn';
  const t = el('div', { class: `toast ${kind}`, onclick: () => t.remove() },
    el('strong', { text: a.id }),
    el('div', { class: 'small muted', text: String(a.text || '').replace(/^\S+\s/, '') }));
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 20_000);
}

// ---------- tasks ----------
function buildTasksPage() {
  const listPane = el('aside', { class: 'list-pane' },
    el('div', { class: 'filters', role: 'tablist' },
      el('button', { 'data-filter': 'active', class: state.filter === 'active' ? 'on' : '', text: 'Active' }),
      el('button', { 'data-filter': 'recent', class: state.filter === 'recent' ? 'on' : '', text: 'Recent' }),
      el('button', { 'data-filter': 'all', class: state.filter === 'all' ? 'on' : '', text: 'All' })),
    el('input', { id: 'search', type: 'search', placeholder: 'Filter by title, repo, branch, status', value: state.search }),
    el('ul', { id: 'list', class: 'list' }));
  const detail = el('section', { class: 'detail-pane', id: 'detail' }, el('div', { class: 'empty', text: 'Pick a task on the left.' }));
  view.replaceChildren(el('div', { class: 'layout' }, listPane, detail));
  listPane.querySelectorAll('.filters button').forEach(b => {
    b.addEventListener('click', () => {
      state.filter = b.dataset.filter;
      listPane.querySelectorAll('.filters button').forEach(x => x.classList.toggle('on', x === b));
      renderTaskList();
    });
  });
  $('#search').addEventListener('input', e => { state.search = e.target.value; renderTaskList(); });
}

function visibleTasks() {
  const day = Date.now() - 86_400_000;
  const s = state.search.toLowerCase();
  return state.tasks.filter(v => {
    if (state.filter === 'active' && !active(v.status)) return false;
    if (state.filter === 'recent' && !(active(v.status) || (parseTs(v.finished_at || v.created_at) || 0) > day)) return false;
    if (!s) return true;
    return [v.title, v.repo, v.base_branch, v.status, v.id, v.machine_name, v.model].join(' ').toLowerCase().includes(s);
  });
}

function renderTaskList() {
  const list = $('#list');
  if (!list) return;
  const items = visibleTasks();
  list.replaceChildren(...items.map(v => el('li', {
    class: v.id === state.selected ? 'sel' : '',
    onclick: () => { location.hash = `#/tasks/${v.id}`; },
  },
  el('div', { class: 't', title: v.title, text: v.title }),
  el('div', { class: 'meta' },
    pill(v.status),
    el('span', { text: `${v.repo} @ ${v.base_branch}` }),
    v.machine_name ? el('span', { text: `${v.machine_name}/${v.model || '?'}` }) : null,
    v.pr_url ? el('a', { href: v.pr_url, target: '_blank', rel: 'noopener noreferrer', onclick: e => e.stopPropagation(), text: 'PR' }) : null,
    el('span', { text: ago(v.finished_at || v.started_at || v.created_at) })),
  v.latest_step ? el('div', { class: 'step', text: v.latest_step }) : null)));
  if (!items.length) list.append(el('li', { class: 'empty', text: state.filter === 'active' ? 'Nothing running right now.' : 'No tasks.' }));
}

function renderTaskHead() {
  const pane = $('#detail');
  if (!pane) return;
  const v = state.tasks.find(x => x.id === state.selected);
  if (!v) { pane.replaceChildren(el('div', { class: 'empty', text: 'Pick a task on the left.' })); return; }
  const head = el('div', { class: 'd-head' },
    el('h1', {}, el('button', { class: 'back ghost', onclick: () => { location.hash = '#/tasks'; }, text: '←' }), v.title, pill(v.status)),
    el('div', { class: 'meta' },
      el('span', {}, el('code', { text: `${v.repo} @ ${v.base_branch}` })),
      v.machine_name ? el('span', { text: `${v.machine_name}/${v.model || '?'}` }) : null,
      v.pr_url ? el('a', { href: v.pr_url, target: '_blank', rel: 'noopener noreferrer', text: 'pull request' }) : null,
      el('span', { text: `created ${ago(v.created_at)}` }),
      v.started_at ? el('span', { text: `started ${ago(v.started_at)}` }) : null,
      v.finished_at ? el('span', { text: `finished ${ago(v.finished_at)}` }) : null,
      el('span', { text: `token: ${v.token_name}` })),
    el('div', { class: 'd-tools' },
      el('code', { class: 'small muted', text: v.id }),
      v.reason ? el('span', { class: 'error', text: v.reason }) : null,
      active(v.status) ? el('button', { class: 'danger', text: 'Cancel', onclick: async () => {
        try { await api(`/api/tasks/${v.id}/cancel`, { method: 'POST' }); await refreshTasks(); } catch (e) { toast({ id: v.id, status: 'error', text: `cancel failed: ${e.message}` }); }
      } }) : null));
  const steps = pane.querySelector('.steps');
  if (steps) { pane.querySelector('.d-head').replaceWith(head); return; }
  pane.replaceChildren(head, el('div', { class: 'steps' }, el('div', { class: 'empty', text: 'Loading steps…' })));
}

function selectTask(id) {
  if (state.selected === id && state.stepsLoaded) return;
  state.selected = id || null;
  state.stepsCursor = 0;
  state.stepsLoaded = false;
  $('#detail')?.replaceChildren();
  renderTaskList();
  renderTaskHead();
  if (state.selected) loadSteps(true).catch(() => {});
}

function stepNode(row) {
  const text = String(row.text || '');
  const first = text.split('\n')[0];
  const cls = ['ev', `k-${row.kind || 'event'}`];
  return el('details', { class: cls.join(' ') },
    el('summary', {}, el('span', { class: 'time', text: clock(row.t) }), el('span', { class: 'title', text: first })),
    text.includes('\n') ? el('pre', { text }) : null);
}

function appendSteps(rows) {
  const steps = $('#detail .steps');
  if (!steps) return;
  const atBottom = steps.scrollHeight - steps.scrollTop - steps.clientHeight < 80;
  steps.querySelector('.empty')?.remove();
  for (const row of rows) steps.append(stepNode(row));
  if (atBottom) steps.scrollTop = steps.scrollHeight;
}

async function loadSteps(initial) {
  const id = state.selected;
  if (!id) return;
  const qs = initial ? 'limit=400' : `since=${state.stepsCursor}&limit=500`;
  const r = await api(`/api/tasks/${id}/steps?format=json&${qs}`);
  if (state.selected !== id) return;
  if (initial) { state.stepsCursor = 0; $('#detail .steps')?.replaceChildren(); }
  state.stepsCursor = r.cursor;
  state.stepsLoaded = true;
  appendSteps(r.items);
  if (initial && !r.items.length) $('#detail .steps')?.append(el('div', { class: 'empty', text: 'No steps yet.' }));
}

async function refreshTasks() {
  const r = await api(`/api/tasks?since=${state.cursor}`);
  state.tasks = r.items;
  if (!state.firstLoad) for (const a of r.alerts) toast(a);
  state.firstLoad = false;
  state.cursor = r.cursor;
  renderTaskList();
  renderTaskHead();
  const running = state.tasks.filter(t => t.status === 'running').length;
  const queued = state.tasks.filter(t => t.status === 'queued').length;
  $('#poll-state').textContent = `${running} running, ${queued} queued`;
}

// ---------- start dialog ----------
async function fillTaskSelects() {
  const [tokens, creds] = await Promise.all([api('/api/tokens'), api('/api/credentials')]);
  const tokenSel = $('#task-token');
  tokenSel.replaceChildren(el('option', { value: '', text: 'admin (own credentials)' }),
    ...tokens.items.filter(t => !t.revoked).map(t => el('option', { value: t.id, text: t.name })));
  const credSel = $('#task-credential');
  credSel.replaceChildren(el('option', { value: '', text: 'auto (from token, or any matching)' }),
    ...creds.items.map(c => el('option', { value: c.id, text: `${c.name} (${c.kind})` })));
}

function setupStart() {
  const dlg = $('#start-dialog');
  const form = $('#start-form');
  $('#start-btn').addEventListener('click', async () => {
    $('#start-error').textContent = '';
    await fillTaskSelects().catch(() => {});
    dlg.showModal();
  });
  $('#start-cancel').addEventListener('click', () => dlg.close());
  $('#repos-btn').addEventListener('click', async () => {
    try {
      const cred = $('#task-credential').value;
      const r = await api(`/api/repos?credential_id=${encodeURIComponent(cred)}`);
      $('#repo-list').replaceChildren(...r.items.map(repo => el('option', { value: repo })));
      if (!r.items.length) $('#start-error').textContent = 'No repositories found for that credential.';
    } catch (e) { $('#start-error').textContent = e.message; }
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    $('#start-error').textContent = '';
    const data = Object.fromEntries(new FormData(form));
    const lines = s => String(s || '').split('\n').map(x => x.trim()).filter(Boolean);
    const body = {
      repo: data.repo, branch: data.branch || undefined, title: data.title || undefined, brief: data.brief,
      checks: lines(data.checks), setup: lines(data.setup), files: lines(data.files),
      token_id: data.token_id || undefined, credential_id: data.credential_id || undefined,
    };
    try {
      const r = await api('/api/tasks', json('POST', body));
      form.title.value = ''; form.brief.value = ''; form.checks.value = ''; form.setup.value = ''; form.files.value = '';
      dlg.close();
      await refreshTasks();
      location.hash = `#/tasks/${r.id}`;
    } catch (err) { $('#start-error').textContent = err.message; }
  });
}

// ---------- machines ----------
function pageHeader(title, subtitle) {
  return el('div', {}, el('h1', { text: title }), subtitle ? el('div', { class: 'hint', text: subtitle }) : null);
}

function editMachineDialog(machine) {
  let dlg;
  const form = el('form', {},
    el('h2', { text: `Edit ${machine.name}` }),
    el('label', { class: 'field' }, 'Name', el('input', { name: 'name', value: machine.name, required: true })),
    el('label', { class: 'field' }, 'Ollama base URL', el('input', { name: 'base_url', value: machine.base_url, required: true })),
    el('div', { class: 'row-end' },
      el('button', { type: 'button', text: 'Cancel', onclick: () => dlg.close() }),
      el('button', { class: 'primary', text: 'Save' })));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    try {
      await api(`/api/machines/${machine.id}`, json('PATCH', { name: data.name, base_url: data.base_url }));
      dlg.close();
      await render();
    } catch (err) { toast({ id: machine.name, status: 'error', text: err.message }); }
  });
  dlg = el('dialog', {}, form);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

async function pageMachines() {
  const { items } = await api('/api/machines');
  const addForm = el('form', { class: 'card' },
    el('h2', { text: 'Add a machine' }),
    el('div', { class: 'row' },
      el('label', { class: 'grow' }, 'Name', el('input', { name: 'name', placeholder: 'gamebed' })),
      el('label', { class: 'grow' }, 'Ollama base URL', el('input', { name: 'base_url', placeholder: 'http://192.168.1.131:11434' })),
      el('button', { class: 'primary', text: 'Add' })));
  addForm.addEventListener('submit', async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(addForm));
    try { await api('/api/machines', json('POST', data)); await render(); } catch (err) { toast({ id: 'machines', status: 'error', text: err.message }); }
  });

  const rows = await Promise.all(items.map(async m => {
    let models = [];
    try { models = (await api(`/api/machines/${m.id}/models`)).models; } catch { /* machine down */ }
    const options = [...new Set([...(m.model ? [m.model] : []), ...models])];
    const select = el('select', { onchange: async e => {
      try {
        await api(`/api/machines/${m.id}`, json('PATCH', { model: e.target.value }));
        toast({ id: m.name, status: 'running', text: `model saved; creating the variant in the background` });
        setTimeout(() => render().catch(() => {}), 1500);
      } catch (err) { toast({ id: m.name, status: 'error', text: err.message }); }
    } }, el('option', { value: '', text: '(none)' }), ...options.map(x => el('option', { value: x, text: x, selected: x === m.model })));
    return el('tr', { 'data-machine': String(m.id) },
      el('td', {}, el('div', {}, el('span', { class: `dot ${m.healthy ? 'ok' : 'bad'}`, 'data-health': '' }), ' ', m.name),
        el('div', { class: 'hint mono', text: m.base_url }),
        m.last_error ? el('div', { class: 'hint error', 'data-last-error': '', text: m.last_error }) : el('div', { class: 'hint error', 'data-last-error': '', hidden: true })),
      el('td', {}, el('label', {}, el('input', { type: 'checkbox', checked: m.enabled, onchange: async e => {
        try { await api(`/api/machines/${m.id}`, json('PATCH', { enabled: e.target.checked })); } catch (err) { toast({ id: m.name, status: 'error', text: err.message }); }
      } }), ' enabled')),
      el('td', {}, select),
      el('td', { class: 'mono small', 'data-variant': '', text: m.variant || '(none)' }),
      el('td', { class: 'small', 'data-current': '', text: m.current_task ? `${m.current_task.title} (${m.current_task.id})` : '-' }),
      el('td', {}, el('div', { class: 'row-end' },
        el('button', { text: 'Edit', onclick: () => editMachineDialog(m) }),
        el('button', { text: 'Refresh', onclick: async () => {
          try { await api(`/api/machines/${m.id}/refresh`, { method: 'POST' }); await render(); } catch (err) { toast({ id: m.name, status: 'error', text: err.message }); }
        } }),
        el('button', { class: 'danger', text: 'Delete', onclick: async () => {
          if (!confirm(`Delete ${m.name}?`)) return;
          try { await api(`/api/machines/${m.id}`, { method: 'DELETE' }); await render(); } catch (err) { toast({ id: m.name, status: 'error', text: err.message }); }
        } }))));
  }));

  const table = el('table', { class: 'table' },
    el('thead', {}, el('tr', {}, ...['Machine', 'Enabled', 'Model', 'Variant', 'Current task', ''].map(h => el('th', { text: h })))),
    el('tbody', {}, ...rows));
  view.replaceChildren(el('div', { class: 'page' },
    pageHeader('Machines', 'One task per machine. A machine is used only when it is enabled, healthy and has a model + variant.'),
    addForm,
    el('div', { class: 'card' }, items.length ? table : el('div', { class: 'empty', text: 'No machines yet.' }))));
}

// ---------- tokens ----------
function credentialChecks(credentials, selected) {
  return el('div', { class: 'chips' }, ...credentials.map(c => el('label', { class: 'chip' },
    el('input', { type: 'checkbox', value: c.id, checked: selected.includes(c.id) }), ` ${c.name} (${c.kind})`)));
}

function checkedValues(container) {
  return [...container.querySelectorAll('input[type="checkbox"]')].filter(i => i.checked).map(i => i.value);
}

async function pageTokens() {
  const [{ items }, { items: credentials }] = await Promise.all([api('/api/tokens'), api('/api/credentials')]);
  const secretBox = state.newToken ? el('div', { class: 'card secret' },
    el('div', { class: 'grow' }, el('div', { text: `Token for ${state.newToken.name} (shown once):` }), el('code', { text: state.newToken.token })),
    el('button', { text: 'Copy', onclick: () => { copyText(state.newToken.token); } }),
    el('button', { class: 'ghost', text: 'Dismiss', onclick: () => { state.newToken = null; render(); } })) : null;
  const createForm = el('form', { class: 'card' },
    el('h2', { text: 'Create an AI token' }),
    el('div', { class: 'row' },
      el('label', { class: 'grow' }, 'Name', el('input', { name: 'name', placeholder: 'claude-code' })),
      el('button', { class: 'primary', text: 'Create' })),
    el('div', { class: 'field' }, 'Credentials this token may use', credentialChecks(credentials, [])),
    el('p', { class: 'hint', text: 'The token is shown once. Store it in the MCP client, not in this repository.' }));
  createForm.addEventListener('submit', async e => {
    e.preventDefault();
    const name = createForm.querySelector('input[name="name"]').value;
    const credential_ids = checkedValues(createForm.querySelector('.chips'));
    try {
      const r = await api('/api/tokens', json('POST', { name, credential_ids }));
      state.newToken = { name: r.name, token: r.token };
      await render();
    } catch (err) { toast({ id: 'tokens', status: 'error', text: err.message }); }
  });

  const rows = items.map(t => {
    const checks = credentialChecks(credentials, t.credential_ids);
    return el('tr', {},
      el('td', {}, el('div', {}, t.name, t.revoked ? ' (revoked)' : ''),
        el('div', { class: 'hint mono', text: `${t.prefix}… (${t.id})` })),
      el('td', { class: 'small' }, el('div', { text: `created ${ago(t.created)}` }), el('div', { text: t.last_used ? `used ${ago(t.last_used)}` : 'never used' })),
      el('td', {}, checks),
      el('td', {}, el('div', { class: 'row-end' },
        el('button', { text: 'Save credentials', onclick: async () => {
          try { await api(`/api/tokens/${t.id}/credentials`, json('PUT', { credential_ids: checkedValues(checks) })); toast({ id: t.name, status: 'passed', text: 'credentials saved' }); } catch (err) { toast({ id: t.name, status: 'error', text: err.message }); }
        } }),
        t.revoked ? null : el('button', { class: 'danger', text: 'Revoke', onclick: async () => {
          try { await api(`/api/tokens/${t.id}/revoke`, { method: 'POST' }); await render(); } catch (err) { toast({ id: t.name, status: 'error', text: err.message }); }
        } }),
        el('button', { class: 'danger', text: 'Delete', onclick: async () => {
          if (!confirm(`Delete token ${t.name}?`)) return;
          try { await api(`/api/tokens/${t.id}`, { method: 'DELETE' }); await render(); } catch (err) { toast({ id: t.name, status: 'error', text: err.message }); }
        } }))));
  });

  const table = el('table', { class: 'table' },
    el('thead', {}, el('tr', {}, ...['Token', 'Used', 'Credentials', ''].map(h => el('th', { text: h })))),
    el('tbody', {}, ...rows));
  view.replaceChildren(el('div', { class: 'page' },
    pageHeader('AI tokens', 'Bearer tokens for MCP clients. Only their SHA-256 is stored.'),
    createForm,
    secretBox,
    el('div', { class: 'card' }, items.length ? table : el('div', { class: 'empty', text: 'No tokens yet.' }))));
}

// ---------- credentials ----------
async function pageCredentials() {
  const { items } = await api('/api/credentials');
  const editing = items.find(c => c.id === state.editingCredential) || null;
  
  const found = el('div', { class: 'field' });
  
  const scan = async () => {
    const secret = form.elements.secret.value.trim();
    const kind = form.elements.kind.value;
    const org = form.elements.org.value.trim();
    
    let body;
    if (secret) {
      body = { kind, secret, org };
    } else if (editing) {
      body = { credential_id: editing.id, org };
    } else {
      toast({ id: 'credentials', status: 'error', text: 'Enter the token first' });
      return;
    }
    
    found.replaceChildren(el('span', { class: 'hint', text: 'scanning…' }));
    
    try {
      const r = await api('/api/credentials/scan', json('POST', body));
      
      if (!r.suggestions || !r.suggestions.length) {
        found.replaceChildren(el('span', { class: 'hint', text: `Nothing found for ${r.account}.` }));
        return;
      }
      
      const currentScopes = form.elements.scopes.value.split('\n').map(x => x.trim()).filter(Boolean);
      
      found.replaceChildren(
        el('div', { class: 'hint', text: `The token reaches these for ${r.account}. Tick the scopes to use:` }),
        ...r.suggestions.map(s => {
          const box = el('input', { type: 'checkbox' });
          if (currentScopes.includes(s.pattern)) {
            box.checked = true;
          }
          
          box.addEventListener('change', () => {
            const lines = form.elements.scopes.value.split('\n').map(x => x.trim()).filter(Boolean);
            if (box.checked && !lines.includes(s.pattern)) {
              lines.push(s.pattern);
            } else if (!box.checked) {
              const i = lines.indexOf(s.pattern);
              if (i !== -1) lines.splice(i, 1);
            }
            form.elements.scopes.value = lines.join('\n');
          });
          
          return el('label', { class: 'check' }, box, ' ', s.label, s.label === s.pattern ? '' : ` (${s.pattern})`);
        })
      );
    } catch (err) {
      found.replaceChildren(el('span', { class: 'hint error', text: err.message }));
    }
  };
  
  const form = el('form', { class: 'card' },
    el('h2', { text: editing ? `Edit ${editing.name}` : 'Add a repository credential' }),
    el('div', { class: 'row' },
      el('label', { class: 'grow' }, 'Name', el('input', { name: 'name', value: editing?.name || '' })),
      el('label', { class: 'grow' }, 'Kind', el('select', { name: 'kind' },
        el('option', { value: 'github', text: 'GitHub', selected: editing?.kind !== 'azure' }),
        el('option', { value: 'azure', text: 'Azure DevOps', selected: editing?.kind === 'azure' }))),
      el('label', { class: 'grow' }, editing ? 'New token (blank keeps the old one)' : 'Token',
        el('input', { name: 'secret', type: 'password', autocomplete: 'off', placeholder: editing ? 'leave blank to keep' : 'PAT' }))),
    el('label', { class: 'field' }, 'Scopes (one per line)',
      el('textarea', { name: 'scopes', rows: '3', text: editing ? editing.scopes.join('\n') : '' })),
    el('p', { class: 'hint', text: 'Example: my-github-user/* or my-github-user/my-repo (GitHub); my-org/*, my-org/my-project/* or my-org/my-project/my-repo (Azure DevOps). Use your real owner or organization name, or paste the token and click Scan token.' }),
    el('div', { class: 'row' },
      el('label', { class: 'grow' }, 'Azure DevOps organization (for scanning)', el('input', { name: 'org', placeholder: 'only for Azure DevOps', value: '' })),
      el('button', { type: 'button', text: 'Scan token', onclick: scan })),
    found,
    el('div', { class: 'row-end' },
      editing ? el('button', { type: 'button', class: 'ghost', text: 'Cancel', onclick: () => { state.editingCredential = null; render(); } }) : null,
      el('button', { class: 'primary', text: editing ? 'Save' : 'Add' })));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const body = { name: data.name, kind: data.kind, scopes: String(data.scopes || '').split('\n').map(s => s.trim()).filter(Boolean) };
    if (data.secret) body.secret = data.secret;
    try {
      if (editing) await api(`/api/credentials/${editing.id}`, json('PATCH', body));
      else await api('/api/credentials', json('POST', body));
      state.editingCredential = null;
      await render();
    } catch (err) { toast({ id: 'credentials', status: 'error', text: err.message }); }
  });

  const rows = items.map(c => {
    const result = el('span', { class: 'hint' });
    return el('tr', {},
      el('td', {}, c.name, el('div', { class: 'hint', text: c.kind })),
      el('td', {}, el('div', { class: 'chips' }, ...c.scopes.map(s => el('span', { class: 'chip', text: s })))),
      el('td', { class: 'small', text: `added ${ago(c.created)}` }),
      el('td', {}, el('div', { class: 'row-end' },
        el('button', { text: 'Test', onclick: async () => {
          result.textContent = 'testing…';
          try { const r = await api(`/api/credentials/${c.id}/test`, { method: 'POST' }); result.textContent = r.ok ? r.detail : `failed: ${r.error}`; result.className = r.ok ? 'hint ok' : 'hint error'; }
          catch (err) { result.textContent = err.message; result.className = 'hint error'; }
        } }),
        el('button', { text: 'Edit', onclick: () => { state.editingCredential = c.id; render(); } }),
        el('button', { class: 'danger', text: 'Delete', onclick: async () => {
          if (!confirm(`Delete credential ${c.name}?`)) return;
          try { await api(`/api/credentials/${c.id}`, { method: 'DELETE' }); await render(); } catch (err) { toast({ id: c.name, status: 'error', text: err.message }); }
        } }),
        result)));
  });
  const table = el('table', { class: 'table' },
    el('thead', {}, el('tr', {}, ...['Credential', 'Scopes', 'Added', ''].map(h => el('th', { text: h })))),
    el('tbody', {}, ...rows));
  view.replaceChildren(el('div', { class: 'page' },
    pageHeader('Repository credentials', 'Personal access tokens are encrypted with MASTER_KEY and never returned to the browser.'),
    form,
    el('div', { class: 'card' }, items.length ? table : el('div', { class: 'empty', text: 'No credentials yet.' }))));
}

// ---------- profiles ----------
async function pageProfiles() {
  const { items } = await api('/api/profiles');
  const editing = items.find(p => p.id === state.editingProfile) || null;
  const form = el('form', { class: 'card' },
    el('h2', { text: editing ? `Edit ${editing.pattern}` : 'Add a repository profile' }),
    el('div', { class: 'row' },
      el('label', { class: 'grow' }, 'Repository pattern', el('input', { name: 'pattern', placeholder: 'my-github-user/*', value: editing?.pattern || '' })),
      el('label', { class: 'grow' }, 'Default base branch', el('input', { name: 'base_branch', placeholder: 'main', value: editing?.base_branch || 'main' }))),
    el('label', { class: 'field' }, 'Setup commands (one per line)', el('textarea', { name: 'setup', rows: '2', text: editing ? editing.setup.join('\n') : '' })),
    el('label', { class: 'field' }, 'Check commands (one per line)', el('textarea', { name: 'checks', rows: '3', text: editing ? editing.checks.join('\n') : '' })),
    el('div', { class: 'row-end' },
      editing ? el('button', { type: 'button', class: 'ghost', text: 'Cancel', onclick: () => { state.editingProfile = null; render(); } }) : null,
      el('button', { class: 'primary', text: editing ? 'Save' : 'Add' })));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const lines = s => String(s || '').split('\n').map(x => x.trim()).filter(Boolean);
    const body = { pattern: data.pattern, base_branch: data.base_branch, setup: lines(data.setup), checks: lines(data.checks) };
    try {
      if (editing) await api(`/api/profiles/${editing.id}`, json('PATCH', body));
      else await api('/api/profiles', json('POST', body));
      state.editingProfile = null;
      await render();
    } catch (err) { toast({ id: 'profiles', status: 'error', text: err.message }); }
  });

  const rows = items.map(p => el('tr', {},
    el('td', { class: 'mono', text: p.pattern }),
    el('td', { class: 'mono', text: p.base_branch }),
    el('td', {}, el('div', { class: 'chips' }, ...p.setup.map(s => el('span', { class: 'chip', text: s })))),
    el('td', {}, el('div', { class: 'chips' }, ...p.checks.map(s => el('span', { class: 'chip', text: s })))),
    el('td', {}, el('div', { class: 'row-end' },
      el('button', { text: 'Edit', onclick: () => { state.editingProfile = p.id; render(); } }),
      el('button', { class: 'danger', text: 'Delete', onclick: async () => {
        if (!confirm(`Delete profile ${p.pattern}?`)) return;
        try { await api(`/api/profiles/${p.id}`, { method: 'DELETE' }); await render(); } catch (err) { toast({ id: p.pattern, status: 'error', text: err.message }); }
      } })))));
  const table = el('table', { class: 'table' },
    el('thead', {}, el('tr', {}, ...['Pattern', 'Base branch', 'Setup', 'Checks', ''].map(h => el('th', { text: h })))),
    el('tbody', {}, ...rows));
  view.replaceChildren(el('div', { class: 'page' },
    pageHeader('Repository profiles', 'Defaults applied to tasks when they do not give their own branch, setup or check commands. The most specific pattern wins.'),
    form,
    el('div', { class: 'card' }, items.length ? table : el('div', { class: 'empty', text: 'No profiles yet.' }))));
}

// ---------- settings ----------
async function pageSettings() {
  const { defaults, values } = await api('/api/settings');
  const form = el('form', { class: 'card' }, el('h2', { text: 'Task defaults' }));
  for (const [key, def] of Object.entries(defaults)) {
    const value = values[key];
    const input = typeof def === 'boolean'
      ? el('input', { type: 'checkbox', name: key, checked: !!value })
      : typeof def === 'string'
        ? el('input', { name: key, type: 'text', value: String(value) })
        : el('input', { name: key, type: 'number', min: '0', step: '1', value: String(value) });
    form.append(el('label', { class: 'field' }, key.replace(/_/g, ' '), input));
  }
  form.append(el('p', { class: 'hint', text: 'Changing num_ctx recreates the model variants on every machine at the next health poll.' }));
  form.append(el('div', { class: 'row-end' }, el('button', { class: 'primary', text: 'Save settings' })));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const body = {};
    for (const [key, def] of Object.entries(defaults)) {
      const input = form.querySelector(`[name="${key}"]`);
      body[key] = typeof def === 'boolean' ? input.checked
        : typeof def === 'string' ? input.value : Number(input.value);
    }
    try { await api('/api/settings', json('PUT', body)); toast({ id: 'settings', status: 'passed', text: 'settings saved' }); await render(); }
    catch (err) { toast({ id: 'settings', status: 'error', text: err.message }); }
  });
  view.replaceChildren(el('div', { class: 'page' }, pageHeader('Settings', 'These defaults apply to new tasks and to running engines.'), form));
}

// ---------- routing ----------
async function render() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [name, id] = raw.split('/');
  const route = name || 'tasks';
  state.route = route;
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.dataset.route === route));
  if (route === 'tasks') {
    if (!state.tasksBuilt) { buildTasksPage(); state.tasksBuilt = true; }
    await refreshTasks();
    if (id) { if (id !== state.selected) selectTask(id); else renderTaskHead(); }
    else { state.selected = null; state.stepsLoaded = false; renderTaskList(); renderTaskHead(); }
    return;
  }
  state.tasksBuilt = false;
  if (route === 'machines') return pageMachines();
  if (route === 'tokens') return pageTokens();
  if (route === 'credentials') return pageCredentials();
  if (route === 'profiles') return pageProfiles();
  if (route === 'settings') return pageSettings();
  view.replaceChildren(el('div', { class: 'page' }, el('div', { class: 'empty', text: 'Unknown page.' })));
}

async function boot() {
  state.me = await api('/api/me');
  $('#logout-btn').addEventListener('click', async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* ignore */ }
    location.href = '/login';
  });
  setupStart();
  window.addEventListener('hashchange', () => render().catch(e => toast({ id: 'ui', status: 'error', text: e.message })));
  setInterval(() => {
    if (state.route !== 'tasks') return;
    refreshTasks().catch(() => {});
    if (state.selected) loadSteps(false).catch(() => {});
  }, 4000);
  setInterval(async () => {
    if (state.route !== 'machines') return;
    try {
      const { items } = await api('/api/machines');
      for (const m of items) {
        const row = document.querySelector(`tr[data-machine="${m.id}"]`);
        if (!row) continue;
        row.querySelector('[data-health]')?.setAttribute('class', `dot ${m.healthy ? 'ok' : 'bad'}`);
        const err = row.querySelector('[data-last-error]');
        if (err) { err.textContent = m.last_error || ''; err.hidden = !m.last_error; }
        const variant = row.querySelector('[data-variant]');
        if (variant) variant.textContent = m.variant || '(none)';
        const current = row.querySelector('[data-current]');
        if (current) current.textContent = m.current_task ? `${m.current_task.title} (${m.current_task.id})` : '-';
      }
    } catch { /* keep the page usable while the API is briefly down */ }
  }, 5000);
  setInterval(() => { if (state.route === 'tasks') renderTaskList(); }, 30_000);
  await render();
}

boot().catch(e => { view.replaceChildren(el('div', { class: 'page' }, el('div', { class: 'error', text: e.message }))); });
