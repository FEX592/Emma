const $ = selector => document.querySelector(selector);
const state = { code: null, expiresAt: null, busy: false };
const labels = { unpaired: 'Not paired', pairing: 'Pairing', paired: 'Connected', reconnecting: 'Reconnecting', logged_out: 'Logged out', failed: 'Needs attention' };

function say(message, error = false) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.classList.add('show');
  clearTimeout(say.timer);
  say.timer = setTimeout(() => toast.classList.remove('show'), 3600);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error?.summary || `Request failed (${response.status}).`), { code: data.error?.code });
  return data;
}

function setBusy(busy) {
  state.busy = busy;
  document.querySelectorAll('form button, .action-row button').forEach(button => { button.disabled = busy; });
}

function updatePairing(pairing) {
  const current = pairing.state || 'unpaired';
  const pill = $('#state-pill');
  pill.textContent = labels[current] || current;
  pill.className = `state-pill ${current}`;
  $('#pair-state-label').textContent = labels[current] || current;
  $('#pair-title').textContent = ({
    unpaired: 'No linked session',
    pairing: 'Pairing in progress',
    paired: 'WhatsApp is connected',
    reconnecting: 'Reconnecting with saved credentials',
    logged_out: 'The session has ended',
    failed: 'Pairing needs attention'
  })[current] || 'Gateway status';
  $('#pair-copy').textContent = current === 'paired'
    ? (pairing.sessionHint || 'The live WhatsApp session is connected. Owners control which direct contacts and groups can receive replies.')
    : current === 'pairing' ? 'Enter the code in WhatsApp on your phone. Keep the code private.'
    : current === 'reconnecting' ? 'The gateway is reconnecting with saved credentials.'
    : current === 'logged_out' ? 'Start a new pairing when you are ready to link the device again.'
    : current === 'failed' ? `The last attempt failed (${pairing.lastErrorCode || 'unknown error'}). Review the activity log, then retry.`
    : 'Link the live WhatsApp device. No messages receive replies until you configure owner numbers below.';
  $('#pair-beacon').className = `beacon ${current === 'paired' ? 'healthy' : ['failed', 'logged_out'].includes(current) ? 'error' : ''}`;
  $('#service-beacon').className = 'beacon healthy';
  $('#service-status').textContent = 'Service online';
  $('#session-status').textContent = labels[current] || current;
  $('#session-updated').textContent = pairing.updatedAt ? `Updated ${new Date(pairing.updatedAt).toLocaleTimeString()}` : 'Live gateway';
  $('#detail-adapter').textContent = pairing.adapter || 'baileys';
  $('#detail-live').textContent = 'Enabled';
  $('#detail-updated').textContent = pairing.updatedAt ? new Date(pairing.updatedAt).toLocaleTimeString() : '—';
  $('#pair-start').hidden = !['unpaired', 'logged_out', 'failed'].includes(current);
  $('#phone-number-wrap').hidden = !['unpaired', 'logged_out', 'failed'].includes(current);
  $('#pair-reconnect').hidden = !['paired', 'reconnecting'].includes(current);
  $('#pair-reset').hidden = current === 'unpaired';
  $('#pair-code-wrap').hidden = current !== 'pairing' || !state.code;
  $('#pair-code').textContent = state.code || '';
  $('#pair-expiry').textContent = state.expiresAt ? `Expires ${new Date(state.expiresAt).toLocaleTimeString()}` : '';
  $('#connection-diagram').classList.toggle('connected', current === 'paired');
  $('#host-label').textContent = location.hostname || '127.0.0.1';
}

function setRemoteWarning(enabled) {
  const stack = $('#alert-stack');
  stack.replaceChildren();
  if (!enabled) return;
  const alert = document.createElement('div');
  alert.className = 'alert';
  alert.textContent = 'Remote binding is enabled. Do not expose this control plane without trusted authentication and TLS.';
  stack.append(alert);
}

