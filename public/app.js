const $ = selector => document.querySelector(selector);
const $$ = selector => Array.from(document.querySelectorAll(selector));

const PAGES = {
  overview: { title: 'Overview' },
  gateway: { title: 'Gateway' },
  sessions: { title: 'Sessions' },
  access: { title: 'Agent owners' },
  sandbox: { title: 'Sandbox' },
  resources: { title: 'Resources' },
  settings: { title: 'Settings' },
  activity: { title: 'Activity' }
};

const labels = {
  unpaired: 'Not paired',
  pairing: 'Pairing',
  paired: 'Connected',
  reconnecting: 'Reconnecting',
  logged_out: 'Logged out',
  failed: 'Needs attention'
};

const state = {
  route: 'overview',
  code: null,
  qrDataUrl: null,
  expiresAt: null,
  busy: false,
  activityRows: [],
  activityFilter: 'all',
  activityQuery: '',
  pairing: null,
  sessions: [],
  settings: null,
  ownerCount: 0,
  ttsKeyConfigured: false,
  updateStatus: null,
  restarting: false,
  authenticated: true,
  sandbox: null,
  sandboxAudit: [],
  resources: null,
  resourceResults: [],
  resourceSkills: [],
  resourceRepos: [],
  resourceDirectories: [],
  securityReport: null,
  baileysLib: { installed: false, files: [], currentPath: '', startLine: 1, endLine: 250, totalLines: 0 }
};

function say(message, error = false) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.classList.add('show');
  clearTimeout(say.timer);
  say.timer = setTimeout(() => toast.classList.remove('show'), 3600);
}

function askConfirm({ title = 'Confirm action', message, confirmLabel = 'Confirm' }) {
  const dialog = $('#confirm-dialog');
  if (!dialog?.showModal) return Promise.resolve(true);
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = message;
  const acceptBtn = $('#confirm-accept');
  const cancelBtn = $('#confirm-cancel');
  acceptBtn.textContent = confirmLabel;
  return new Promise(resolve => {
    const finish = result => {
      acceptBtn.removeEventListener('click', onAccept);
      cancelBtn.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
      resolve(result);
    };
    const onAccept = () => finish(true);
    const onCancel = () => finish(false);
    acceptBtn.addEventListener('click', onAccept);
    cancelBtn.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
  });
}

function routeFromHash(hash = location.hash) {
  const raw = String(hash || '').replace(/^#/, '').trim().toLowerCase();
  return Object.hasOwn(PAGES, raw) ? raw : 'overview';
}

function navigateTo(route, { updateHash = true } = {}) {
  const target = Object.hasOwn(PAGES, route) ? route : 'overview';
  state.route = target;
  if (updateHash && location.hash !== `#${target}`) {
    history.replaceState(null, '', `#${target}`);
  }
  for (const section of $$('.page-view')) {
    section.hidden = section.dataset.page !== target;
  }
  for (const link of $$('.nav-item[data-route]')) {
    const isActive = link.dataset.route === target;
    link.classList.toggle('active', isActive);
    if (isActive) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('#topbar-page').textContent = PAGES[target].title;
  document.title = `EMMA — ${PAGES[target].title}`;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error?.summary || `Request failed (${response.status}).`), { code: data.error?.code, status: response.status });
  return data;
}

function setBusy(busy) {
  state.busy = busy;
  document.querySelectorAll('form button, .action-row button, .session-card-actions button').forEach(button => { button.disabled = busy; });
}

function renderOverview() {
  const pairing = state.pairing || {};
  const current = pairing.state || 'unpaired';
  const label = labels[current] || current;

  const pairPill = $('#overview-pair-pill');
  pairPill.textContent = label;
  pairPill.className = `state-pill ${current}`;
  $('#overview-adapter').textContent = pairing.adapter || 'baileys';
  $('#overview-session-count').textContent = `${state.sessions.length} saved`;
  $('#overview-session-hint').textContent = pairing.sessionHint || (current === 'paired' ? 'Live WhatsApp session connected' : 'No active WhatsApp link');

  const owners = state.ownerCount || 0;
  $('#overview-owner-count').textContent = `${owners} configured`;
  $('#overview-access-tag').textContent = owners > 0 ? 'Active' : 'Locked';
  $('#allow-sub').textContent = owners > 0 ? 'Owner-controlled WhatsApp rules' : 'Zero means no WhatsApp access';

  const cfg = state.settings || {};
  $('#overview-chat-provider').textContent = `${cfg.provider || 'openai'} · ${cfg.model || 'gpt-4o-mini'}`;
  const isNvidia = cfg.ttsProvider === 'nvidia-nim';
  const ttsReady = Boolean(cfg.ttsEndpoint && state.ttsKeyConfigured);
  $('#overview-tts-provider').textContent = isNvidia ? 'nvidia-nim (/v1/audio/synthesize)' : (cfg.ttsProvider || 'openai-compatible');
  $('#tts-status').textContent = isNvidia ? 'NVIDIA NIM' : 'OpenAI TTS';
  $('#tts-sub').textContent = isNvidia
    ? `${cfg.ttsEncoding || 'LINEAR_PCM'} · ${cfg.ttsSampleRateHz || 44100} Hz`
    : (cfg.ttsModel || 'tts-1');
  const ttsPill = $('#overview-tts-pill');
  ttsPill.textContent = ttsReady ? 'Ready' : (cfg.ttsEndpoint ? 'Key needed' : 'Needs endpoint');
  ttsPill.className = `state-pill ${ttsReady ? 'paired' : ''}`;
  $('#overview-tts-key-state').textContent = state.ttsKeyConfigured ? 'Configured' : 'Not set';

  const previewList = $('#overview-event-list');
  previewList.replaceChildren();
  const topEvents = state.activityRows.slice(0, 4);
  $('#overview-event-count').textContent = `${state.activityRows.length} event${state.activityRows.length === 1 ? '' : 's'}`;
  renderUpdateStatus();

  if (!topEvents.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state compact';
    empty.textContent = 'No events recorded yet';
    previewList.append(empty);
    return;
  }
  for (const item of topEvents) {
    const row = document.createElement('div');
    row.className = 'mini-event-row';
    const code = document.createElement('span');
    code.className = 'mini-event-code';
    const mark = document.createElement('i');
    mark.className = `severity ${item.level === 'error' ? 'error' : item.level === 'warn' ? 'warn' : ''}`;
    code.append(mark, document.createTextNode(item.code || item.action || 'Event'));
    const time = document.createElement('time');
    time.className = 'mini-event-time';
    time.textContent = item.createdAt ? new Date(item.createdAt).toLocaleTimeString() : '—';
    row.append(code, time);
    previewList.append(row);
  }
}

