const $ = (s) => document.querySelector(s);
const state = { code: null, expiresAt: null, status: null, busy: false };
const labels = { unpaired:'UNPAIRED', pairing:'PAIRING', paired:'PAIRED', reconnecting:'RECONNECTING', logged_out:'LOGGED OUT', failed:'FAILED' };
const say = (message, error = false) => {
  const toast = $('#toast'); toast.textContent = message; toast.classList.toggle('error', error); toast.classList.add('show');
  clearTimeout(say.timer); say.timer = setTimeout(() => toast.classList.remove('show'), 3600);
};
async function api(path, options = {}) {
  const response = await fetch(path, { credentials:'same-origin', ...options, headers:{ ...(options.body ? {'content-type':'application/json'} : {}), ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error?.summary || `Request failed (${response.status}).`), { code:data.error?.code, retryable:data.error?.retryable });
  return data;
}
function setBusy(busy) {
  state.busy = busy;
  document.querySelectorAll('button').forEach(button => { if (!button.id.includes('refresh') && button.id !== 'diagnostics-refresh') button.disabled = busy; });
}
function updatePairing(pairing) {
  state.status = pairing;
  const current = pairing.state || 'unpaired';
  const pill = $('#state-pill'); pill.textContent = labels[current] || current.toUpperCase(); pill.className = `state-pill ${current}`;
  const live = Boolean(pairing.liveIntegration);
  $('#pair-state-label').textContent = current === 'paired' ? (live ? 'WhatsApp session active' : 'Demo session active') : current.replaceAll('_',' ').replace(/^./, x => x.toUpperCase());
  $('#pair-title').textContent = ({unpaired:live?'No linked WhatsApp session':'No linked session', pairing:live?'WhatsApp pairing in progress':'Pairing demo in progress', paired:live?'WhatsApp session is paired':'Demo session is paired', reconnecting:live?'Reconnecting WhatsApp session':'Reconnecting demo session', logged_out:live?'WhatsApp session logged out':'Demo session logged out', failed:'Pairing needs attention'})[current] || 'Gateway status';
  $('#pair-copy').textContent = current === 'paired' ? (pairing.sessionHint || (live ? 'The live WhatsApp session is connected.' : 'Simulator only. This is not a WhatsApp connection.')) : current === 'pairing' ? (live ? 'Enter the displayed code in WhatsApp on the phone. The code is shown only in this local dashboard.' : 'Use the button below to finish the demo. No code is sent to or accepted by WhatsApp.') : current === 'reconnecting' ? (live ? 'The gateway is reconnecting with saved credentials.' : 'The simulator is exercising its reconnect path. No credentials are read or modified.') : current === 'logged_out' ? (live ? 'The WhatsApp session has ended. Start a fresh pairing when ready.' : 'The demo session has ended. Begin a new demo pairing when ready.') : current === 'failed' ? `The last attempt failed (${pairing.lastErrorCode || 'UNKNOWN'}). Check diagnostics, then retry.` : (live ? 'Link EMMA to a WhatsApp account with a phone number and pairing code.' : 'Start a demo flow to exercise pairing lifecycle behavior. This does not connect to WhatsApp.');
  $('#pair-beacon').className = `beacon ${current === 'paired' ? 'healthy' : ['failed','logged_out'].includes(current) ? 'error' : ''}`;
  $('#service-beacon').className = `beacon ${current === 'failed' ? 'error' : 'healthy'}`;
  $('#session-status').textContent = (labels[current] || current).replace(' · DEMO','');
  $('#session-updated').textContent = pairing.updatedAt ? new Date(pairing.updatedAt).toLocaleString() : '—';
  $('#detail-adapter').textContent = pairing.adapter || 'simulator';
  $('#detail-live').textContent = live ? 'Enabled' : 'Demo only';
  $('#detail-live').className = live ? '' : 'unavailable';
  $('#detail-updated').textContent = pairing.updatedAt ? new Date(pairing.updatedAt).toLocaleTimeString() : '—';
  $('#pair-start').hidden = !['unpaired','logged_out','failed'].includes(current);
  $('#phone-number-wrap').hidden = !live || !['unpaired','logged_out','failed'].includes(current);
  $('#pair-start').textContent = live ? 'Start live pairing →' : 'Start demo pairing →';
  $('#pair-reconnect').hidden = current !== 'paired';
  $('#pair-complete').hidden = live || current !== 'pairing' || !state.code;
  $('#pair-reset').hidden = current === 'unpaired';
  $('#sim-controls').hidden = live || current !== 'paired';
  $('#pair-code-wrap').hidden = current !== 'pairing' || !state.code;
  $('#pair-code').textContent = state.code || '';
  if (state.expiresAt) $('#pair-expiry').textContent = `expires ${new Date(state.expiresAt).toLocaleTimeString()}`;
  $('#gateway-status').textContent = (pairing.adapter || 'simulator').toUpperCase();
  $('#host-label').textContent = location.hostname || '127.0.0.1';
}
async function refreshStatus() {
  try {
    const [health, pairing] = await Promise.all([api('/api/health'), api('/api/pairing')]);
    $('#service-status').textContent = 'Healthy'; $('#gateway-sub').textContent = health.liveIntegration ? 'Live adapter verified' : 'Live adapter disabled';
    if (health.remoteBindWarning) $('#alert-stack').innerHTML = '<div class="alert">Remote bind is enabled. Do not expose this control plane publicly without authentication and TLS.</div>';
    state.code = pairing.pairing?.code || null;
    state.expiresAt = pairing.pairing?.expiresAt || null;
    updatePairing(pairing);
  } catch (error) { $('#service-status').textContent = 'Unavailable'; $('#service-beacon').className = 'beacon error'; }
}
async function refreshSettings() {
  try {
    const data = await api('/api/settings');
    const form = $('#settings-form');
    for (const key of ['provider','model','endpoint','requestTimeoutMs','maxRetries']) form.elements[key].value = data[key];
    form.elements.voiceEnabled.checked = Boolean(data.voiceEnabled);
    $('#model-status').textContent = data.provider.toUpperCase(); $('#model-sub').textContent = `${data.model} · settings only`;
  } catch (error) { say(error.message, true); }
}
async function refreshSecrets() {
  try {
    const { secrets } = await api('/api/env');
    $('#secret-list').replaceChildren();
    const select = $('#secret-name'); select.replaceChildren();
    for (const entry of secrets) {
      const row = document.createElement('div'); row.className = 'secret-row';
      const name = document.createElement('span'); name.textContent = entry.name;
      const status = document.createElement('span'); status.className = `secret-status ${entry.configured ? 'set' : ''}`; status.textContent = entry.configured ? '● CONFIGURED' : '○ NOT SET';
      row.append(name, status);
      if (entry.configured) {
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'text-button warn'; remove.textContent = 'Remove'; remove.setAttribute('aria-label', `Remove ${entry.name}`);
        remove.addEventListener('click', () => {
          if (!window.confirm(`Remove ${entry.name} from EMMA's local environment? A value supplied by the launching shell may return after restart.`)) return;
          withAction(async () => { await api(`/api/env/${encodeURIComponent(entry.name)}`, { method:'DELETE' }); await refreshSecrets(); say(`${entry.name} removed from EMMA's local environment.`); });
        });
        row.append(remove);
      }
      $('#secret-list').append(row);
      const option = document.createElement('option'); option.value = entry.name; option.textContent = entry.name; select.append(option);
    }
  } catch (error) { say(error.message, true); }
}
async function refreshDiagnostics() {
  try {
    const { events, audit } = await api('/api/diagnostics');
    const rows = [...events.map(x => ({ ...x, kind:'diagnostic' })), ...audit.map(x => ({ ...x, code:x.action, summary:`${x.action} · ${x.outcome}`, level:'info', kind:'audit' }))].sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 60);
    const list = $('#event-list'); list.replaceChildren();
    if (!rows.length) { const empty = document.createElement('div'); empty.className='empty-state'; empty.textContent='No events recorded yet.'; list.append(empty); }
    for (const item of rows) {
      const row = document.createElement('div'); row.className='event-row';
      const code = document.createElement('span'); code.className='event-code';
      const mark = document.createElement('i'); mark.className=`severity ${item.level === 'error' ? 'error' : item.level === 'warn' ? 'warn' : ''}`;
      code.append(mark, document.createTextNode(item.code || item.action || 'EVENT'));
      const summary = document.createElement('span'); summary.className='event-message'; summary.textContent=item.summary || item.action || 'Activity recorded.';
      const time = document.createElement('time'); time.className='event-time'; time.dateTime=item.createdAt; time.textContent=item.createdAt ? new Date(item.createdAt).toLocaleString() : '—';
      row.append(code,summary,time); list.append(row);
    }
    $('#event-count').textContent=`${rows.length} EVENTS`;
  } catch (error) { say(error.message, true); }
}
async function refreshAgentTasks() {
  try {
    const { tasks } = await api('/api/agent/tasks'); const list = $('#agent-task-list'); list.replaceChildren();
    if (!tasks.length) { const empty = document.createElement('div'); empty.className = 'empty-state'; empty.textContent = 'No tasks submitted yet.'; list.append(empty); return; }
    for (const task of tasks.slice(0, 20)) {
      const row = document.createElement('div'); row.className = 'agent-task-row';
      const main = document.createElement('div'); const title = document.createElement('strong'); title.textContent = task.goal; const meta = document.createElement('small'); meta.textContent = `${task.status.toUpperCase()} · ${new Date(task.updatedAt).toLocaleString()}`; main.append(title, meta); row.append(main);
      if (task.status === 'completed' && task.result) { const result = document.createElement('p'); result.textContent = task.result; row.append(result); }
      if (task.status === 'failed') { const error = document.createElement('p'); error.className = 'task-error'; error.textContent = task.errorCode || 'TASK_FAILED'; row.append(error); }
      if (task.status === 'waiting_for_approval') { const approval = document.createElement('button'); approval.className = 'button secondary'; approval.textContent = 'Approve plan'; approval.addEventListener('click', () => withAction(async () => { const detail = await api(`/api/agent/tasks/${task.id}`); await api(`/api/agent/tasks/${task.id}/approve`, { method:'POST', body:JSON.stringify({ planHash:detail.task.checkpoint.planHash}) }); say('Plan approved.'); await refreshAgentTasks(); })); row.append(approval); }
      list.append(row);
    }
  } catch (error) { say(error.message, true); }
}
async function withAction(fn) { if (state.busy) return; setBusy(true); try { await fn(); await Promise.all([refreshStatus(),refreshDiagnostics()]); } catch (error) { say(error.message, true); } finally { setBusy(false); } }
$('#pair-start').addEventListener('click', () => withAction(async () => { const phoneNumber = $('#phone-number')?.value.replace(/\D/g,'') || ''; const result=await api('/api/pairing/start',{method:'POST',body:JSON.stringify({phoneNumber})}); state.code=result.pairing.code; state.expiresAt=result.pairing.expiresAt; updatePairing(result); say(result.liveIntegration ? 'Pairing code created. Enter it in WhatsApp on the phone.' : 'Demo code created. It cannot pair a WhatsApp device.'); }));
$('#pair-complete').addEventListener('click', () => withAction(async () => { await api('/api/pairing/complete-demo',{method:'POST',body:JSON.stringify({code:state.code})}); state.code=null; state.expiresAt=null; say('Demo session marked paired.'); }));
$('#pair-reconnect').addEventListener('click', () => withAction(async () => { await api('/api/pairing/reconnect',{method:'POST',body:'{}'}); say('Reconnect requested.'); }));
$('#sim-disconnect').addEventListener('click', () => withAction(async () => { await api('/api/pairing/simulate-disconnect',{method:'POST',body:JSON.stringify({kind:'temporary'})}); say('Transient reconnect path completed.'); }));
$('#sim-logout').addEventListener('click', () => withAction(async () => { await api('/api/pairing/simulate-disconnect',{method:'POST',body:JSON.stringify({kind:'logout'})}); say('Demo session logged out.'); }));
$('#pair-reset').addEventListener('click', () => { if (!window.confirm('Reset the session? In live mode this logs out and unlinks the WhatsApp device.')) return; withAction(async () => { await api('/api/pairing',{method:'DELETE',body:JSON.stringify({confirm:'RESET SESSION'})}); state.code=null; state.expiresAt=null; say('Session reset.'); }); });
$('#settings-form').addEventListener('submit', event => { event.preventDefault(); withAction(async () => { const f=event.currentTarget; const payload={provider:f.elements.provider.value,model:f.elements.model.value.trim(),endpoint:f.elements.endpoint.value.trim(),requestTimeoutMs:Number(f.elements.requestTimeoutMs.value),maxRetries:Number(f.elements.maxRetries.value),voiceEnabled:f.elements.voiceEnabled.checked}; await api('/api/settings',{method:'PUT',body:JSON.stringify(payload)}); $('#settings-message').textContent='Saved locally.'; await refreshSettings(); say('Settings saved.'); }); });
$('#secret-form').addEventListener('submit', event => { event.preventDefault(); withAction(async () => { const f=event.currentTarget; await api(`/api/env/${encodeURIComponent(f.elements.name.value)}`,{method:'PUT',body:JSON.stringify({value:f.elements.value.value})}); f.elements.value.value=''; $('#secret-message').textContent='Saved. The value is not returned.'; await refreshSecrets(); say('Key stored locally.'); }); });
$('#refresh-button').addEventListener('click', () => Promise.all([refreshStatus(),refreshSettings(),refreshSecrets(),refreshDiagnostics()]));
$('#diagnostics-refresh').addEventListener('click', refreshDiagnostics);
$('#agent-form').addEventListener('submit', event => { event.preventDefault(); withAction(async () => { const form = event.currentTarget; const goal = form.elements.goal.value.trim(); await api('/api/agent/tasks', { method:'POST', body:JSON.stringify({ goal }) }); form.reset(); $('#agent-message').textContent = 'Task started.'; say('Agent task started.'); await refreshAgentTasks(); }); });
$('#agent-refresh').addEventListener('click', refreshAgentTasks);
$('#current-time').textContent=new Date().toLocaleDateString(undefined,{year:'numeric',month:'short',day:'2-digit'}).toUpperCase();
await Promise.all([refreshStatus(),refreshSettings(),refreshSecrets(),refreshDiagnostics(),refreshAgentTasks()]);
setInterval(refreshStatus,5000);
setInterval(refreshAgentTasks,3000);