async function refreshStatus() {
  try {
    const [health, pairing] = await Promise.all([api('/api/health'), api('/api/pairing')]);
    setRemoteWarning(health.remoteBindWarning);
    state.code = pairing.pairing?.code || null;
    state.expiresAt = pairing.pairing?.expiresAt || null;
    updatePairing(pairing);
  } catch {
    $('#service-status').textContent = 'Service unavailable';
    $('#service-beacon').className = 'beacon error';
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function refreshSessions() {
  const container = $('#sessions-container');
  const badge = $('#session-count-badge');
  if (!container) return;
  try {
    const data = await api('/api/whatsapp/sessions');
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    if (badge) badge.textContent = `${sessions.length} saved`;
    container.replaceChildren();

    if (!sessions.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No WhatsApp session credentials saved on disk. Click "Start pairing" above to connect your WhatsApp device.';
      container.append(empty);
      return;
    }

    for (const session of sessions) {
      const card = document.createElement('div');
      card.className = `session-card ${session.active ? 'is-active' : ''}`;

      const top = document.createElement('div');
      top.className = 'session-card-top';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'session-title-wrap';

      const title = document.createElement('h3');
      title.className = 'session-title';
      title.textContent = session.id;

      const activeBadge = document.createElement('span');
      activeBadge.className = `session-badge ${session.active ? 'active' : 'inactive'}`;
      activeBadge.textContent = session.active ? 'Active adapter' : 'Stored';

      const statusPill = document.createElement('span');
      const statusKey = session.status || 'unpaired';
      statusPill.className = `state-pill ${statusKey}`;
      statusPill.textContent = labels[statusKey] || statusKey;

      titleWrap.append(title, activeBadge, statusPill);
      top.append(titleWrap);

      const grid = document.createElement('dl');
      grid.className = 'session-grid';

      const addField = (label, value, isMono = false) => {
        const item = document.createElement('div');
        item.className = 'session-field';
        const dt = document.createElement('dt');
        dt.textContent = label;
        const dd = document.createElement('dd');
        if (isMono) dd.className = 'mono';
        dd.textContent = value || '—';
        item.append(dt, dd);
        grid.append(item);
      };

      const accountDisplay = session.phoneNumber
        ? `${session.name ? session.name + ' · ' : ''}${session.phoneNumber}`
        : (session.name || (session.registered ? 'Registered' : 'Unpaired'));

      addField('Linked account', accountDisplay);
      addField('Registration', session.registered ? 'Registered with WhatsApp' : 'Not registered');
      addField('Storage', `${session.fileCount || 0} files (${formatBytes(session.totalSize)})`, true);
      addField('Directory', session.path || `auth/${session.id}`, true);
      addField('Platform', session.platform || 'WhatsApp Multi-Device');
      addField('Last modified', session.updatedAt ? new Date(session.updatedAt).toLocaleString() : '—');

      const actions = document.createElement('div');
      actions.className = 'session-card-actions';

      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.className = 'button secondary small';
      checkBtn.textContent = 'Check status';
      checkBtn.title = `Verify files and status for session ${session.id}`;
      checkBtn.addEventListener('click', () => withAction(async () => {
        const res = await api(`/api/whatsapp/sessions/${encodeURIComponent(session.id)}/check`, { method: 'POST', body: '{}' });
        await refreshSessions();
        say(`Session "${session.id}" checked (${res.activeState || session.status})`);
      }));
      actions.append(checkBtn);

      if (session.active && session.registered && session.status !== 'paired') {
        const reconnectBtn = document.createElement('button');
        reconnectBtn.type = 'button';
        reconnectBtn.className = 'button secondary small';
        reconnectBtn.textContent = 'Reconnect';
        reconnectBtn.addEventListener('click', () => withAction(async () => {
          await api('/api/pairing/reconnect', { method: 'POST', body: '{}' });
          await refreshSessions();
          say('Reconnecting WhatsApp session…');
        }));
        actions.append(reconnectBtn);
      }

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'button danger small';
      deleteBtn.textContent = 'Delete session';
      deleteBtn.setAttribute('aria-label', `Delete session ${session.id}`);
      deleteBtn.addEventListener('click', () => {
        const targetDesc = session.phoneNumber ? `${session.id} (${session.phoneNumber})` : session.id;
        if (!window.confirm(`Permanently delete WhatsApp session "${targetDesc}"?\n\nThis will remove all authentication keys and unlink the device.`)) return;
        withAction(async () => {
          await api(`/api/whatsapp/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' });
          await refreshSessions();
          await refreshStatus();
          say(`Session "${session.id}" deleted`);
        });
      });
      actions.append(deleteBtn);

      card.append(top, grid, actions);
      container.append(card);
    }
  } catch (error) {
    container.innerHTML = `<div class="empty-state error">Could not load sessions: ${error.message}</div>`;
  }
}

async function refreshAllowlist() {
  try {
    const { numbers } = await api('/api/whatsapp/allowlist');
    $('#allow-numbers').value = numbers.join('\n');
    $('#allow-count').textContent = String(numbers.length);
    $('#allow-message').textContent = numbers.length ? `${numbers.length} agent owner${numbers.length === 1 ? '' : 's'} configured` : 'No owners are configured. EMMA will answer nobody.';
  } catch (error) { say(error.message, true); }
}

function linesFromValue(value) {
  return String(value || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
}

function updateEndpointField() {
  const form = $('#settings-form');
  const isCustom = form.elements.provider.value === 'custom';
  $('#endpoint-label').textContent = isCustom ? 'Custom API base URL or full Chat Completions URL' : 'API endpoint';
  $('#endpoint-help').textContent = isCustom ? 'Required · base URLs ending in /v1 are completed automatically · key: CUSTOM_API_KEY' : 'Optional · no credentials in URL';
  form.elements.endpoint.required = isCustom;
  form.elements.endpoint.placeholder = isCustom ? 'https://integrate.api.nvidia.com/v1' : 'https://api.example.com/v1';
  const nvidiaTts = form.elements.ttsProvider.value === 'nvidia-nim';
  form.elements.ttsEndpoint.placeholder = nvidiaTts ? 'https://YOUR-FUNCTION-ID.invocation.api.nvcf.nvidia.com' : 'https://api.openai.com/v1';
  $('#tts-endpoint-help').textContent = nvidiaTts
    ? 'For NVIDIA-hosted NIM, paste the invocation URL shown on the model API page and save its NVIDIA API key in the TTS key box below. A self-hosted NIM can use its reachable base URL.'
    : 'Use the OpenAI-compatible TTS service base URL, usually ending in /v1.';
  form.elements.ttsModel.disabled = nvidiaTts;
}

function updateModelPreview() {
  const value = $('#settings-form').elements.model.value.trim();
  $('#model-value-preview').textContent = value || '—';
}

async function refreshSettings() {
  try {
    const data = await api('/api/settings');
    const form = $('#settings-form');
    for (const key of ['provider', 'model', 'endpoint', 'requestTimeoutMs', 'maxRetries', 'ttsProvider', 'ttsModel', 'ttsEndpoint', 'ttsVoice', 'ttsLanguage']) form.elements[key].value = data[key];
    form.elements.voiceEnabled.checked = Boolean(data.voiceEnabled);
    updateEndpointField();
    updateModelPreview();
    $('#model-status').textContent = data.provider;
    $('#model-sub').textContent = data.model;
  } catch (error) { say(error.message, true); }
}

async function refreshSecrets() {
  try {
    const { secrets } = await api('/api/env');
    const list = $('#secret-list');
    const select = $('#secret-name');
    list.replaceChildren();
    select.replaceChildren();
    for (const entry of secrets) {
      const row = document.createElement('div');
      row.className = 'secret-row';
      const name = document.createElement('span');
      name.textContent = entry.name;
      const status = document.createElement('span');
      status.className = `secret-status ${entry.configured ? 'set' : ''}`;
      status.textContent = entry.configured ? 'Configured' : 'Not set';
      row.append(name, status);
      if (entry.configured) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'text-button warn';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', `Remove ${entry.name}`);
        remove.addEventListener('click', () => {
          if (!window.confirm(`Remove ${entry.name} from EMMA's local environment? A value supplied by the launching shell may return after restart.`)) return;
          withAction(async () => {
            await api(`/api/env/${encodeURIComponent(entry.name)}`, { method: 'DELETE' });
            await refreshSecrets();
            say(`${entry.name} removed from the local environment`);
          });
        });
        row.append(remove);
      }
      list.append(row);
      const option = document.createElement('option');
      option.value = entry.name;
      option.textContent = entry.name;
      select.append(option);
    }
    const ttsKey = secrets.find(entry => entry.name === 'TTS_API_KEY');
    const ttsKeyStatus = $('#tts-key-status');
    const ttsKeyRemove = $('#tts-key-remove');
    if (ttsKey) {
      ttsKeyStatus.textContent = ttsKey.configured ? 'Key configured' : 'No key saved';
      ttsKeyStatus.classList.toggle('set', Boolean(ttsKey.configured));
      ttsKeyRemove.hidden = !ttsKey.configured;
    } else {
      ttsKeyStatus.textContent = 'TTS key support unavailable — update/restart EMMA';
      ttsKeyStatus.classList.remove('set');
      ttsKeyRemove.hidden = true;
    }
  } catch (error) { say(error.message, true); }
}

async function refreshActivity() {
  try {
    const { events, audit } = await api('/api/diagnostics');
    const rows = [...events.map(item => ({ ...item, kind: 'diagnostic' })), ...audit.map(item => ({ ...item, code: item.action, summary: `${item.action} · ${item.outcome}`, level: 'info', kind: 'audit' }))]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 40);
    const list = $('#event-list');
    list.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No activity recorded yet';
      list.append(empty);
    }
    for (const item of rows) {
      const row = document.createElement('div');
      row.className = 'event-row';
      const code = document.createElement('span');
      code.className = 'event-code';
      const mark = document.createElement('i');
      mark.className = `severity ${item.level === 'error' ? 'error' : item.level === 'warn' ? 'warn' : ''}`;
      code.append(mark, document.createTextNode(item.code || item.action || 'Event'));
      const summary = document.createElement('span');
      summary.className = 'event-message';
      const detailParts = [];
      if (item.correlationId) detailParts.push(`Reference: ${String(item.correlationId).slice(0, 8)}`);
      for (const key of ['status', 'endpoint', 'model', 'reason', 'networkError', 'providerDetail']) {
        if (item.details?.[key]) detailParts.push(`${key}: ${item.details[key]}`);
      }
      summary.textContent = [item.summary || item.action || 'Activity recorded', ...detailParts].join(' · ');
      summary.title = summary.textContent;
      const time = document.createElement('time');
      time.className = 'event-time';
      time.dateTime = item.createdAt || '';
      time.textContent = item.createdAt ? new Date(item.createdAt).toLocaleString() : '—';
      row.append(code, summary, time);
      list.append(row);
    }
    $('#event-count').textContent = `${rows.length} event${rows.length === 1 ? '' : 's'}`;
  } catch (error) { say(error.message, true); }
}

async function withAction(action) {
  if (state.busy) return;
  setBusy(true);
  try {
    await action();
    await Promise.all([refreshStatus(), refreshSessions(), refreshActivity()]);
  } catch (error) { say(error.message, true); }
  finally { setBusy(false); }
}

$('#check-sessions-button')?.addEventListener('click', () => withAction(async () => {
  await api('/api/whatsapp/sessions/check', { method: 'POST', body: '{}' });
  await refreshSessions();
  say('Sessions checked');
}));

$('#pair-start').addEventListener('click', () => withAction(async () => {
  const phoneNumber = $('#phone-number').value.replace(/\D/g, '');
  const result = await api('/api/pairing/start', { method: 'POST', body: JSON.stringify({ phoneNumber }) });
  state.code = result.pairing.code;
  state.expiresAt = result.pairing.expiresAt;
  updatePairing(result);
  say('Pairing code created. Enter it in WhatsApp on your phone.');
}));
$('#pair-reconnect').addEventListener('click', () => withAction(async () => {
  await api('/api/pairing/reconnect', { method: 'POST', body: '{}' });
  say('Reconnect requested');
}));
$('#pair-reset').addEventListener('click', () => {
  if (!window.confirm('Reset the session? This logs out and unlinks the WhatsApp device.')) return;
  withAction(async () => {
    await api('/api/pairing', { method: 'DELETE', body: JSON.stringify({ confirm: 'RESET SESSION' }) });
    state.code = null;
    state.expiresAt = null;
    say('Session reset');
  });
});
$('#allowlist-form').addEventListener('submit', event => {
  event.preventDefault();
  withAction(async () => {
    const numbers = linesFromValue($('#allow-numbers').value);
    const result = await api('/api/whatsapp/allowlist', { method: 'PUT', body: JSON.stringify({ numbers }) });
    $('#allow-numbers').value = result.numbers.join('\n');
    $('#allow-count').textContent = String(result.numbers.length);
    $('#allow-message').textContent = result.numbers.length ? `${result.numbers.length} agent owner${result.numbers.length === 1 ? '' : 's'} configured` : 'No owners are configured. EMMA will answer nobody.';
    say('Agent owners saved');
  });
});
$('#settings-form').addEventListener('submit', event => {
  event.preventDefault();
  withAction(async () => {
    const form = event.currentTarget;
    const payload = { provider: form.elements.provider.value, model: form.elements.model.value.trim(), endpoint: form.elements.endpoint.value.trim(), requestTimeoutMs: Number(form.elements.requestTimeoutMs.value), maxRetries: Number(form.elements.maxRetries.value), voiceEnabled: form.elements.voiceEnabled.checked, ttsProvider: form.elements.ttsProvider.value, ttsModel: form.elements.ttsModel.value.trim() || 'tts-1', ttsEndpoint: form.elements.ttsEndpoint.value.trim(), ttsVoice: form.elements.ttsVoice.value.trim(), ttsLanguage: form.elements.ttsLanguage.value.trim() };
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
    $('#settings-message').textContent = 'Saved locally';
    await refreshSettings();
    say('Settings saved');
  });
});
$('#settings-form').elements.provider.addEventListener('change', updateEndpointField);
$('#settings-form').elements.model.addEventListener('input', updateModelPreview);
$('#secret-form').addEventListener('submit', event => {
  event.preventDefault();
  withAction(async () => {
    const form = event.currentTarget;
    await api(`/api/env/${encodeURIComponent(form.elements.name.value)}`, { method: 'PUT', body: JSON.stringify({ value: form.elements.value.value }) });
    form.elements.value.value = '';
    $('#secret-message').textContent = 'Saved. The value is not returned';
    await refreshSecrets();
    say('Key stored locally');
  });
});
$('#tts-key-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  withAction(async () => {
    const value = form.elements.value.value;
    await api('/api/env/TTS_API_KEY', { method: 'PUT', body: JSON.stringify({ value }) });
    form.reset();
    $('#tts-key-message').textContent = 'Saved securely; the value is never returned';
    await refreshSecrets();
    say('TTS provider key saved locally');
  });
});
$('#tts-key-remove').addEventListener('click', () => {
  if (!window.confirm('Remove TTS_API_KEY from EMMA? Voice providers that require authentication will stop working.')) return;
  withAction(async () => {
    await api('/api/env/TTS_API_KEY', { method: 'DELETE' });
    await refreshSecrets();
    say('TTS provider key removed');
  });
});
$('#refresh-button').addEventListener('click', () => Promise.all([refreshStatus(), refreshSessions(), refreshAllowlist(), refreshSettings(), refreshSecrets(), refreshActivity()]));
$('#activity-refresh').addEventListener('click', refreshActivity);
$('#current-time').textContent = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
await Promise.all([refreshStatus(), refreshSessions(), refreshAllowlist(), refreshSettings(), refreshSecrets(), refreshActivity()]);
setInterval(refreshStatus, 8000);
setInterval(refreshSessions, 15000);
setInterval(refreshActivity, 8000);
$('#settings-form').elements.ttsProvider.addEventListener('change', updateEndpointField);