function renderUpdateStatus() {
  const info = state.updateStatus;
  const ovPill = $('#overview-update-pill');
  const stPill = $('#update-state-pill');
  if (!info) return;

  let pillText = 'Ready';
  let pillClass = 'state-pill';
  let summaryText = '';

  if (state.restarting) {
    pillText = 'Restarting…';
    summaryText = 'Shutting down cleanly and starting ./run.sh… reconnecting automatically.';
  } else if (!info.isGitRepo) {
    pillText = 'Non-git install';
    summaryText = 'No .git checkout found; clean shutdown & restart via ./run.sh is available.';
  } else if (info.updateAvailable) {
    pillText = `${info.behindCount || 1} update${info.behindCount === 1 ? '' : 's'} ready`;
    pillClass = 'state-pill paired';
    summaryText = `${info.behindCount} commit(s) behind ${info.remote || 'origin'}${info.branch ? `/${info.branch}` : ''}.`;
  } else if (info.lastCheckedAt) {
    pillText = 'Up to date';
    pillClass = 'state-pill paired';
    summaryText = `Up to date on ${info.branch || 'HEAD'} (${info.shortCommit || 'local'}).`;
  } else {
    pillText = info.dirty ? 'Modified tree' : 'Git ready';
    summaryText = info.dirty
      ? `${info.dirtyFilesCount} uncommitted change(s) in working tree.`
      : `On ${info.branch || 'branch'} (${info.shortCommit || 'unknown'}). Click Check updates to fetch upstream.`;
  }

  if (ovPill) {
    ovPill.textContent = pillText;
    ovPill.className = pillClass;
  }
  if (stPill) {
    stPill.textContent = pillText;
    stPill.className = pillClass;
  }

  const refLabel = info.isGitRepo
    ? `${info.branch || 'HEAD'} · ${info.shortCommit || '—'}`
    : `v${info.appVersion || '0.1.0'} (non-git)`;
  if ($('#overview-update-ref')) $('#overview-update-ref').textContent = refLabel;
  if ($('#overview-update-status')) $('#overview-update-status').textContent = summaryText;

  if ($('#update-branch')) $('#update-branch').textContent = info.isGitRepo ? (info.branch || 'HEAD') : 'Not a git repo';
  if ($('#update-remote')) $('#update-remote').textContent = info.remote ? `${info.remote}${info.remoteUrl ? ` · ${info.remoteUrl}` : ''}` : 'No remote configured';
  if ($('#update-commit')) $('#update-commit').textContent = info.shortCommit || '—';
  if ($('#update-commit-subject')) $('#update-commit-subject').textContent = info.commitSubject || (info.isGitRepo ? 'HEAD commit' : 'Non-git deployment');
  if ($('#update-dirty')) $('#update-dirty').textContent = info.isGitRepo ? (info.dirty ? `${info.dirtyFilesCount} modified` : 'Clean') : 'N/A';
  if ($('#update-pnpm')) $('#update-pnpm').textContent = `run.sh ${info.runScriptPresent ? 'ready' : 'missing'}`;
  if ($('#update-last-check')) $('#update-last-check').textContent = info.lastCheckedAt ? new Date(info.lastCheckedAt).toLocaleString() : 'Never';
  if ($('#update-last-run')) {
    const completed = info.lastCompletedRestart;
    $('#update-last-run').textContent = completed?.completedAt
      ? `Last restart ${new Date(completed.completedAt).toLocaleTimeString()}`
      : 'No restart recorded yet';
  }

  const commitsWrap = $('#update-commits-wrap');
  const commitsList = $('#update-commits-list');
  const incoming = Array.isArray(info.incomingCommits) ? info.incomingCommits : [];
  if (commitsWrap && commitsList) {
    commitsWrap.hidden = incoming.length === 0;
    if (incoming.length > 0) {
      $('#update-commits-heading').textContent = `Incoming commits (${incoming.length})`;
      commitsList.textContent = incoming.map(c => `${c.hash}  ${c.subject}`).join('\n');
    }
  }

  const canGitUpdate = Boolean(info.isGitRepo && info.gitAvailable && !state.restarting);
  const canRestart = Boolean(info.restartAvailable && !state.restarting);
  if ($('#overview-update-check-btn')) $('#overview-update-check-btn').disabled = state.busy || !info.isGitRepo || !info.gitAvailable;
  if ($('#update-check-btn')) $('#update-check-btn').disabled = state.busy || !info.isGitRepo || !info.gitAvailable;
  if ($('#overview-update-apply-btn')) $('#overview-update-apply-btn').disabled = state.busy || !canGitUpdate || !canRestart;
  if ($('#update-apply-btn')) $('#update-apply-btn').disabled = state.busy || !canGitUpdate || !canRestart;
  if ($('#restart-service-btn')) $('#restart-service-btn').disabled = state.busy || !canRestart;
}

async function refreshUpdateStatus() {
  try {
    state.updateStatus = await api('/api/system/update');
    renderUpdateStatus();
  } catch (error) {
    if ($('#update-message')) $('#update-message').textContent = error.message;
  }
}

async function waitForRestartReconnect() {
  state.restarting = true;
  renderUpdateStatus();
  if ($('#update-message')) $('#update-message').textContent = 'Shutting down completely and restarting EMMA via ./run.sh… Waiting for server to reconnect.';
  say('Restart initiated; waiting for EMMA to come back online…');
  await new Promise(resolve => setTimeout(resolve, 1800));
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      const healthRes = await fetch('/api/health', { cache: 'no-store' });
      if (healthRes.ok) {
        await fetch('/', { credentials: 'same-origin', cache: 'no-store' });
        state.restarting = false;
        await Promise.all([refreshStatus(), refreshSessions(), refreshAllowlist(), refreshSettings(), refreshSecrets(), refreshActivity(), refreshUpdateStatus()]);
        if ($('#update-message')) $('#update-message').textContent = 'EMMA restarted cleanly and reconnected.';
        say('EMMA restarted cleanly and is back online');
        return;
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1400));
  }
  state.restarting = false;
  renderUpdateStatus();
  if ($('#update-message')) $('#update-message').textContent = 'Still waiting for server restart; check ~/.emma/logs/update-restart.log or reload shortly.';
  say('Restart is taking longer than expected; reload in a few seconds.', true);
}

function updatePairing(pairing) {
  state.pairing = pairing;
  const current = pairing.state || 'unpaired';
  const canStart = ['unpaired', 'logged_out', 'failed'].includes(current);
  const method = pairing.pairing?.method || 'code';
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
    : current === 'pairing' ? (pairing.pairing?.method === 'qr' ? 'On your phone, open WhatsApp → Linked devices → Link a device, then scan this QR. Keep it private.' : 'On your phone, open WhatsApp → Linked devices → Link with phone number, then enter this code. Keep it private.')
    : current === 'reconnecting' ? 'The gateway is reconnecting with saved credentials.'
    : current === 'logged_out' ? 'Start a new pairing when you are ready to link the device again.'
    : current === 'failed' ? `The last attempt failed (${pairing.lastErrorCode || 'unknown error'}). Review the activity log, then retry.`
    : 'Link the live WhatsApp device. No messages receive replies until you configure owner numbers on the Agent owners page.';
  $('#pair-beacon').className = `beacon ${current === 'paired' ? 'healthy' : ['failed', 'logged_out'].includes(current) ? 'error' : ''}`;
  $('#service-beacon').className = 'beacon healthy';
  $('#service-status').textContent = 'Service online';
  $('#session-status').textContent = labels[current] || current;
  $('#session-updated').textContent = pairing.updatedAt ? `Updated ${new Date(pairing.updatedAt).toLocaleTimeString()}` : 'Live gateway';
  $('#detail-adapter').textContent = pairing.adapter || 'baileys';
  if ($('#detail-profile')) {
    const profile = pairing.pairing?.deviceProfile || pairing.deviceProfile || 'android';
    $('#detail-profile').textContent = profile === 'desktop' ? 'Desktop (Chrome)' : 'Android companion';
  }
  $('#detail-live').textContent = 'Enabled';
  $('#detail-updated').textContent = pairing.updatedAt ? new Date(pairing.updatedAt).toLocaleTimeString() : '—';
  $('#pair-start').hidden = !canStart;
  $('#phone-number-wrap').hidden = !canStart || method !== 'code';
  $('#phone-number').required = canStart && method === 'code';
  $('#pair-start').firstChild.textContent = method === 'qr' ? 'Start QR pairing ' : 'Start pairing ';
  $('#pair-reconnect').hidden = !['paired', 'reconnecting'].includes(current);
  $('#pair-reset').hidden = current === 'unpaired';
  $('#pair-code-wrap').hidden = current !== 'pairing' || !state.code;
  $('#pair-code').textContent = state.code || '';
  $('#pair-expiry').textContent = state.expiresAt ? `Expires ${new Date(state.expiresAt).toLocaleTimeString()}` : '';
  $('#pair-qr-wrap').hidden = current !== 'pairing' || !state.qrDataUrl;
  if (state.qrDataUrl) $('#pair-qr-image').src = state.qrDataUrl;
  else $('#pair-qr-image').removeAttribute('src');
  $('#pair-qr-expiry').textContent = state.expiresAt ? `Expires ${new Date(state.expiresAt).toLocaleTimeString()}` : '';
  $('#connection-diagram').classList.toggle('connected', current === 'paired');
  $('#host-label').textContent = location.hostname || '127.0.0.1';
  renderOverview();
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
    state.qrDataUrl = pairing.pairing?.qrDataUrl || null;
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
    state.sessions = sessions;
    if (badge) badge.textContent = `${sessions.length} saved`;
    container.replaceChildren();

    if (!sessions.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No WhatsApp session credentials saved on disk. Open the Gateway page to start pairing.';
      container.append(empty);
      renderOverview();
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
      deleteBtn.addEventListener('click', async () => {
        const targetDesc = session.phoneNumber ? `${session.id} (${session.phoneNumber})` : session.id;
        const confirmed = await askConfirm({
          title: 'Delete WhatsApp session',
          message: `Permanently delete WhatsApp session "${targetDesc}"?\n\nThis removes all local authentication keys and unlinks the device.`,
          confirmLabel: 'Delete session'
        });
        if (!confirmed) return;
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
    renderOverview();
  } catch (error) {
    container.innerHTML = `<div class="empty-state error">Could not load sessions: ${error.message}</div>`;
  }
}

async function refreshAllowlist() {
  try {
    const { numbers } = await api('/api/whatsapp/allowlist');
    state.ownerCount = numbers.length;
    $('#allow-numbers').value = numbers.join('\n');
    $('#allow-count').textContent = String(numbers.length);
    $('#allow-message').textContent = numbers.length ? `${numbers.length} agent owner${numbers.length === 1 ? '' : 's'} configured` : 'No owners are configured. EMMA will answer nobody.';
    renderOverview();
  } catch (error) { say(error.message, true); }
}

function linesFromValue(value) {
  return String(value || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
}

function resolveNvidiaPreviewUrl(raw) {
  const text = String(raw || '').trim() || 'https://Id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize';
  try {
    const url = new URL(text);
    if (url.pathname.endsWith('/v1/audio/synthesize')) return url.toString();
    if (url.pathname.endsWith('/v1')) return `${url.origin}${url.pathname}/audio/synthesize`;
    return `${url.toString().replace(/\/$/, '')}/v1/audio/synthesize`;
  } catch {
    return 'https://Id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize';
  }
}

function updateNvidiaContractPreview() {
  const form = $('#settings-form');
  if (!form || form.elements.ttsProvider.value !== 'nvidia-nim') return;
  const endpoint = resolveNvidiaPreviewUrl(form.elements.ttsEndpoint.value);
  const language = form.elements.ttsLanguage.value.trim() || 'en-US';
  const voice = form.elements.ttsVoice.value.trim();
  const encoding = form.elements.ttsEncoding.value || 'LINEAR_PCM';
  const sampleRate = Number(form.elements.ttsSampleRateHz.value) || 44100;
  $('#nvidia-tts-preview').textContent = [
    `POST ${endpoint}`,
    'Authorization: Bearer <TTS_API_KEY>',
    'Content-Type: multipart/form-data',
    `  text = "<spoken reply>"`,
    `  language = "${language}"`,
    `  voice = "${voice}"`,
    `  encoding = "${encoding}"`,
    `  sample_rate_hz = "${sampleRate}"`
  ].join('\n');
}

function updateEndpointField() {
  const form = $('#settings-form');
  const isCustom = form.elements.provider.value === 'custom';
  $('#endpoint-label').textContent = isCustom ? 'Custom API base URL or full Chat Completions URL' : 'API endpoint';
  $('#endpoint-help').textContent = isCustom ? 'Required · base URLs ending in /v1 are completed automatically · key: CUSTOM_API_KEY' : 'Optional · no credentials in URL';
  form.elements.endpoint.required = isCustom;
  form.elements.endpoint.placeholder = isCustom ? 'https://integrate.api.nvidia.com/v1' : 'https://api.example.com/v1';

  const nvidiaTts = form.elements.ttsProvider.value === 'nvidia-nim';
  $('#tts-model-wrap').hidden = nvidiaTts;
  form.elements.ttsModel.disabled = nvidiaTts;
  $('#tts-encoding-wrap').hidden = !nvidiaTts;
  $('#tts-samplerate-wrap').hidden = !nvidiaTts;
  $('#nvidia-tts-contract').hidden = !nvidiaTts;

  $('#tts-endpoint-label').textContent = nvidiaTts ? 'NVIDIA NVCF Synthesis URL' : 'TTS endpoint';
  form.elements.ttsEndpoint.placeholder = nvidiaTts
    ? 'https://Id.invocation.api.nvcf.nvidia.com/v1/audio/synthesize'
    : 'https://api.openai.com/v1';
  $('#tts-endpoint-help').textContent = nvidiaTts
    ? 'Direct NVIDIA NVCF endpoint (/v1/audio/synthesize or base host https://<Id>.invocation.api.nvcf.nvidia.com).'
    : 'Use the OpenAI-compatible TTS service base URL, usually ending in /v1.';

  $('#tts-voice-label').textContent = nvidiaTts ? 'Voice (voice)' : 'TTS voice';
  form.elements.ttsVoice.placeholder = nvidiaTts ? 'Magpie-Multilingual.EN-US.Aria' : 'alloy';
  form.elements.ttsVoice.required = !nvidiaTts;
  $('#tts-voice-help').textContent = nvidiaTts
    ? 'Sent as multipart field -F "voice=..." (e.g. Magpie-Multilingual.EN-US.Aria; leave blank only if your endpoint defines a default).'
    : 'Required voice identifier for OpenAI-compatible speech.';

  $('#tts-key-help').innerHTML = nvidiaTts
    ? 'Sent as <code>Authorization: Bearer &lt;TTS_API_KEY&gt;</code> on NVIDIA NVCF <code>POST /v1/audio/synthesize</code> requests.'
    : 'Sent as <code>Authorization: Bearer &lt;TTS_API_KEY&gt;</code> to your OpenAI-compatible speech service.';

  if (nvidiaTts && !form.elements.ttsEncoding.value) form.elements.ttsEncoding.value = 'LINEAR_PCM';
  if (nvidiaTts && !form.elements.ttsSampleRateHz.value) form.elements.ttsSampleRateHz.value = '44100';
  updateNvidiaContractPreview();
}

function updateModelPreview() {
  const value = $('#settings-form').elements.model.value.trim();
  $('#model-value-preview').textContent = value || '—';
}

async function refreshSettings() {
  try {
    const data = await api('/api/settings');
    state.settings = data;
    const form = $('#settings-form');
    for (const key of ['provider', 'model', 'endpoint', 'requestTimeoutMs', 'maxRetries', 'ttsProvider', 'ttsModel', 'ttsEndpoint', 'ttsVoice', 'ttsLanguage', 'ttsEncoding', 'ttsSampleRateHz']) {
      if (form.elements[key] && data[key] !== undefined) form.elements[key].value = data[key];
    }
    if (form.elements.ttsProvider.value === 'nvidia-nim' && form.elements.ttsVoice.value.trim() === 'alloy') {
      form.elements.ttsVoice.value = '';
    }
    updateEndpointField();
    updateModelPreview();
    $('#model-status').textContent = data.provider;
    $('#model-sub').textContent = data.model;
    renderOverview();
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
        remove.addEventListener('click', async () => {
          const confirmed = await askConfirm({
            title: `Remove ${entry.name}`,
            message: `Remove ${entry.name} from EMMA's local environment? A value supplied by the launching shell may return after restart.`,
            confirmLabel: 'Remove key'
          });
          if (!confirmed) return;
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
    state.ttsKeyConfigured = Boolean(ttsKey?.configured);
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
    renderOverview();
  } catch (error) { say(error.message, true); }
}

function renderActivityList() {
  const list = $('#event-list');
  const query = state.activityQuery.trim().toLowerCase();
  const filter = state.activityFilter;
  const filtered = state.activityRows.filter(item => {
    if (filter === 'issues' && !['warn', 'error'].includes(item.level)) return false;
    if (filter === 'audit' && item.kind !== 'audit') return false;
    if (!query) return true;
    const hay = `${item.code || ''} ${item.action || ''} ${item.summary || ''} ${JSON.stringify(item.details || {})}`.toLowerCase();
    return hay.includes(query);
  });

  list.replaceChildren();
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.activityRows.length ? 'No matching events for this filter' : 'No activity recorded yet';
    list.append(empty);
  }
  for (const item of filtered) {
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
    for (const key of ['command', 'operation', 'cwd', 'exitCode', 'durationMs', 'status', 'endpoint', 'model', 'reason', 'networkError', 'providerDetail']) {
      if (item.details?.[key] !== undefined && item.details?.[key] !== '') detailParts.push(`${key}: ${item.details[key]}`);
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
  $('#event-count').textContent = `${filtered.length} of ${state.activityRows.length} event${state.activityRows.length === 1 ? '' : 's'}`;
}

async function refreshActivity() {
  try {
    const { events, audit } = await api('/api/diagnostics');
    state.activityRows = [
      ...events.map(item => ({ ...item, kind: 'diagnostic' })),
      ...audit.map(item => ({ ...item, code: item.action, summary: `${item.action} · ${item.outcome}`, level: 'info', kind: 'audit' }))
    ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 60);
    renderActivityList();
    renderOverview();
  } catch (error) { say(error.message, true); }
}

async function withAction(action) {
  if (state.busy) return;
  setBusy(true);
  try {
    await action();
    await Promise.all([refreshStatus(), refreshSessions(), refreshActivity(), refreshUpdateStatus()]);
  } catch (error) { say(error.message, true); }
  finally { setBusy(false); renderUpdateStatus(); }
}

for (const link of $$('[data-route]')) {
  link.addEventListener('click', event => {
    event.preventDefault();
    navigateTo(link.dataset.route);
  });
}
window.addEventListener('hashchange', () => navigateTo(routeFromHash(), { updateHash: false }));

$('#check-sessions-button')?.addEventListener('click', () => withAction(async () => {
  await api('/api/whatsapp/sessions/check', { method: 'POST', body: '{}' });
  await refreshSessions();
  say('Sessions checked');
}));

$('#pair-start').addEventListener('click', () => withAction(async () => {
  const phoneNumber = $('#phone-number').value.replace(/\D/g, '');
  const result = await api('/api/pairing/start', { method: 'POST', body: JSON.stringify({ phoneNumber, method: 'code', deviceProfile: 'android' }) });
  state.code = result.pairing?.code || null;
  state.qrDataUrl = result.pairing?.qrDataUrl || null;
  state.expiresAt = result.pairing?.expiresAt || null;
  updatePairing(result);
  say('Pairing code created. Enter it in WhatsApp on your phone.');
}));

$('#pair-reconnect').addEventListener('click', () => withAction(async () => {
  await api('/api/pairing/reconnect', { method: 'POST', body: '{}' });
  say('Reconnect requested');
}));

$('#pair-reset').addEventListener('click', async () => {
  const confirmed = await askConfirm({
    title: 'Reset WhatsApp session',
    message: 'Reset the session? This logs out and unlinks the WhatsApp device.',
    confirmLabel: 'Reset session'
  });
  if (!confirmed) return;
  withAction(async () => {
    await api('/api/pairing', { method: 'DELETE', body: JSON.stringify({ confirm: 'RESET SESSION' }) });
    state.code = null;
    state.qrDataUrl = null;
    state.expiresAt = null;
    say('Session reset');
  });
});

$('#allowlist-form').addEventListener('submit', event => {
  event.preventDefault();
  withAction(async () => {
    const numbers = linesFromValue($('#allow-numbers').value);
    const result = await api('/api/whatsapp/allowlist', { method: 'PUT', body: JSON.stringify({ numbers }) });
    state.ownerCount = result.numbers.length;
    $('#allow-numbers').value = result.numbers.join('\n');
    $('#allow-count').textContent = String(result.numbers.length);
    $('#allow-message').textContent = result.numbers.length ? `${result.numbers.length} agent owner${result.numbers.length === 1 ? '' : 's'} configured` : 'No owners are configured. EMMA will answer nobody.';
    renderOverview();
    say('Agent owners saved');
  });
});

function collectSettingsPayload(form = $('#settings-form')) {
  return {
    provider: form.elements.provider.value,
    model: form.elements.model.value.trim(),
    endpoint: form.elements.endpoint.value.trim(),
    requestTimeoutMs: Number(form.elements.requestTimeoutMs.value),
    maxRetries: Number(form.elements.maxRetries.value),
    voiceEnabled: true,
    ttsProvider: form.elements.ttsProvider.value,
    ttsModel: form.elements.ttsModel.value.trim() || 'tts-1',
    ttsEndpoint: form.elements.ttsEndpoint.value.trim(),
    ttsVoice: form.elements.ttsVoice.value.trim(),
    ttsLanguage: form.elements.ttsLanguage.value.trim() || 'en-US',
    ttsEncoding: form.elements.ttsEncoding.value || 'LINEAR_PCM',
    ttsSampleRateHz: Number(form.elements.ttsSampleRateHz.value) || 44100
  };
}

$('#settings-form').addEventListener('submit', event => {
  event.preventDefault();
  withAction(async () => {
    const payload = collectSettingsPayload(event.currentTarget);
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
    $('#settings-message').textContent = 'Saved locally';
    await refreshSettings();
    say('Settings saved');
  });
});

$('#test-tts-btn').addEventListener('click', () => {
  withAction(async () => {
    const status = $('#settings-message');
    status.textContent = 'Testing TTS…';
    try {
      const payload = collectSettingsPayload();
      const res = await api('/api/settings/tts-test', { method: 'POST', body: JSON.stringify(payload) });
      status.textContent = `TTS OK · ${res.bytes} B (${res.latencyMs} ms)`;
      say('TTS test succeeded');
    } catch (error) {
      status.textContent = error.message;
      throw error;
    }
  });
});

const settingsForm = $('#settings-form');
settingsForm.elements.provider.addEventListener('change', updateEndpointField);
settingsForm.elements.ttsProvider.addEventListener('change', () => {
  if (settingsForm.elements.ttsProvider.value === 'nvidia-nim') {
    if (settingsForm.elements.ttsVoice.value.trim() === 'alloy') settingsForm.elements.ttsVoice.value = '';
    if (!settingsForm.elements.ttsEncoding.value) settingsForm.elements.ttsEncoding.value = 'LINEAR_PCM';
    if (!settingsForm.elements.ttsSampleRateHz.value) settingsForm.elements.ttsSampleRateHz.value = '44100';
  } else if (!settingsForm.elements.ttsVoice.value.trim()) {
    settingsForm.elements.ttsVoice.value = 'alloy';
  }
  updateEndpointField();
});
settingsForm.elements.model.addEventListener('input', updateModelPreview);
for (const field of ['ttsEndpoint', 'ttsLanguage', 'ttsVoice', 'ttsEncoding', 'ttsSampleRateHz']) {
  settingsForm.elements[field].addEventListener('input', () => {
    if (field === 'ttsEndpoint') {
      const val = settingsForm.elements.ttsEndpoint.value.trim().toLowerCase();
      if ((val.includes('.nvcf.nvidia.com') || val.includes('/v1/audio/synthesize')) && settingsForm.elements.ttsProvider.value !== 'nvidia-nim') {
        settingsForm.elements.ttsProvider.value = 'nvidia-nim';
        if (settingsForm.elements.ttsVoice.value.trim() === 'alloy') settingsForm.elements.ttsVoice.value = '';
        updateEndpointField();
        return;
      }
    }
    updateNvidiaContractPreview();
  });
  settingsForm.elements[field].addEventListener('change', updateNvidiaContractPreview);
}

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

$('#tts-key-remove').addEventListener('click', async () => {
  const confirmed = await askConfirm({
    title: 'Remove TTS_API_KEY',
    message: 'Remove TTS_API_KEY from EMMA? Voice providers that require Bearer authentication will fall back to text.',
    confirmLabel: 'Remove TTS key'
  });
  if (!confirmed) return;
  withAction(async () => {
    await api('/api/env/TTS_API_KEY', { method: 'DELETE' });
    await refreshSecrets();
    say('TTS provider key removed');
  });
});

$('#activity-search')?.addEventListener('input', event => {
  state.activityQuery = event.target.value;
  renderActivityList();
});

for (const btn of $$('.seg-btn[data-filter]')) {
  btn.addEventListener('click', () => {
    state.activityFilter = btn.dataset.filter;
    for (const b of $$('.seg-btn[data-filter]')) b.classList.toggle('active', b === btn);
    renderActivityList();
  });
}

const handleCheckUpdates = () => withAction(async () => {
  if ($('#update-message')) $('#update-message').textContent = 'Fetching git remote…';
  const res = await api('/api/system/update/check', { method: 'POST', body: '{}' });
  state.updateStatus = res;
  renderUpdateStatus();
  const msg = res.updateAvailable
    ? `${res.behindCount} update(s) available on ${res.remote}/${res.branch}.`
    : `Already up to date (${res.shortCommit || 'HEAD'}).`;
  if ($('#update-message')) $('#update-message').textContent = msg;
  say(msg);
});

const handleApplyUpdates = async () => {
  const allowDirty = Boolean($('#update-allow-dirty')?.checked);
  const confirmed = await askConfirm({
    title: 'Pull updates and restart EMMA',
    message: 'EMMA will run git pull --ff-only, shut down completely, and launch ./run.sh. If git pull fails, EMMA aborts safely and stays online.',
    confirmLabel: 'Pull & restart'
  });
  if (!confirmed) return;
  await withAction(async () => {
    if ($('#update-message')) $('#update-message').textContent = 'Running git pull…';
    const res = await api('/api/system/update/apply', {
      method: 'POST',
      body: JSON.stringify({ allowDirty, restart: true })
    });
    if ($('#update-message')) $('#update-message').textContent = res.message || 'Update pulled; shutting down to restart…';
    if (res.restarting) {
      await waitForRestartReconnect();
    }
  });
};

const handleRestartService = async () => {
  const confirmed = await askConfirm({
    title: 'Shutdown and restart EMMA',
    message: 'Perform a complete shutdown and restart via ./run.sh? Active connections will briefly drop while EMMA restarts.',
    confirmLabel: 'Shutdown & restart'
  });
  if (!confirmed) return;
  await withAction(async () => {
    if ($('#update-message')) $('#update-message').textContent = 'Launching detached restart…';
    const res = await api('/api/system/restart', { method: 'POST', body: '{}' });
    if ($('#update-message')) $('#update-message').textContent = res.message || 'Restarting…';
    if (res.restarting) {
      await waitForRestartReconnect();
    }
  });
};

$('#overview-update-check-btn')?.addEventListener('click', handleCheckUpdates);
$('#update-check-btn')?.addEventListener('click', handleCheckUpdates);
$('#overview-update-apply-btn')?.addEventListener('click', handleApplyUpdates);
$('#update-apply-btn')?.addEventListener('click', handleApplyUpdates);
$('#restart-service-btn')?.addEventListener('click', handleRestartService);

async function refreshSandbox() {
  try {
    const [statusData, auditData] = await Promise.all([
      api('/api/sandbox'),
      api('/api/sandbox/audit?limit=15')
    ]);
    state.sandbox = statusData;
    state.sandboxAudit = auditData?.entries || [];
    renderSandbox();
  } catch (error) {
    const msg = $('#sandbox-message');
    if (msg) msg.textContent = error.message;
  }
}

function renderSandbox() {
  const sb = state.sandbox;
  if (!sb) return;
  const host = sb.host || {};
  const hostFlags = host.flags || host;
  const flags = [
    hostFlags.isGvisor ? 'gVisor' : null,
    hostFlags.isTermux ? 'Termux' : null,
    hostFlags.isProot ? 'PRoot' : null,
    hostFlags.isWsl ? 'WSL' : null,
    hostFlags.isContainer ? 'container' : null,
    hostFlags.isRoot ? 'root' : 'non-root'
  ].filter(Boolean).join(' · ');
  const rec = sb.recommended || null;
  if ($('#sandbox-host-os')) $('#sandbox-host-os').textContent = host.distro || host.family || 'Linux';
  if ($('#sandbox-host-flags')) $('#sandbox-host-flags').textContent = flags || 'Linux host';
  if ($('#sandbox-backend-name')) $('#sandbox-backend-name').textContent = rec?.backend || 'none';
  if ($('#sandbox-isolation-level')) $('#sandbox-isolation-level').textContent = rec?.isolationLevel || 'unknown';
  if ($('#sandbox-env-count')) $('#sandbox-env-count').textContent = String(Array.isArray(sb.environments) ? sb.environments.length : 0);
  if ($('#sandbox-proc-count')) $('#sandbox-proc-count').textContent = String(sb.activeProcesses ?? 0);
  const pill = $('#sandbox-health-pill');
  if (pill) {
    pill.textContent = sb.initialized && rec?.backend ? 'Ready' : 'Needs attention';
    pill.className = `state-pill ${sb.initialized && rec?.backend ? 'paired' : ''}`;
  }

  const backendList = $('#sandbox-backend-list');
  if (backendList) {
    backendList.replaceChildren();
    const backends = sb.backends || [];
    if (!backends.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = 'No backends discovered yet';
      backendList.append(empty);
    } else {
      for (const b of backends) {
        const row = document.createElement('div');
        row.className = 'event-row';
        const left = document.createElement('span');
        left.className = 'event-code';
        left.textContent = `${b.id} (${b.isolationLevel || 'unknown'})`;
        const mid = document.createElement('span');
        mid.className = 'event-message';
        mid.textContent = b.usable
          ? (b.limitations?.[0] || b.reason || 'Ready on this host')
          : `Unavailable: ${b.reason || 'binary or host capability missing'}`;
        const right = document.createElement('span');
        right.className = `state-pill ${b.usable ? 'paired' : ''}`;
        right.textContent = b.usable ? 'Ready' : 'Unavailable';
        row.append(left, mid, right);
        backendList.append(row);
      }
    }
  }

  const envList = $('#sandbox-env-list');
  if (envList) {
    envList.replaceChildren();
    const envs = sb.environments || [];
    if (!envs.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = 'No sandbox workspaces yet';
      envList.append(empty);
    } else {
      for (const env of envs) {
        const row = document.createElement('div');
        row.className = 'mini-event-row';
        const title = document.createElement('span');
        title.className = 'mini-event-code';
        title.textContent = `${env.id} · ${env.backend} (${env.isolationLevel || 'unknown'})`;
        const actions = document.createElement('span');
        const diagBtn = document.createElement('button');
        diagBtn.type = 'button';
        diagBtn.className = 'button secondary small';
        diagBtn.textContent = 'Diagnose';
        diagBtn.addEventListener('click', () => withAction(async () => {
          const out = await api(`/api/sandbox/environments/${encodeURIComponent(env.id)}/diagnose`, { method: 'POST', body: '{}' });
          say(out.ok ? `${env.id}: healthy` : `${env.id}: ${out.issues?.length || 1} issue(s)`, !out.ok);
        }));
        actions.append(diagBtn);
        row.append(title, actions);
        envList.append(row);
      }
    }
  }

  const auditList = $('#sandbox-audit-list');
  if ($('#sandbox-audit-count')) $('#sandbox-audit-count').textContent = `${state.sandboxAudit.length} entries`;
  if (auditList) {
    auditList.replaceChildren();
    if (!state.sandboxAudit.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = 'No sandbox audit events yet';
      auditList.append(empty);
    } else {
      for (const entry of state.sandboxAudit.slice(0, 8)) {
        const row = document.createElement('div');
        row.className = 'mini-event-row';
        const code = document.createElement('span');
        code.className = 'mini-event-code';
        code.textContent = `${entry.action || 'event'} · ${entry.outcome || 'ok'}`;
        const time = document.createElement('time');
        time.className = 'mini-event-time';
        const stamp = entry.at || entry.timestamp;
        time.textContent = stamp ? new Date(stamp).toLocaleTimeString() : '—';
        row.append(code, time);
        auditList.append(row);
      }
    }
  }
}

async function refreshResources({ query = '', category = '' } = {}) {
  try {
    const [statusData, skillsData, discoverData, reposData] = await Promise.all([
      api('/api/resources'),
      api('/api/resources/skills'),
      api(`/api/resources/discover?q=${encodeURIComponent(query)}&category=${encodeURIComponent(category)}&limit=20`),
      api('/api/resources/repos')
    ]);
    state.resources = statusData;
    state.resourceSkills = skillsData?.skills || [];
    state.resourceResults = discoverData?.results || [];
    state.resourceRepos = reposData?.repositories || [];
    state.resourceDirectories = reposData?.directories || [];
    renderResources();
  } catch (error) {
    const msg = $('#resources-message');
    if (msg) msg.textContent = error.message;
  }
}

async function searchSkillReposUi({ query = '', domain = '' } = {}) {
  const msg = $('#resources-repos-message');
  if (msg) msg.textContent = 'Searching curated catalog and GitHub…';
  try {
    const data = await api(`/api/resources/repos?q=${encodeURIComponent(query)}&domain=${encodeURIComponent(domain)}&live=1&limit=24`);
    state.resourceRepos = data?.repositories || [];
    state.resourceDirectories = data?.directories || [];
    if (msg) {
      msg.textContent = data?.rateLimited
        ? 'GitHub API rate limit hit — showing seed repositories & directories.'
        : `Found ${state.resourceRepos.length} repositories and ${state.resourceDirectories.length} directories.`;
    }
    renderResources();
  } catch (error) {
    if (msg) msg.textContent = error.message;
  }
}

function renderResources() {
  const rs = state.resources;
  if (rs) {
    if ($('#resources-total-count')) $('#resources-total-count').textContent = String(rs.stats?.total ?? 0);
    if ($('#resources-skill-count')) $('#resources-skill-count').textContent = String(state.resourceSkills.length);
    if ($('#resources-source-count')) $('#resources-source-count').textContent = String((rs.sources || []).length);
    if ($('#resources-sandbox-link')) $('#resources-sandbox-link').textContent = rs.sandboxIntegrated ? 'Connected' : 'Standalone';
  }
  if ($('#resources-search-count')) $('#resources-search-count').textContent = `${state.resourceResults.length} matches`;

  const resultsEl = $('#resources-results-list');
  if (resultsEl) {
    resultsEl.replaceChildren();
    if (!state.resourceResults.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = 'No matching resources found';
      resultsEl.append(empty);
    } else {
      for (const item of state.resourceResults.slice(0, 15)) {
        const row = document.createElement('div');
        row.className = 'event-row';
        const name = document.createElement('span');
        name.className = 'event-code';
        name.textContent = `${item.name || item.id} · ${item.category || 'resource'}`;
        const detail = document.createElement('span');
        detail.className = 'event-message';
        const summary = item.description || item.llmsTxtUrl || item.docsUrl || item.officialUrl || item.repositoryUrl || item.url || '';
        detail.textContent = summary ? `${summary} [${item.provenance || 'unknown'}]` : `[${item.provenance || 'unknown'}]`;
        const rec = document.createElement('span');
        rec.className = 'state-pill';
        rec.textContent = item.evaluation?.recommendation || item.domain || 'catalog';
        row.append(name, detail, rec);
        resultsEl.append(row);
      }
    }
  }

  const reposEl = $('#resources-repos-list');
  const combinedRepos = [...state.resourceRepos, ...state.resourceDirectories];
  if ($('#resources-repos-count')) {
    $('#resources-repos-count').textContent = `${state.resourceRepos.length} repos · ${state.resourceDirectories.length} dirs`;
  }
  if (reposEl) {
    reposEl.replaceChildren();
    if (!combinedRepos.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = 'No skill repositories match this filter';
      reposEl.append(empty);
    } else {
      for (const repo of combinedRepos.slice(0, 18)) {
        const row = document.createElement('div');
        row.className = 'event-row';
        const title = document.createElement('span');
        title.className = 'event-code';
        title.textContent = repo.name || repo.id;
        const detail = document.createElement('span');
        detail.className = 'event-message';
        detail.textContent = `${repo.description || repo.repositoryUrl || repo.officialUrl || ''} [${repo.category === 'skill_directory' ? 'index-directory' : (repo.provenance || 'github')}]`;
        const badge = document.createElement('span');
        badge.className = 'state-pill';
        badge.textContent = repo.domain || (repo.category === 'skill_directory' ? 'directory' : 'skills');
        row.append(title, detail, badge);
        reposEl.append(row);
      }
    }
  }

  const skillsEl = $('#resources-skills-list');
  if (skillsEl) {
    skillsEl.replaceChildren();
    if (!state.resourceSkills.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = 'No external skills adopted yet';
      skillsEl.append(empty);
    } else {
      for (const sk of state.resourceSkills) {
        const row = document.createElement('div');
        row.className = 'mini-event-row';
        const label = document.createElement('span');
        label.className = 'mini-event-code';
        label.textContent = `${sk.name || sk.id}${sk.sourceRepo ? ` · ${sk.sourceRepo}` : ''}`;
        const meta = document.createElement('span');
        meta.className = 'mini-event-time';
        const parts = [];
        parts.push(sk.active === false ? 'inactive' : 'active');
        if (sk.license) parts.push(sk.license);
        else if (sk.domain) parts.push(sk.domain);
        meta.textContent = parts.join(' · ');
        row.append(label, meta);
        skillsEl.append(row);
      }
    }
  }

  const secEl = $('#resources-security-list');
  if (secEl && state.securityReport) {
    secEl.replaceChildren();
    const report = state.securityReport;
    const tools = Array.isArray(report.scanners) || Array.isArray(report.tools)
      ? (report.scanners || report.tools)
      : [
          ...(Array.isArray(report.availableScanners) ? report.availableScanners.map(id => ({ name: id, available: true })) : []),
          ...(Array.isArray(report.unavailableScanners) ? report.unavailableScanners.map(id => ({ name: id, available: false })) : [])
        ];
    if (!tools.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state compact';
      empty.textContent = report.note || 'Defensive security scan completed.';
      secEl.append(empty);
    } else {
      for (const t of tools) {
        const row = document.createElement('div');
        row.className = 'mini-event-row';
        const label = document.createElement('span');
        label.className = 'mini-event-code';
        label.textContent = t.name || t.id;
        const badge = document.createElement('span');
        badge.className = `state-pill ${t.available ? 'paired' : ''}`;
        badge.textContent = t.available ? 'Available' : 'Missing';
        row.append(label, badge);
        secEl.append(row);
      }
    }
  }
}

$('#sandbox-discover-btn')?.addEventListener('click', () => withAction(async () => {
  await api('/api/sandbox/discover', { method: 'POST', body: '{}' });
  await refreshSandbox();
  say('Sandbox capabilities refreshed');
}));

$('#sandbox-repair-btn')?.addEventListener('click', () => withAction(async () => {
  const out = await api('/api/sandbox/environments/default/repair', { method: 'POST', body: JSON.stringify({ dryRun: false }) }).catch(async () => api('/api/sandbox/discover', { method: 'POST', body: '{}' }));
  await refreshSandbox();
  say(out?.ok === false ? 'Sandbox repair reported issues' : 'Sandbox checked & refreshed');
}));

$('#sandbox-create-form')?.addEventListener('submit', event => {
  event.preventDefault();
  withAction(async () => {
    const id = $('#sandbox-new-id')?.value?.trim() || undefined;
    const backend = $('#sandbox-new-backend')?.value || 'auto';
    const created = await api('/api/sandbox/environments', {
      method: 'POST',
      body: JSON.stringify({ ...(id ? { id } : {}), backend })
    });
    if ($('#sandbox-new-id')) $('#sandbox-new-id').value = '';
    if ($('#sandbox-message')) $('#sandbox-message').textContent = `Created "${created.id}" (${created.backend})`;
    await refreshSandbox();
    say(`Workspace "${created.id}" ready`);
  });
});

$('#resources-search-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const query = $('#resources-query-input')?.value?.trim() || '';
  const category = $('#resources-category-select')?.value || '';
  refreshResources({ query, category });
});

$('#resources-repos-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const query = $('#resources-repos-query')?.value?.trim() || '';
  const domain = $('#resources-repos-domain')?.value || '';
  searchSkillReposUi({ query, domain });
});

$('#resources-check-updates-btn')?.addEventListener('click', () => withAction(async () => {
  const out = await api('/api/resources/skills/check-updates', { method: 'POST', body: '{}' });
  say(`Checked ${out.checked || 0} remote skill(s) · ${out.updatesAvailable || 0} update(s) available`);
}));

$('#resources-security-btn')?.addEventListener('click', () => withAction(async () => {
  state.securityReport = await api('/api/resources/security', { method: 'POST', body: '{}' });
  renderResources();
  say('Defensive security check complete');
}));

$('#resources-cleanup-btn')?.addEventListener('click', () => withAction(async () => {
  const out = await api('/api/resources/cleanup', { method: 'POST', body: '{}' });
  await refreshResources();
  say(`Cleaned ${out.removed || 0} expired cache entries`);
}));

function renderBaileysLibrary() {
  const lib = state.baileysLib;
  const pill = $('#baileys-lib-pkg-pill');
  if (pill) {
    pill.textContent = lib.installed
      ? `${lib.name || 'gitplog'} v${lib.version || '?'} · ${lib.totalFiles || 0} files`
      : 'Not installed';
  }
  const bindingsEl = $('#awareness-bindings');
  if (bindingsEl && lib.toolsAwareness?.rawBaileys?.bindings) {
    bindingsEl.textContent = lib.toolsAwareness.rawBaileys.bindings.slice(0, 12).join(', ') + (lib.toolsAwareness.rawBaileys.bindings.length > 12 ? ', …' : '');
  }
  const boundaryEl = $('#awareness-boundary');
  if (boundaryEl && lib.toolsAwareness?.rawBaileys?.boundary) {
    boundaryEl.textContent = lib.toolsAwareness.rawBaileys.boundary;
  }
  const listEl = $('#baileys-lib-file-list');
  if (!listEl) return;
  listEl.replaceChildren();
  const files = Array.isArray(lib.files) ? lib.files : [];
  if (!files.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state compact';
    empty.textContent = lib.installed ? 'No matching files found.' : 'Installed Baileys library not found.';
    listEl.appendChild(empty);
    return;
  }
  for (const file of files) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'baileys-lib-file-item';
    btn.setAttribute('role', 'listitem');
    if (file.path === lib.currentPath) btn.classList.add('active');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'baileys-lib-file-name';
    nameSpan.textContent = file.path;
    const sizeSpan = document.createElement('span');
    sizeSpan.className = 'baileys-lib-file-size tabular';
    sizeSpan.textContent = file.size >= 1024 ? `${(file.size / 1024).toFixed(1)}k` : `${file.size}B`;
    btn.appendChild(nameSpan);
    btn.appendChild(sizeSpan);
    btn.addEventListener('click', () => openBaileysLibraryFile(file.path, 1));
    listEl.appendChild(btn);
  }
}

async function refreshBaileysLibrary({ query = '' } = {}) {
  try {
    const q = query || $('#baileys-lib-search')?.value?.trim() || '';
    const qs = q ? `?q=${encodeURIComponent(q)}&limit=400` : '?limit=400';
    const data = await api(`/api/baileys/library${qs}`);
    state.baileysLib = {
      ...state.baileysLib,
      installed: Boolean(data.installed),
      name: data.name || null,
      version: data.version || null,
      totalFiles: Number(data.totalFiles || 0),
      files: Array.isArray(data.files) ? data.files : [],
      toolsAwareness: data.toolsAwareness || null
    };
    renderBaileysLibrary();
    if (!state.baileysLib.currentPath && state.baileysLib.installed) {
      const preferred = state.baileysLib.files.find(f => f.path === 'lib/index.d.ts') || state.baileysLib.files.find(f => f.path === 'lib/index.js') || state.baileysLib.files[0];
      if (preferred) openBaileysLibraryFile(preferred.path, 1);
    }
  } catch (err) {
    const pill = $('#baileys-lib-pkg-pill');
    if (pill) pill.textContent = 'Unavailable';
    const codeEl = $('#baileys-lib-code');
    if (codeEl) codeEl.textContent = `Could not load Baileys library: ${err.message}`;
  }
}

async function openBaileysLibraryFile(relPath, startLine = 1) {
  const safeStart = Math.max(1, Number(startLine) || 1);
  const endLine = safeStart + 249;
  try {
    const data = await api(`/api/baileys/library/file?path=${encodeURIComponent(relPath)}&startLine=${safeStart}&endLine=${endLine}`);
    state.baileysLib.currentPath = data.path;
    state.baileysLib.startLine = data.startLine;
    state.baileysLib.endLine = data.endLine;
    state.baileysLib.totalLines = data.totalLines;
    const pathEl = $('#baileys-lib-current-path');
    if (pathEl) pathEl.textContent = `node_modules/${data.packageName}/${data.path}`;
    const lineInfo = $('#baileys-lib-line-info');
    if (lineInfo) lineInfo.textContent = `Lines ${data.startLine}–${data.endLine} / ${data.totalLines}`;
    const codeEl = $('#baileys-lib-code');
    if (codeEl) codeEl.textContent = data.content || '(empty file)';
    const prevBtn = $('#baileys-lib-prev');
    if (prevBtn) prevBtn.disabled = data.startLine <= 1;
    const nextBtn = $('#baileys-lib-next');
    if (nextBtn) nextBtn.disabled = data.endLine >= data.totalLines;
    const copyBtn = $('#baileys-lib-copy');
    if (copyBtn) copyBtn.disabled = false;
    renderBaileysLibrary();
  } catch (err) {
    say(err.message, true);
  }
}

$('#baileys-lib-filter-form')?.addEventListener('submit', event => {
  event.preventDefault();
  refreshBaileysLibrary({ query: $('#baileys-lib-search')?.value?.trim() || '' });
});
$('#baileys-lib-refresh')?.addEventListener('click', () => refreshBaileysLibrary());
$('#baileys-lib-prev')?.addEventListener('click', () => {
  if (!state.baileysLib.currentPath) return;
  openBaileysLibraryFile(state.baileysLib.currentPath, Math.max(1, state.baileysLib.startLine - 250));
});
$('#baileys-lib-next')?.addEventListener('click', () => {
  if (!state.baileysLib.currentPath) return;
  openBaileysLibraryFile(state.baileysLib.currentPath, state.baileysLib.endLine + 1);
});
$('#baileys-lib-copy')?.addEventListener('click', async () => {
  const pkg = state.baileysLib.name || 'gitplog';
  const rel = state.baileysLib.currentPath;
  if (!rel) return;
  try {
    await navigator.clipboard.writeText(`node_modules/${pkg}/${rel}`);
    say('Path copied');
  } catch {
    say('Could not copy path', true);
  }
});

$('#refresh-button').addEventListener('click', () => Promise.all([refreshStatus(), refreshSessions(), refreshAllowlist(), refreshSettings(), refreshSecrets(), refreshActivity(), refreshUpdateStatus(), refreshSandbox(), refreshResources(), refreshBaileysLibrary()]));
$('#activity-refresh').addEventListener('click', refreshActivity);
$('#current-time').textContent = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

navigateTo(routeFromHash(), { updateHash: !location.hash });
await Promise.all([refreshStatus(), refreshSessions(), refreshAllowlist(), refreshSettings(), refreshSecrets(), refreshActivity(), refreshUpdateStatus(), refreshSandbox(), refreshResources(), refreshBaileysLibrary()]);

let sseOpen = false;
const refreshCoalesce = new Map();
function scheduleRefresh(key, fn, delayMs = 60) {
  if (refreshCoalesce.has(key)) return;
  refreshCoalesce.set(key, setTimeout(() => {
    refreshCoalesce.delete(key);
    fn().catch(() => {});
  }, delayMs));
}

if (typeof EventSource === 'function') {
  const es = new EventSource('/api/events');
  es.addEventListener('ready', () => { sseOpen = true; });
  es.onopen = () => { sseOpen = true; };
  es.onerror = () => { sseOpen = false; };
  es.addEventListener('status', () => {
    scheduleRefresh('status', () => Promise.all([refreshStatus(), refreshSettings()]));
  });
  es.addEventListener('pairing', () => {
    scheduleRefresh('pairing', () => Promise.all([refreshStatus(), refreshSessions()]));
  });
  es.addEventListener('sessions', () => {
    scheduleRefresh('sessions', () => Promise.all([refreshSessions(), refreshStatus()]));
  });
  es.addEventListener('activity', () => {
    scheduleRefresh('activity', refreshActivity);
  });
}

let pollTick = 0;
setInterval(() => {
  pollTick += 1;
  if (sseOpen && pollTick % 6 !== 0) return;
  refreshStatus();
  refreshActivity();
  if (pollTick % 2 === 0) refreshSessions();
}, 8000);
