'use strict';
/* global api, h, $, fill, fmtBytes, fmtKb, fmtDate, ago, since, toast, safe, openModal, closeModal, confirmBox */

// ---------- state ----------
const state = {
  servers: [],
  page: { name: 'home' },
  jobs: new Map(),
  scanStep: null,
};

async function loadServers() {
  state.servers = (await safe(() => api.call('servers:list'))) || [];
  renderSide();
}

function go(page) {
  state.page = page;
  renderSide();
  render();
}

// ---------- sidebar ----------
function serverStatus(s) {
  if (s.running) return 'running';
  return s.lastRun ? s.lastRun.status : '';
}

function renderSide() {
  const list = $('#serverList');
  fill(list, ...state.servers.map((s) => h('a', {
    class: state.page.name === 'server' && state.page.id === s.id ? 'active' : '',
    onclick: () => go({ name: 'server', id: s.id, tab: state.page.id === s.id ? state.page.tab : 'what' }),
  }, h('span', { class: `dot ${serverStatus(s)}` }),
  h('div', { class: 'name' }, s.name, h('div', { class: 'sub' }, s.lastRun ? `Backup ${ago(s.lastRun.at)}` : 'No backup yet')))));
  for (const a of document.querySelectorAll('.side-nav a')) a.classList.toggle('active', a.dataset.page === state.page.name);
  const running = [...state.jobs.values()].filter((j) => j.state === 'running').length;
  const badge = $('#activityBadge');
  badge.textContent = running;
  badge.classList.toggle('hidden', !running);
}

// ---------- pages ----------
function render() {
  const main = $('#main');
  const p = state.page;
  if (p.name === 'server') return renderServer(main, p.id);
  if (p.name === 'backups') return renderBackups(main);
  if (p.name === 'activity') return renderActivity(main);
  if (p.name === 'settings') return renderSettings(main);
  return renderHome(main);
}

function renderHome(main) {
  if (state.servers.length) return go({ name: 'server', id: state.servers[0].id, tab: 'what' });
  fill(main, h('div', { class: 'empty' },
    h('img', { src: '../assets/icon.png', width: 72, height: 72, alt: '' }),
    h('h1', {}, 'Never lose your server data again'),
    h('p', {}, 'Add your VPS. ServerSnap finds your websites, Docker projects and databases, copies them to this PC, and can put everything back on any new server.'),
    h('button', { class: 'btn primary', onclick: () => serverModal() }, '+ Add your first server')));
}

// ----- server page -----
async function renderServer(main, id) {
  const data = await safe(() => api.call('servers:get', id));
  if (!data) return go({ name: 'home' });
  if (state.page.name !== 'server' || state.page.id !== id) return;
  const { server: s, scan } = data;
  const tab = state.page.tab || 'what';
  const last = s.lastRun;
  fill(main, 
    h('div', { class: 'head' },
      h('div', { class: 'grow' }, h('h1', {}, s.name),
        h('div', { class: 'meta' }, `${s.username}@${s.host}:${s.port}`,
          last ? h('span', { class: `pill ${last.status}` }, `last backup ${ago(last.at)} · ${last.status}`) : h('span', { class: 'pill' }, 'no backup yet'),
          s.nextRun ? h('span', { class: 'pill' }, `next: ${fmtDate(s.nextRun)}`) : null)),
      h('button', { class: 'btn', onclick: () => testServer(s.id) }, 'Test connection'),
      h('button', { class: 'btn', onclick: () => serverModal(s) }, 'Edit'),
      h('button', { class: 'btn primary', disabled: s.running, onclick: () => startBackup(s.id) }, s.running ? 'Running…' : 'Back up now')),
    last && last.status === 'failed' && last.error ? h('div', { class: 'note bad' }, `Last backup failed: ${last.error}`) : null,
    h('div', { class: 'tabs' },
      ...[['what', 'What to back up'], ['docker', 'Docker'], ['db', 'Database'], ['deploy', `Deploy${(s.deploys || []).length ? ` (${s.deploys.length})` : ''}`], ['security', 'Security'], ['doctor', 'Site Doctor'], ['clients', `Customers${(s.clients || []).length ? ` (${s.clients.length})` : ''}`], ['schedule', 'Schedule & storage']]
        .map(([k, label]) => h('a', { class: tab === k ? 'active' : '', onclick: () => { state.page.tab = k; render(); } }, label))),
    tab === 'what' ? whatTab(s, scan) : tab === 'docker' ? dockerTab(s) : tab === 'db' ? dbTab(s) : tab === 'deploy' ? deployTab(s) : tab === 'security' ? securityTab(s) : tab === 'doctor' ? doctorTab(s) : tab === 'clients' ? clientsTab(s) : scheduleTab(s));
}

function whatTab(s, scan) {
  if (state.scanStep && state.scanStep.id === s.id) {
    return h('div', { class: 'card' }, h('h2', {}, 'Looking at your server…'), h('div', { class: 'muted' }, state.scanStep.step), h('div', { class: 'bar indeterminate' }, h('i')));
  }
  if (!scan) {
    return h('div', { class: 'card empty' }, h('h1', {}, 'Scan this server'),
      h('p', {}, 'ServerSnap will look for Docker projects, volumes, databases and website folders. Nothing is changed on the server.'),
      h('button', { class: 'btn primary', onclick: () => runScan(s.id) }, 'Scan now'));
  }
  const sel = scan.selected;
  const setChoice = (kind, itemId, defaultOn) => async (e) => {
    const v = await safe(() => api.call('selection:set', s.id, kind, itemId, e.target.checked, defaultOn));
    if (v) render();
  };
  const estimate = scan.folders.filter((f) => sel.folders.includes(f.path) && !f.coveredBy).reduce((a, f) => a + (f.sizeKb || 0), 0) +
    scan.volumes.filter((v) => sel.volumes.includes(v.name)).reduce((a, v) => a + (v.sizeKb || 0), 0);
  const dk = scan.docker;

  const dbRows = scan.databases.map((d) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: sel.databases.includes(d.id), onchange: setChoice('db', d.id, d.on) }),
    h('div', { class: 't' }, h('b', {}, d.label), d.running ? null : h('span', { class: 'pill warn' }, 'stopped'),
      h('div', { class: 'muted small' }, d.where === 'docker' ? `Safe database copy (dump)${d.project ? ` · project ${d.project}` : ''}` : 'Installed directly on the server · safe database copy (dump)'))));
  // Volumes grouped per Docker project, so each customer's data sits together.
  const projectOf = new Map(scan.projects.flatMap((p) => p.services.map((x) => [x.container, p.name])));
  const volGroups = new Map();
  for (const v of scan.volumes) {
    const k = v.project || (v.db && v.db.project) || v.usedBy.map((c) => projectOf.get(c)).find(Boolean) || '';
    if (!volGroups.has(k)) volGroups.set(k, []);
    volGroups.get(k).push(v);
  }
  const volRows = [...volGroups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b)).flatMap((k) => [
    h('div', { class: 'group-head' }, k || 'Not in a project',
      h('span', { class: 'muted small' }, ` · ${fmtKb(volGroups.get(k).reduce((a, v) => a + (v.sizeKb || 0), 0))}`)),
    ...volGroups.get(k).map(volRow)]);
  function volRow(v) { return h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: sel.volumes.includes(v.name), onchange: setChoice('volume', v.name, v.on) }),
    h('div', { class: 't' }, h('b', {}, v.anonymous ? `unnamed volume ${v.name.slice(0, 12)}` : v.name),
      h('div', { class: 'muted small' },
        v.db ? 'Database files. The database copy above is the safe version; this raw copy is a spare.' :
          v.usedBy.length ? `Used by ${v.usedBy.join(', ')}` : 'Not used by any container right now')),
    h('span', { class: 'size' }, fmtKb(v.sizeKb))); }
  const folderRows = scan.folders.map((f) => h('div', { class: 'check' },
    h('input', { type: 'checkbox', checked: sel.folders.includes(f.path), onchange: setChoice('folder', f.path, f.on) }),
    h('div', { class: 't' }, h('b', { class: 'mono' }, f.path),
      h('div', { class: 'muted small' }, f.reason, f.coveredBy ? ` · already included in ${f.coveredBy}` : '')),
    h('span', { class: 'size' }, fmtKb(f.sizeKb)),
    f.custom ? h('button', { class: 'btn small ghost', onclick: async () => { if (await safe(() => api.call('selection:removeFolder', s.id, f.path))) render(); } }, 'Remove') : null));

  const addInput = h('input', { type: 'text', placeholder: '/path/on/server, e.g. /home/app/uploads' });
  const addFolder = async () => {
    const p = addInput.value.trim();
    if (!p) return;
    if (await safe(() => api.call('selection:addFolder', s.id, p))) render();
  };
  addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addFolder(); });
  const excludes = h('textarea', { placeholder: 'node_modules\n*.log\ncache' }, (scan.selected.excludes || []).join('\n'));
  excludes.addEventListener('change', () => safe(() => api.call('selection:excludes', s.id, excludes.value.split('\n')), 'Saved'));

  return h('div', {},
    h('div', { class: 'card' }, h('div', { class: 'row' },
      h('div', { class: 'stat', style: 'flex:1' },
        h('div', {}, h('b', {}, scan.host.os || '—'), h('span', {}, scan.host.hostname)),
        h('div', {}, h('b', {}, dk.version ? `Docker ${dk.version}` : dk.installed ? 'Docker (no access)' : 'No Docker'), h('span', {}, dk.compose ? `Compose ${dk.compose}` : '')),
        h('div', {}, h('b', {}, scan.host.diskFreeKb ? fmtKb(scan.host.diskFreeKb) : '—'), h('span', {}, 'free on server')),
        h('div', {}, h('b', {}, estimate ? `~${fmtKb(estimate)}` : '—'), h('span', {}, 'selected (before compression)'))),
      h('div', {}, h('div', { class: 'muted small' }, `Scanned ${ago(scan.scannedAt)}`),
        h('button', { class: 'btn small', onclick: () => runScan(s.id) }, 'Scan again'))),
      scan.warnings.map((w) => h('div', { class: 'note' }, w)),
      h('div', { class: 'note info' }, 'Anything new that appears on the server later (a new project, volume or database) is included automatically.')),
    h('div', { class: 'card' }, h('h2', {}, `Databases (${scan.databases.length})`),
      dbRows.length ? dbRows : h('div', { class: 'muted' }, 'No databases found.')),
    dk.version ? h('div', { class: 'card' }, h('h2', {}, `Docker volumes (${scan.volumes.length})`),
      volRows.length ? volRows : h('div', { class: 'muted' }, 'No volumes found.')) : null,
    h('div', { class: 'card' }, h('h2', {}, 'Folders and files'), folderRows,
      h('div', { class: 'row', style: 'margin-top:12px' }, h('div', { style: 'flex:1' }, addInput), h('button', { class: 'btn', onclick: addFolder }, 'Add folder'))),
    h('div', { class: 'card' }, h('h2', {}, 'Skip these files'),
      h('div', { class: 'muted small', style: 'margin-bottom:8px' }, 'One name or pattern per line. They are left out of every folder. Saved when you click outside the box.'),
      excludes));
}

function scheduleTab(s) {
  const sch = s.schedule || {};
  const enabled = h('input', { type: 'checkbox', checked: sch.enabled });
  const every = h('select', {}, ...[['hourly', 'Every hour'], ['every6h', 'Every 6 hours'], ['every12h', 'Every 12 hours'], ['daily', 'Every day'], ['weekly', 'Every week']]
    .map(([v, l]) => h('option', { value: v, selected: (sch.every || 'daily') === v }, l)));
  const time = h('input', { type: 'time', value: sch.time || '03:00' });
  const weekday = h('select', {}, ...['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    .map((d, i) => h('option', { value: i, selected: (sch.weekday ?? 1) === i }, d)));
  const keep = h('input', { type: 'number', min: 1, max: 365, value: s.keep || 7, style: 'width:90px' });
  const dest = h('input', { type: 'text', value: s.backupRoot || '', placeholder: 'Default folder (see Settings)' });
  const timeField = h('label', { class: 'field' }, 'At', time);
  const dayField = h('label', { class: 'field' }, 'On', weekday);
  const sync = () => {
    timeField.classList.toggle('hidden', !['daily', 'weekly'].includes(every.value));
    dayField.classList.toggle('hidden', every.value !== 'weekly');
  };
  every.addEventListener('change', sync);
  sync();
  const save = async () => {
    const v = await safe(() => api.call('servers:save', {
      id: s.id, keep: Number(keep.value), backupRoot: dest.value.trim() || null,
      schedule: { enabled: enabled.checked, every: every.value, time: time.value || '03:00', weekday: Number(weekday.value) },
    }), 'Saved');
    if (v) { await loadServers(); render(); }
  };
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Automatic backups'),
      h('label', { class: 'check' }, enabled, h('div', { class: 't' }, h('b', {}, 'Back up automatically'),
        h('div', { class: 'muted small' }, 'Runs while ServerSnap is open or in the tray (bottom-right of the taskbar). If the PC was off, it runs as soon as it is back on.'))),
      h('div', { class: 'grid2', style: 'margin-top:12px' }, h('label', { class: 'field' }, 'How often', every), timeField, dayField),
      s.nextRun ? h('div', { class: 'muted small', style: 'margin-top:10px' }, `Next backup: ${fmtDate(s.nextRun)}`) : null),
    h('div', { class: 'card' }, h('h2', {}, 'Where backups are kept'),
      h('div', { class: 'grid2' },
        h('label', { class: 'field' }, 'Keep the newest', h('div', { class: 'row' }, keep, h('span', { class: 'muted' }, 'backups (older ones are deleted)'))),
        h('label', { class: 'field' }, 'Backup folder on this PC', h('div', { class: 'row' }, h('div', { style: 'flex:1' }, dest),
          h('button', { class: 'btn', onclick: async () => { const p = await safe(() => api.call('dialog:folder', 'Where to keep backups')); if (p) dest.value = p; } }, 'Choose…')))),
      h('div', { class: 'note info' }, 'Tip: choose a folder on another drive, or one synced to Google Drive / OneDrive / Dropbox, so a copy is also kept off this PC.')),
    h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: save }, 'Save')));
}

// ----- Docker dashboard -----
// state.docker = { serverId, data, sel, loading, error, busy }
let dockerTimer = null;

function dockerTab(s) {
  const box = h('div', { id: 'dockerBox' });
  const d = state.docker;
  if (!d || d.serverId !== s.id) {
    state.docker = { serverId: s.id, data: null, sel: null, loading: false, error: null, busy: null, pick: { containers: new Set(), images: new Set(), volumes: new Set() } };
  }
  drawDocker(box);
  loadDocker(s.id, !state.docker.data || !state.docker.data.usageAt);
  return box;
}

async function loadDocker(serverId, withUsage) {
  const d = state.docker;
  if (!d || d.serverId !== serverId || d.loading) return;
  d.loading = true;
  redrawDocker();
  try {
    d.data = await api.call('docker:get', serverId, false);
    d.error = null;
    redrawDocker();
    if (withUsage) {
      const full = await api.call('docker:get', serverId, true);
      if (state.docker === d) d.data = full;
    }
  } catch (err) {
    d.error = err.message;
  } finally {
    d.loading = false;
    redrawDocker();
  }
}

function redrawDocker() {
  const box = document.getElementById('dockerBox');
  if (box && state.page.name === 'server' && state.page.tab === 'docker') drawDocker(box);
}

// Refresh every 20 s while the Docker tab is on screen.
function startDockerTimer() {
  clearInterval(dockerTimer);
  dockerTimer = setInterval(() => {
    const d = state.docker;
    if (!document.hidden && d && !d.busy && state.page.name === 'server' && state.page.tab === 'docker' && state.page.id === d.serverId) loadDocker(d.serverId, true);
  }, 20000);
}

function healthDot(g) {
  if (!g.total) return '';
  return g.running === g.total ? 'ok' : g.running ? 'partial' : 'failed';
}

function summaryText(g) {
  return g.summary.map((x) => (x.role === 'cache' || x.sizeKb == null ? x.label : `${x.label} (${fmtKb(x.sizeKb)})`)).join(' · ') || 'no volumes';
}

function drawDocker(box) {
  const d = state.docker;
  const v = d.data;
  if (!v) {
    fill(box, d.error ? h('div', { class: 'card' }, h('div', { class: 'note bad' }, d.error), h('button', { class: 'btn', onclick: () => loadDocker(d.serverId, true) }, 'Try again'))
      : h('div', { class: 'card' }, h('h2', {}, 'Reading Docker on the server…'), h('div', { class: 'bar indeterminate' }, h('i'))));
    return;
  }
  if (!v.docker.installed) { fill(box, h('div', { class: 'card empty' }, h('h1', {}, 'Docker is not installed'), h('p', {}, 'This server has no Docker. Restore a backup with "Install Docker" ticked to set it up.'))); return; }
  if (!v.docker.access) { fill(box, h('div', { class: 'card' }, h('div', { class: 'note bad' }, 'Docker is installed but this login cannot use it. Log in as root or a sudo user.'))); return; }

  const groups = v.groups;
  const keys = [...groups.map((g) => g.name ?? ''), '#images', ...(v.unusedVolumes.length ? ['#volumes'] : [])];
  if (d.sel == null || !keys.includes(d.sel)) d.sel = keys[0];
  const all = groups.flatMap((g) => g.containers);
  const running = all.filter((c) => c.running).length;
  const hs = v.host;

  const top = h('div', { class: 'card' }, h('div', { class: 'row' },
    h('div', { class: 'stat', style: 'flex:1' },
      h('div', {}, h('b', {}, `Docker ${v.docker.version || ''}`), h('span', {}, `${groups.filter((g) => g.name).length} project(s)`)),
      h('div', {}, h('b', {}, `${running} / ${all.length}`), h('span', {}, 'containers running')),
      hs && hs.load && hs.load.length ? h('div', {}, h('b', {}, hs.load.map((x) => x.toFixed(2)).join('  ')), h('span', {}, `load${hs.cpus ? ` (${hs.cpus} CPU)` : ''}`)) : null,
      hs && hs.memTotalKb ? h('div', {}, h('b', {}, `${fmtKb(hs.memUsedKb)} / ${fmtKb(hs.memTotalKb)}`), h('span', {}, 'memory used')) : null,
      hs && hs.diskFreeKb ? h('div', {}, h('b', {}, fmtKb(hs.diskFreeKb)), h('span', {}, 'disk free')) : null),
    h('div', { class: 'row' },
      h('span', { class: 'muted small' }, d.loading ? 'Updating…' : v.usageAt ? `Updated ${ago(new Date(v.usageAt).toISOString())}` : ''),
      h('button', { class: 'btn small', disabled: d.loading, onclick: () => loadDocker(d.serverId, true) }, 'Refresh'))),
  d.error ? h('div', { class: 'note bad' }, d.error) : null);

  const item = (key, title, sub, dot, count) => h('a', { class: d.sel === key ? 'active' : '', onclick: () => { d.sel = key; drawDocker(box); } },
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, dot != null ? h('span', { class: `dot ${dot}` }) : null, h('b', { class: 'grow-1' }, title), count ? h('span', { class: 'muted small' }, count) : null),
    sub ? h('div', { class: 'small sub' }, sub) : null);
  const list = h('nav', { class: 'dk-list' },
    groups.map((g) => item(g.name ?? '', g.title, summaryText(g), healthDot(g), `${g.running}/${g.total}`)),
    item('#images', 'All images', `${v.images.length} image(s) · ${fmtBytes(v.images.reduce((a, i) => a + i.size, 0))}`, null),
    v.unusedVolumes.length ? item('#volumes', 'Unused volumes', `${v.unusedVolumes.length} volume(s) not used by any container`, null) : null);

  // Forget ticks for things that are gone (after a delete or a refresh).
  const keep = (set, ids) => { const live = new Set(ids); for (const x of [...set]) if (!live.has(x)) set.delete(x); };
  keep(d.pick.containers, all.map((c) => c.id));
  keep(d.pick.images, v.images.map((i) => i.id));
  keep(d.pick.volumes, v.unusedVolumes.map((x) => x.name));

  let detail;
  if (d.sel === '#images') detail = imagesPanel(v.images);
  else if (d.sel === '#volumes') detail = unusedVolumesPanel(v.unusedVolumes);
  else detail = groupPanel(groups.find((g) => (g.name ?? '') === d.sel));
  fill(box, top, h('div', { class: 'dk' }, list, h('div', { class: 'dk-detail' }, detail)));
  startDockerTimer();
}

function stateText(c) {
  if (c.state === 'running') return `Up ${since(c.startedAt)}${c.health ? ` (${c.health})` : ''}`;
  if (c.state === 'exited') return `Exited (${c.exitCode}) ${c.finishedAt ? `${since(c.finishedAt)} ago` : ''}`;
  if (c.state === 'restarting') return `Restarting (${c.restartCount} times)`;
  return c.state;
}

function statePill(c) {
  if (c.state === 'running') return c.health === 'unhealthy' ? 'warn' : 'ok';
  if (c.state === 'restarting' || c.state === 'paused') return 'warn';
  return 'bad';
}

function groupPanel(g) {
  const d = state.docker;
  const busy = d.busy;
  const s = state.servers.find((x) => x.id === d.serverId) || {};
  const client = g.name ? (s.clients || []).find((c) => c.project === g.name) : null;
  const picked = g.containers.filter((c) => d.pick.containers.has(c.id));
  const allBox = h('input', { type: 'checkbox', checked: picked.length && picked.length === g.containers.length, title: 'Select all',
    onchange: (e) => { for (const c of g.containers) if (e.target.checked) d.pick.containers.add(c.id); else d.pick.containers.delete(c.id); redrawDocker(); } });
  const rows = g.containers.map((c) => h('tr', { class: d.pick.containers.has(c.id) ? 'picked' : '' },
    h('td', { class: 'pick' }, pickBox(d.pick.containers, c.id)),
    h('td', {}, h('b', {}, c.name), h('div', { class: 'muted small' }, h('span', { class: 'mono', title: `Created ${since(c.createdAt)} ago` }, c.shortId), c.service ? ` · ${c.service}` : '')),
    h('td', {}, h('span', { class: 'mono', title: c.command }, c.image), c.dbKind ? h('span', { class: 'pill' }, 'database') : null),
    h('td', { class: 'nowrap' }, h('span', { class: `pill ${statePill(c)}`, style: 'margin-left:0' }, c.state), h('div', { class: 'muted small' }, stateText(c)),
      c.restartCount ? h('div', { class: 'muted small' }, `restarted ${c.restartCount}×`) : null,
      c.usage ? h('div', { class: 'muted small' }, `CPU ${c.usage.cpu} · ${String(c.usage.mem || '').split(' / ')[0]}`) : null),
    h('td', { class: 'mono small' }, c.ports.length ? c.ports.map((p) => h('div', {}, p)) : '—'),
    h('td', { class: 'actions' }, h('div', { class: 'acts' },
      h('button', { class: 'btn small', onclick: () => logsModal(c) }, 'Logs'),
      c.running ? h('button', { class: 'btn small', disabled: !!busy, onclick: () => dockerAction('restart', { container: c.id }, c.name) }, 'Restart')
        : h('button', { class: 'btn small primary', disabled: !!busy, onclick: () => dockerAction('start', { container: c.id }, c.name) }, 'Start'),
      c.running ? h('button', { class: 'btn small danger', disabled: !!busy, onclick: () => dockerAction('stop', { container: c.id }, c.name) }, 'Stop') : h('span'),
      h('button', { class: 'btn small danger', disabled: !!busy, title: 'Delete this container', onclick: () => deleteContainersModal(g, [c], false) }, 'Delete')))));
  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row' },
        h('div', { style: 'flex:1;min-width:200px' }, h('h2', { style: 'margin:0' }, g.title,
          h('span', { class: `pill ${healthDot(g) === 'ok' ? 'ok' : healthDot(g) === 'partial' ? 'warn' : 'bad'}` }, `${g.running} of ${g.total} running`)),
        g.workingDir ? h('div', { class: 'muted small mono', style: 'margin-top:4px' }, g.workingDir) : null),
        g.name ? [
          h('button', { class: 'btn small', disabled: !!busy, onclick: () => dockerAction('start', { project: g.name }, `all of ${g.name}`) }, 'Start all'),
          h('button', { class: 'btn small', disabled: !!busy, onclick: () => dockerAction('restart', { project: g.name }, `all of ${g.name}`) }, 'Restart all'),
          h('button', { class: 'btn small danger', disabled: !!busy, onclick: () => dockerAction('stop', { project: g.name }, `all of ${g.name}`) }, 'Stop all'),
          h('button', { class: 'btn small danger-fill', disabled: !!busy, onclick: () => deleteContainersModal(g, g.containers, true) }, 'Delete customer…')] : null),
      h('div', { class: 'chips' }, g.summary.length ? g.summary.map((x) => h('span', { class: `chip ${x.role}` }, x.label, x.sizeKb != null && x.role !== 'cache' ? h('i', {}, fmtKb(x.sizeKb)) : null)) : h('span', { class: 'muted small' }, 'No volumes')),
      busy ? h('div', { class: 'note info' }, busy) : null,
      g.name ? h('div', { class: 'row', style: 'margin-top:12px' },
        client ? h('span', { class: 'small' }, '👤 Customer access: ', h('b', {}, client.name), h('span', { class: 'muted' }, ` · ${client.scheduleText || `every day at ${client.time}`}`)) : h('span', { class: 'muted small' }, 'No customer access yet.'),
        h('button', { class: 'btn small', onclick: () => clientModal(s, g.name) }, client ? 'Change customer access' : 'Give this customer a download app')) : null),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'margin-bottom:6px' }, h('h2', { style: 'margin:0;flex:1' }, `Containers (${g.containers.length})`),
      picked.length ? h('button', { class: 'btn small danger-fill', disabled: !!busy, onclick: () => deleteContainersModal(g, picked, false) }, `Delete selected (${picked.length})`) : null),
      h('div', { class: 'table-wrap' }, h('table', { class: 'dk-table' }, h('thead', {}, h('tr', {}, h('th', { class: 'pick' }, allBox), ...['Name / ID', 'Image', 'Status', 'Ports', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows)))),
    g.volumes.length ? h('div', { class: 'card' }, h('h2', {}, `Volumes (${g.volumes.length})`), volumesTable(g.volumes)) : null,
    g.images.length ? h('div', { class: 'card' }, h('h2', {}, `Images (${g.images.length})`), imagesTable(g.images, false)) : null);
}

function volumesTable(vols, pick) {
  const what = { database: 'Database files', data: 'Data', cache: 'Cache', anonymous: 'Unnamed volume' };
  return h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, pick ? h('th', { class: 'pick' }) : null, ...['Volume', 'What', 'Size', 'Used by'].map((x) => h('th', {}, x)))),
    h('tbody', {}, vols.map((v) => h('tr', { class: pick && pick.has(v.name) ? 'picked' : '' },
      pick ? h('td', { class: 'pick' }, pickBox(pick, v.name)) : null,
      h('td', { class: 'mono' }, v.role === 'anonymous' ? v.name.slice(0, 12) : v.name),
      h('td', {}, what[v.role] || v.role, v.role === 'data' && v.label !== v.name ? h('span', { class: 'muted small' }, ` (${v.label})`) : null),
      h('td', { class: 'nowrap' }, v.sizeKb == null ? h('span', { class: 'muted' }, '…') : fmtKb(v.sizeKb)),
      h('td', { class: 'small' }, v.usedBy.length ? v.usedBy.map((u, i) => h('div', {}, u, h('span', { class: 'muted mono' }, ` → ${v.mountedAt[i]}`))) : h('span', { class: 'muted' }, 'nothing')))))));
}

// A tick box that adds / removes `key` in `set`.
function pickBox(set, key, disabled, title) {
  return h('input', { type: 'checkbox', checked: set.has(key), disabled: !!disabled, title,
    onchange: (e) => { if (e.target.checked) set.add(key); else set.delete(key); redrawDocker(); } });
}

function reportDelete(res, what) {
  const f = res.failed || [];
  if (!f.length) return toast(`Deleted ${res.removed} ${what}.`);
  toast(`Deleted ${res.removed} ${what}. ${f.length} not deleted: ${f.slice(0, 3).map((x) => `${x.name} (${x.error})`).join('; ')}`, true);
}

function imagesTable(images, showUse) {
  const pick = showUse ? state.docker.pick.images : null;
  return h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, pick ? h('th', { class: 'pick' }) : null, ...['Image', 'ID', 'Size', 'Created', ...(showUse ? ['Used by'] : [])].map((x) => h('th', {}, x)))),
    h('tbody', {}, images.map((i) => h('tr', { class: pick && pick.has(i.id) ? 'picked' : '' },
      pick ? h('td', { class: 'pick' }, pickBox(pick, i.id, i.usedBy.length, i.usedBy.length ? 'In use: delete its containers first' : 'Select')) : null,
      h('td', { class: 'mono' }, i.tags.length ? i.tags.join(', ') : h('span', { class: 'muted' }, '<none>')),
      h('td', { class: 'mono' }, i.shortId),
      h('td', { class: 'nowrap' }, fmtBytes(i.size)),
      h('td', { class: 'nowrap muted small' }, i.createdAt ? `${since(i.createdAt)} ago` : ''),
      showUse ? h('td', { class: 'small' }, i.usedBy.length ? i.usedBy.join(', ') : h('span', { class: 'pill warn', style: 'margin-left:0' }, 'not used')) : null)))));
}

function imagesPanel(images) {
  const d = state.docker;
  const unused = images.filter((i) => !i.usedBy.length);
  const picked = images.filter((i) => d.pick.images.has(i.id));
  const del = async () => {
    const size = fmtBytes(picked.reduce((a, i) => a + i.size, 0));
    if (!(await confirmBox(`Delete ${picked.length} image(s)?`, `${picked.map((i) => i.tags[0] || i.shortId).join(', ')} (${size}). This frees disk space. If a project needs one later, Docker downloads it again (your own built images are rebuilt from the project folder).`, 'Delete', true))) return;
    await deleteThings('docker:removeImages', picked.map((i) => i.id), 'image(s)');
  };
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { style: 'margin:0;flex:1' }, `All images (${images.length})`),
      unused.length ? h('button', { class: 'btn small', onclick: () => { for (const i of unused) d.pick.images.add(i.id); redrawDocker(); } }, `Select all unused (${unused.length})`) : null,
      picked.length ? h('button', { class: 'btn small danger-fill', disabled: !!d.busy, onclick: del }, `Delete selected (${picked.length})`) : null),
    unused.length ? h('div', { class: 'note info' }, `${unused.length} image(s) are not used by any container (${fmtBytes(unused.reduce((a, i) => a + i.size, 0))}). Images in use cannot be ticked: delete their containers first.`) : null,
    d.busy ? h('div', { class: 'note info' }, d.busy) : null,
    imagesTable(images, true));
}

function unusedVolumesPanel(vols) {
  const d = state.docker;
  const picked = vols.filter((v) => d.pick.volumes.has(v.name));
  const del = async () => {
    const size = fmtKb(picked.reduce((a, v) => a + (v.sizeKb || 0), 0)) || 'unknown size';
    if (!(await confirmBox(`Delete ${picked.length} volume(s)?`, `${size} of data. No container uses them, but whatever is inside is gone forever. Make a backup first if you are not sure.`, 'Delete forever', true))) return;
    await deleteThings('docker:removeVolumes', picked.map((v) => v.name), 'volume(s)');
  };
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { style: 'margin:0;flex:1' }, 'Volumes not used by any container'),
      h('button', { class: 'btn small', onclick: () => { for (const v of vols) d.pick.volumes.add(v.name); redrawDocker(); } }, `Select all (${vols.length})`),
      picked.length ? h('button', { class: 'btn small danger-fill', disabled: !!d.busy, onclick: del }, `Delete selected (${picked.length})`) : null),
    h('div', { class: 'muted small', style: 'margin-bottom:8px' }, 'Usually leftovers from old or rebuilt containers. "Unnamed" ones of 4 KB are empty.'),
    d.busy ? h('div', { class: 'note info' }, d.busy) : null,
    volumesTable(vols, d.pick.volumes));
}

async function deleteThings(channel, ids, what) {
  const d = state.docker;
  d.busy = `Deleting ${ids.length} ${what}…`;
  redrawDocker();
  try {
    const res = await api.call(channel, d.serverId, ids);
    d.data = res.view;
    reportDelete(res, what);
  } catch (err) {
    toast(err.message, true);
  } finally {
    d.busy = null;
    redrawDocker();
  }
}

// Delete some containers, or a whole customer (project). Data volumes only when ticked.
function deleteContainersModal(g, list, whole) {
  const d = state.docker;
  const names = new Set(list.map((c) => c.name));
  // its data: volumes only these containers use, and (whole customer) volumes nothing uses any more
  const dataVols = g.volumes.filter((v) => (v.usedBy.length && v.usedBy.every((u) => names.has(u))) || (whole && !v.usedBy.length && v.name));
  const onlyData = whole && !list.length;
  const s = state.servers.find((x) => x.id === d.serverId) || {};
  const client = whole && (s.clients || []).find((c) => c.project === g.name);
  const running = list.filter((c) => c.running).length;
  const withData = h('input', { type: 'checkbox', checked: onlyData, disabled: onlyData });
  const typed = h('input', { type: 'text', placeholder: g.name || '' });
  const okBtn = h('button', { class: 'btn primary danger-fill', disabled: whole }, whole ? `Delete ${g.name}` : `Delete ${list.length} container(s)`);
  const sync = () => {
    okBtn.disabled = whole && typed.value.trim().toLowerCase() !== String(g.name).toLowerCase();
    okBtn.textContent = (whole ? `Delete ${g.name}` : `Delete ${list.length} container(s)`) + (withData.checked ? ' + data' : '');
  };
  typed.addEventListener('input', sync);
  withData.addEventListener('change', sync);
  okBtn.addEventListener('click', async () => {
    if (okBtn.disabled) return;
    const target = whole ? { project: g.name } : { containers: list.map((c) => c.id) };
    const alsoData = withData.checked;
    closeModal();
    d.busy = `Deleting ${whole ? g.name : `${list.length} container(s)`}${alsoData ? ' and its data' : ''}…`;
    redrawDocker();
    try {
      const res = await api.call('docker:removeContainers', d.serverId, target, alsoData);
      d.data = res.view;
      for (const c of list) d.pick.containers.delete(c.id);
      const done = [res.removed ? `${res.removed} container(s)` : null, alsoData ? `${res.volumes} volume(s)` : null].filter(Boolean).join(' and ') || 'nothing';
      if (res.failed.length) toast(`Deleted ${done}. Not deleted: ${res.failed.map((x) => `${x.name} (${x.error})`).join('; ')}`, true);
      else toast(`Deleted ${done}.`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      d.busy = null;
      redrawDocker();
    }
  });
  openModal(
    h('h1', {}, whole ? `Delete customer "${g.name}"?` : `Delete ${list.length === 1 ? list[0].name : `${list.length} containers`}?`),
    onlyData ? h('div', { class: 'note' }, `${g.name} has no containers any more. Only its data is left on the server: ${dataVols.length} volume(s), ${fmtKb(dataVols.reduce((n, v) => n + (v.sizeKb || 0), 0))}.`)
      : h('div', { class: 'card' }, h('h2', {}, `Containers to delete (${list.length})`),
        list.map((c) => h('div', { class: 'small', style: 'padding:2px 0' }, h('b', {}, c.name), h('span', { class: 'muted' }, ` · ${c.image} · ${c.state}`)))),
    running ? h('div', { class: 'note' }, `${running} of them are running and will be stopped. If this is a live website, it goes offline.`) : null,
    dataVols.length ? h('label', { class: 'check' }, withData, h('div', { class: 't' },
      h('b', {}, 'Also delete their data (cannot be undone)'),
      h('div', { class: 'muted small' }, dataVols.map((v) => `${v.role === 'anonymous' ? 'unnamed volume' : v.name}${v.sizeKb != null ? ` (${fmtKb(v.sizeKb)})` : ''}`).join(', ')),
      onlyData ? null : h('div', { class: 'muted small' }, 'Leave this unticked to keep the database and uploads: starting the project again brings everything back.'))) : null,
    h('div', { class: 'note info' },
      g.workingDir && whole ? `The project folder ${g.workingDir} (docker-compose.yml, .env, code) is not deleted. ` : '',
      'Not sure? Close this and press "Back up now" first.',
      client ? ` The customer download access of ${client.name} stays: remove it in the Customers tab.` : ''),
    whole ? h('label', { class: 'field', style: 'margin-top:12px' }, `Type ${g.name} to confirm`, typed) : null,
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), okBtn));
  if (whole) typed.focus();
}

async function dockerAction(action, target, what) {
  const d = state.docker;
  const words = {
    stop: [`Stop ${what}?`, 'It stops answering until you start it again. If this is a live website, visitors will see an error.', 'Stop'],
    restart: [`Restart ${what}?`, 'It will be down for a few seconds while it restarts.', 'Restart'],
  };
  if (words[action] && !(await confirmBox(words[action][0], words[action][1], words[action][2], action === 'stop'))) return;
  const label = { start: 'Starting', stop: 'Stopping', restart: 'Restarting' }[action];
  d.busy = `${label} ${what}…`;
  redrawDocker();
  try {
    d.data = await api.call('docker:action', d.serverId, action, target);
    toast(`${what}: ${action === 'stop' ? 'stopped' : action === 'start' ? 'started' : 'restarted'}`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    d.busy = null;
    redrawDocker();
  }
}

function logsModal(c) {
  const d = state.docker;
  const pre = h('div', { class: 'log tall' }, 'Loading…');
  const lines = h('select', { style: 'width:auto' }, ...[100, 300, 1000, 3000].map((n) => h('option', { value: n, selected: n === 300 }, `last ${n} lines`)));
  const load = async () => {
    pre.textContent = 'Loading…';
    try {
      const text = await api.call('docker:logs', d.serverId, c.id, Number(lines.value));
      pre.textContent = text.trim() || '(no log lines)';
      pre.scrollTop = pre.scrollHeight;
    } catch (err) { pre.textContent = err.message; }
  };
  lines.addEventListener('change', load);
  openModal(h('h1', {}, `Logs: ${c.name}`),
    h('div', { class: 'row', style: 'margin-bottom:10px' }, lines, h('button', { class: 'btn small', onclick: load }, 'Refresh'),
      h('span', { class: 'muted small' }, `${c.image} · ${c.shortId}`)),
    pre,
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Close')));
  $('#modalCard').classList.add('wide');
  load();
}

// ----- customers (download access) -----
function clientsTab(s) {
  const list = s.clients || [];
  const box = h('div', {},
    h('div', { class: 'card' }, h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:260px' }, h('h2', { style: 'margin:0 0 4px' }, 'Customer download apps'),
        h('div', { class: 'muted small' }, 'Give a customer an access code for the free "ServerSnap Client" app. Every day the server prepares a copy of only their website (database, uploads, …). They can download it, but cannot see your server, the code or other customers.')),
      h('button', { class: 'btn primary', onclick: () => clientModal(s) }, '+ Give a customer access'))),
    list.length ? list.map((c) => clientCard(s, c)) : h('div', { class: 'card empty' }, h('h1', {}, 'No customers yet'), h('p', {}, 'Open the Docker tab to see each project, or press "+ Give a customer access".')));
  return box;
}

function clientCard(s, c) {
  const status = h('div', { class: 'small muted' }, 'Checking the server…');
  const card = h('div', { class: 'card' },
    h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:220px' }, h('h2', { style: 'margin:0' }, c.name, h('span', { class: 'pill' }, c.project)),
        h('div', { class: 'muted small' }, `Login ${c.user} · ${c.scheduleText || `every day at ${c.time}`} (server time) · keeps ${c.keep}`)),
      h('button', { class: 'btn small primary', onclick: () => safe(() => api.call('clients:copyCode', s.id, c.id), 'Access code copied. Paste it to your customer (WhatsApp, Telegram, email).') }, 'Copy access code'),
      h('button', { class: 'btn small', onclick: () => safe(async () => { const p = await api.call('clients:saveCode', s.id, c.id); if (p) toast(`Saved ${p}`); }) }, 'Save as file'),
      h('button', { class: 'btn small', onclick: async () => { const j = await safe(() => api.call('clients:run', s.id, c.id)); if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); } } }, 'Back up now'),
      h('button', { class: 'btn small', onclick: () => clientModal(s, c.project) }, 'Change')),
    h('div', { class: 'chips' }, c.items.map((i) => h('span', { class: `chip ${i.type === 'database' ? 'database' : 'data'}` }, i.label))),
    status,
    h('details', {}, h('summary', {}, 'More'),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', onclick: async () => {
          if (!(await confirmBox('Make a new access code?', `The old code of ${c.name} stops working right away. The new code is copied for you to send.`, 'Make new code'))) return;
          await safe(() => api.call('clients:newCode', s.id, c.id), 'New access code copied. The old one no longer works.');
        } }, 'New code (cancel the old one)'),
        h('button', { class: 'btn small danger', onclick: () => removeClient(s, c) }, 'Remove access'))));
  safe(() => api.call('clients:status', s.id, c.id)).then((st) => {
    if (!st) { status.textContent = 'Could not check the server.'; return; }
    if (!st.exists) { fill(status, h('div', { class: 'note bad' }, 'This access is missing on the server. Press "Change" and save to set it up again.')); return; }
    const last = st.backups[0];
    fill(status,
      last ? h('div', {}, 'Last backup: ', h('b', {}, fmtDate(last.createdAt)), h('span', { class: `pill ${last.status}` }, last.status === 'ok' ? 'complete' : last.status),
        ` · ${fmtBytes(last.totalBytes)} · ${st.backups.length} kept on the server`) : h('div', {}, 'No backup yet. The first one runs at the set time, or press "Back up now".'),
      st.log ? h('details', {}, h('summary', {}, 'Server log'), h('div', { class: 'log' }, st.log)) : null);
  });
  return card;
}

async function removeClient(s, c) {
  if (!(await confirmBox(`Remove ${c.name}'s access?`, 'Their code stops working, the daily job stops, and their backup copies on the server are deleted. Your own website and data are not touched.', 'Remove', true))) return;
  if (await safe(() => api.call('clients:remove', s.id, c.id, false), 'Access removed')) { await loadServers(); render(); }
}

async function clientModal(s, project) {
  const body = h('div', {}, h('div', { class: 'muted' }, 'Reading the projects on the server…'), h('div', { class: 'bar indeterminate' }, h('i')));
  openModal(h('h1', {}, 'Customer download access'), body);
  let groups = state.docker && state.docker.serverId === s.id && state.docker.data ? state.docker.data.groups : null;
  if (!groups) {
    const v = await safe(() => api.call('docker:get', s.id, false));
    if (!v) return closeModal();
    groups = v.groups;
  }
  const named = groups.filter((g) => g.name);
  if (!named.length) { fill(body, h('div', { class: 'note' }, 'There are no Docker Compose projects on this server, so there is no customer website to share yet.')); return; }
  const pick = h('select', {}, ...named.map((g) => h('option', { value: g.name, selected: g.name === project }, `${g.title} — ${summaryText(g)}`)));
  const name = h('input', { type: 'text', placeholder: 'Customer or website name' });
  const time = h('input', { type: 'time', value: '03:30' });
  const every = h('select', {}, ...[['hourly', 'Every hour'], ['every6h', 'Every 6 hours'], ['every12h', 'Every 12 hours'], ['daily', 'Every day']]
    .map(([v, l]) => h('option', { value: v, selected: v === 'daily' }, l)));
  const keep = h('input', { type: 'number', min: 1, max: 500, value: 7, style: 'width:90px' });
  const timeLabel = h('span', {}, 'At (server clock)');
  const keepHint = h('span', { class: 'muted' }, 'backups');
  const syncEvery = (changed) => {
    const hourly = every.value === 'hourly';
    timeLabel.textContent = hourly ? 'At minute (server clock; only the minute is used)' : every.value === 'daily' ? 'At (server clock)' : 'Starting at (server clock)';
    // a sensible history: one day of hourly backups, one week of daily ones
    if (changed) keep.value = { hourly: 24, every6h: 28, every12h: 14, daily: 7 }[every.value];
    keepHint.textContent = `backups (${{ hourly: 'hours', every6h: '× 6 hours', every12h: '× 12 hours', daily: 'days' }[every.value]})`;
  };
  every.addEventListener('change', () => syncEvery(true));
  const itemsBox = h('div', {});
  const err = h('div', { class: 'note bad hidden' });
  const saveBtn = h('button', { class: 'btn primary', disabled: true }, 'Save & set up');
  let choices = null;
  const load = async () => {
    saveBtn.disabled = true;
    fill(itemsBox, h('div', { class: 'muted small' }, 'Measuring…'));
    choices = await safe(() => api.call('clients:choices', s.id, pick.value));
    if (!choices) { fill(itemsBox, h('div', { class: 'note bad' }, 'Could not read this project.')); return; }
    if (choices.existing) { name.value = choices.existing.name; time.value = choices.existing.time; every.value = choices.existing.every; keep.value = choices.existing.keep; }
    else if (!name.value || named.some((g) => g.name === name.value)) name.value = pick.value;
    syncEvery(false);
    saveBtn.textContent = choices.existing ? 'Save changes' : 'Save & set up';
    fill(itemsBox, choices.items.length ? choices.items.map((i) => {
      const cb = h('input', { type: 'checkbox', checked: i.on, onchange: (e) => { i.on = e.target.checked; } });
      const hint = i.type === 'database' ? 'Safe copy (dump), the same as a normal backup' : i.type === 'files' ? 'A folder on the server. It may contain code: only tick it if the customer should get it.' : i.key.includes('volume:') && /Raw database/.test(i.label) ? 'Not needed: the database copy above is the safe version.' : '';
      return h('label', { class: 'check' }, cb, h('div', { class: 't' }, h('b', {}, i.label), hint ? h('div', { class: 'muted small' }, hint) : null), h('span', { class: 'size' }, fmtKb(i.sizeKb)));
    }) : h('div', { class: 'muted' }, 'This project has no databases or volumes.'));
    saveBtn.disabled = false;
  };
  pick.addEventListener('change', load);
  saveBtn.addEventListener('click', async () => {
    err.classList.add('hidden');
    const items = (choices ? choices.items : []).filter((i) => i.on);
    if (!items.length) { err.textContent = 'Tick at least one thing the customer can download.'; err.classList.remove('hidden'); return; }
    saveBtn.disabled = true;
    const j = await safe(() => api.call('clients:save', s.id, { project: pick.value, name: name.value, items, time: time.value, every: every.value, keep: Number(keep.value) }));
    if (!j) { saveBtn.disabled = false; return; }
    closeModal();
    state.jobs.set(j.id, j);
    toast('Setting up the customer access. Follow it here.');
    go({ name: 'activity' });
  });
  fill(body,
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Docker project (website)', pick), h('label', { class: 'field' }, 'Customer name (shown in their app)', name)),
    h('div', { class: 'card', style: 'margin-top:14px' }, h('h2', {}, 'What the customer can download'), itemsBox),
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'How often', every), h('label', { class: 'field' }, timeLabel, time),
      h('label', { class: 'field' }, 'Keep on the server', h('div', { class: 'row' }, keep, keepHint))),
    h('div', { class: 'note info' }, 'The server makes this copy itself on this schedule, even when your PC is off. The customer gets a locked login that can only read this copy: no shell, no code, no other websites. ' +
      'From their app they can also press "Make a backup now" (at most once every 10 minutes).'),
    err,
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), saveBtn));
  load();
}

// ----- deploy (put project folders from this PC on the server) -----
const KIND_LABEL = { site: 'Website + API', trading: 'Trading (website + API + live prices)', normal: 'Static website (no backend)', proxy: 'Website in a Docker container (port)' };
const KIND_SHORT = { site: 'site + API', trading: 'trading', normal: 'static', proxy: 'container port' };

// Same suggestions as src/deploy.js defaultDomain().
function suggestDomain(folder, main) {
  if (!main) return '';
  const n = folder.toLowerCase();
  if (['graborders', 'phone', 'mobile', 'web', 'website', 'site', 'frontend', 'client'].includes(n)) return main;
  if (n === 'pc' || n === 'desktop') return `pc.${main}`;
  if (n === 'admin') return `admin.${main}`;
  return `${n.replace(/[^a-z0-9-]/g, '')}.${main}`;
}

function deployTab(s) {
  const box = h('div', {}, h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Reading your project folders…')));
  (async () => {
    const list = (await safe(() => api.call('deploy:list', s.id))) || [];
    if (state.page.name !== 'server' || state.page.id !== s.id || state.page.tab !== 'deploy') return;
    fill(box,
      h('div', { class: 'card' }, h('div', { class: 'row' },
        h('div', { style: 'flex:1;min-width:260px' }, h('h2', { style: 'margin:0 0 4px' }, 'Deploy projects to this server'),
          h('div', { class: 'muted small' }, 'Pick a project folder on this PC. One click uploads it, starts it with Docker Compose, puts its websites on their domains (nginx + HTTPS), checks that they answer, and puts the old version back by itself if something fails.')),
        h('button', { class: 'btn', onclick: () => templateModal(s, list) }, 'New client from a template'),
        h('button', { class: 'btn primary', onclick: () => deployModal(s) }, '+ Add a project folder'))),
      serverToolsCard(s),
      list.length ? list.map((d) => deployCard(s, d)) : h('div', { class: 'card empty' }, h('h1', {}, 'No projects yet'),
        h('p', {}, 'Press "+ Add a project folder" and choose a folder like D:\\Milan. ServerSnap reads its docker-compose.yml and website folders and suggests everything.')),
      serverSitesCard(s));
  })();
  return box;
}

function deployCard(s, d) {
  const name = d.folder.split(/[\\/]/).pop();
  const remove = h('button', { class: 'btn small ghost', onclick: async () => {
    if (!(await confirmBox(`Remove ${name} from this list?`, 'Only the link in ServerSnap is removed. Nothing changes on the server or in the folder (snap.json stays).', 'Remove'))) return;
    if (await safe(() => api.call('deploy:unlink', s.id, d.folder), 'Removed from the list')) { await loadServers(); render(); }
  } }, 'Remove from list');
  if (d.missing || d.error) {
    return h('div', { class: 'card' }, h('h2', {}, name), h('div', { class: 'note bad' }, d.missing ? `The folder ${d.folder} is not on this PC anymore.` : d.error), remove);
  }
  const c = d.config;
  const sites = c.sites.filter((x) => x.enabled);
  const last = d.last;
  return h('div', { class: 'card' },
    h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:240px' },
        h('h2', { style: 'margin:0' }, c.project, c.docker ? h('span', { class: 'pill' }, 'Docker Compose') : null,
          last ? h('span', { class: `pill ${last.status === 'ok' ? 'ok' : last.status === 'partial' ? 'warn' : 'bad'}` }, `deployed ${ago(last.at)}`) : h('span', { class: 'pill' }, 'not deployed yet')),
        h('div', { class: 'muted small mono' }, d.folder, c.docker ? `  →  ${c.remoteDir}` : '')),
      d.saved ? [
        h('button', { class: 'btn primary', onclick: () => startDeploy(s, d, 'all') }, 'Deploy everything'),
        c.docker ? h('button', { class: 'btn', onclick: () => startDeploy(s, d, 'docker') }, 'Docker only') : null,
        sites.length ? h('button', { class: 'btn', onclick: () => startDeploy(s, d, 'sites') }, 'Websites + domains only') : null,
      ] : null,
      h('button', { class: d.saved ? 'btn' : 'btn primary', onclick: () => deployModal(s, d.folder) }, d.saved ? 'Edit' : 'Set up')),
    d.saved ? null : h('div', { class: 'note' }, 'Not set up yet: press "Set up" to check the suggestions and save them.'),
    d.exposed.map((x) => h('div', { class: 'note bad' }, `${x.name} (${x.service}) is open to the whole internet on port ${x.host}. Anyone can try to read or delete the database. ` +
      `Press "Close it" to change "${x.host}:${x.container}" to "127.0.0.1:${x.host}:${x.container}" in docker-compose.yml, then deploy again (or close it on the running server in the Security tab).`,
      h('div', { style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: async () => {
        const r = await safe(() => api.call('deploy:lockLocal', d.folder));
        if (r) { toast(r.changes.length ? `Closed in ${name}\\docker-compose.yml (old file kept as docker-compose.yml.before-serversnap)` : 'Nothing to change'); render(); }
      } }, 'Close it in this folder')))),
    (d.tradingMismatch || []).map((m) => h('div', { class: m.canFix ? 'note' : 'note bad' },
      `${m.folder} (${m.domain || 'no domain yet'}): its code uses ${m.found.join(', ')}, but its nginx type is "${KIND_LABEL[m.kind] || m.kind}". ` +
      'Those parts answer 404 and live prices do not connect. ' +
      (m.canFix ? 'ServerSnap switches it to "Trading" by itself on the next deploy (make sure ws.<your domain> points to this server).' : 'No API port is set: open Edit, set it and choose "Trading".'))),
    (d.serverBuilds || []).map((x) => h('div', { class: x.canFix ? 'note' : 'note bad' },
      `${x.folder} (container "${x.service}"): its Dockerfile runs npm install / npm run build on the server (slow, and small servers run out of memory). ` +
      (x.canFix
        ? `ServerSnap switches it on the next Docker deploy to the short nginx Dockerfile (COPY ./${x.output}) and builds it on this PC. The old Dockerfile is kept as Dockerfile.before-serversnap.`
        : `ServerSnap cannot switch it yet, so Docker deploys stop until this is fixed: ${x.reasons.join('; ')}.`),
      x.warnings.length ? h('div', { style: 'margin-top:4px' }, `⚠ ${x.warnings.join('. ')}.`) : null)),
    sites.length ? h('table', { style: 'margin-top:10px' },
      h('tr', {}, h('th', {}, 'Website'), h('th', {}, 'Domain'), h('th', {}, 'nginx'), h('th', {}, 'HTTPS'), h('th', {})),
      sites.map((x) => h('tr', {},
        h('td', { class: 'mono' }, x.folder),
        h('td', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); api.call('deploy:openUrl', `${x.ssl ? 'https' : 'http'}://${x.domain}/`); } }, x.domain), x.www ? h('span', { class: 'muted small' }, ' + www') : null),
        h('td', {}, KIND_SHORT[x.kind], (x.kind === 'trading' || x.kind === 'site') ? h('span', { class: 'muted small' }, ` → API :${x.backendPort}`) : x.kind === 'proxy' ? h('span', { class: 'muted small' }, ` → :${x.port}`) : null),
        h('td', {}, x.ssl ? 'yes' : 'no'),
        h('td', { class: 'actions' },
          d.saved ? h('button', { class: 'btn small', onclick: () => startDeploy(s, d, 'sites', [x.id]) }, 'Deploy this one') : null,
          d.saved ? h('button', { class: 'btn small', onclick: () => rollbackSite(s, d, x) }, 'Roll back') : null)))) :
      h('div', { class: 'muted small', style: 'margin-top:8px' }, 'No website switched on (Docker only).'),
    h('div', { class: 'card-tools' },
      d.saved && sites.length ? h('button', { class: 'btn small', onclick: () => domainModal(s, d) }, 'Change domain') : null,
      d.saved && c.docker ? h('button', { class: 'btn small', onclick: () => envModal(s, d) }, 'Settings (.env)') : null,
      d.saved && sites.length ? h('button', { class: 'btn small', onclick: () => dnsModal(s, d) }, 'Check DNS') : null,
      d.saved && c.docker && last ? h('button', { class: 'btn small', onclick: () => rollbackDocker(s, d) }, 'Roll back containers') : null,
      h('button', { class: 'btn small ghost', onclick: () => api.call('deploy:openFolder', d.folder) }, 'Open folder'),
      h('span', { class: 'grow-1' }),
      remove));
}

async function startDeploy(s, d, mode, siteIds) {
  const c = d.config;
  const sites = c.sites.filter((x) => x.enabled && (!siteIds || siteIds.includes(x.id)));
  const docker = mode !== 'sites' && c.docker;
  const lines = [];
  if (docker) lines.push(`Send ${c.project} to ${c.remoteDir} and run "docker compose up -d --build".`);
  if (mode !== 'docker') for (const x of sites) lines.push(`${x.domain}: ${x.kind === 'proxy' ? `send to container port ${x.port}` : x.build === 'build' ? `build ${x.folder}, copy it to the server` : `copy ${x.folder}/dist to the server`}, ${KIND_SHORT[x.kind]} nginx file${x.ssl ? ', HTTPS' : ''}.`);

  const full = h('input', { type: 'checkbox' });
  const cleanup = h('input', { type: 'checkbox', checked: true });
  const data = { picked: null, rows: [] };
  const dataBox = h('div', {});
  const err = h('div', { class: 'note bad hidden' });
  const goBtn = h('button', { class: 'btn primary' }, 'Deploy');

  const drawData = () => {
    if (!data.picked) {
      fill(dataBox, h('div', { class: 'muted small' }, 'Optional. Your customer sent you their data? It goes into the database before the backend starts, so the site opens with it.'),
        h('div', { class: 'row', style: 'margin-top:10px' },
          h('button', { class: 'btn small', onclick: () => pickData('folder') }, 'Choose a backup folder…'),
          h('button', { class: 'btn small', onclick: () => pickData('file') }, 'Choose a file…')),
        h('div', { class: 'muted small', style: 'margin-top:8px' }, 'Reads ServerSnap and Client backups, MongoDB dumps (.archive, .gz or a dump folder), .sql / .sql.gz, and .zip / .tar.gz of uploaded files.'));
      goBtn.textContent = 'Deploy';
      return;
    }
    const p = data.picked;
    fill(dataBox,
      h('div', { class: 'row' }, h('div', { class: 'grow-1' }, h('b', {}, p.source.split(/[\\/]/).pop()),
        h('span', { class: 'pill' }, { serversnap: 'ServerSnap backup', mongo: 'MongoDB dump', sql: 'SQL dump', files: 'Files' }[p.kind]),
        p.made ? h('span', { class: 'muted small' }, `  made ${fmtDate(p.made)}`) : null),
      h('button', { class: 'btn small ghost', onclick: () => { data.picked = null; data.rows = []; drawData(); } }, 'Remove')),
      data.rows.map((r) => r.el),
      data.rows.some((r) => r.item.type === 'database')
        ? h('div', { class: 'note' }, 'The database is replaced by the backup. ServerSnap first saves a safety copy of what is in it now, and puts it back by itself if loading fails.') : null);
    goBtn.textContent = 'Deploy with this backup';
  };

  const dataRow = (p, item) => {
    const on = h('input', { type: 'checkbox', checked: true });
    const body = h('div', { class: 'data-opts' });
    const size = item.bytes != null ? fmtBytes(item.bytes) : '';
    let read;
    if (item.type === 'database') {
      const match = p.services.filter((x) => x.kind === item.kind);
      const svc = h('select', {}, match.length ? match.map((x) => h('option', { value: x.name }, x.name)) : h('option', { value: '' }, 'no matching database in docker-compose.yml'));
      const names = item.dbs ? Object.keys(item.dbs).filter((n) => !['admin', 'local', 'config'].includes(n)) : [];
      const from = h('input', { type: 'text', value: names.length === 1 ? names[0] : '', placeholder: 'name in the backup' });
      const to = h('input', { type: 'text', value: names.length === 1 && p.dbName ? p.dbName : '', placeholder: p.dbName || 'name the project uses' });
      const sameName = names.length === 1 && p.dbName && names[0] === p.dbName;
      fill(body,
        names.length ? h('div', { class: 'muted small' }, names.map((n) => `${n}: ${item.dbs[n].length} collection${item.dbs[n].length === 1 ? '' : 's'}`).join(' · ')) : null,
        h('div', { class: 'grid2', style: 'grid-template-columns: 1fr 1fr 1fr; margin-top:8px' },
          h('label', { class: 'field' }, 'Load into', svc),
          item.kind === 'mongo' ? h('label', { class: 'field' }, 'Database in the backup', from) : null,
          item.kind === 'mongo' ? h('label', { class: 'field' }, sameName ? 'Same name in the project' : 'Rename it to', to) : null));
      read = () => {
        const f = from.value.trim(); const t = to.value.trim();
        return { ...item, service: svc.value, renameFrom: f && t && f !== t ? f : null, renameTo: f && t && f !== t ? t : null };
      };
    } else {
      const guess = String(item.from || '').split(/[\\/_]/).filter(Boolean).pop() || 'uploads';
      const kind = h('select', {}, h('option', { value: 'folder' }, 'A folder in the project'), h('option', { value: 'volume', selected: p.kind === 'serversnap' && /^volume:/.test(item.id) }, 'A Docker volume'));
      const where = h('input', { type: 'text', value: guess.replace(/^.*?_/, '') || 'uploads', placeholder: 'uploads' });
      const hint = h('div', { class: 'muted small', style: 'margin-top:4px' });
      const whereLabel = h('span', {});
      const sync = () => { whereLabel.textContent = kind.value === 'volume' ? 'Volume name' : 'Folder in the project'; hint.textContent = kind.value === 'folder' ? `Goes into ${c.remoteDir}/${where.value || '…'} on the server (files with the same name are replaced).` : `Goes into the volume ${c.project}_${where.value || '…'} (made if missing).`; };
      kind.addEventListener('change', sync); where.addEventListener('input', sync); sync();
      fill(body, h('div', { class: 'grid2', style: 'margin-top:8px' }, h('label', { class: 'field' }, 'Put the files into', kind), h('label', { class: 'field' }, whereLabel, where)), hint);
      read = () => ({ ...item, target: kind.value === 'folder' ? { type: 'folder', path: where.value.trim().replace(/^\/+|\/+$/g, '') } : { type: 'volume', name: where.value.trim() } });
    }
    on.addEventListener('change', () => body.classList.toggle('hidden', !on.checked));
    const el = h('div', { class: 'data-item' },
      h('label', { class: 'check', style: 'border:none;padding:0' }, on, h('div', { class: 't' }, h('b', {}, item.label), size ? h('span', { class: 'muted small' }, `  ${size}`) : null)),
      body);
    return { el, item, on, read };
  };

  const pickData = async (how) => {
    const src = how === 'folder'
      ? await safe(() => api.call('dialog:folder', 'Choose the backup folder (ServerSnap backup or MongoDB dump folder)'))
      : await safe(() => api.call('dialog:file', 'Choose the backup file', [{ name: 'Backups', extensions: ['gz', 'archive', 'sql', 'zip', 'tgz', 'tar', 'bson', 'dump'] }, { name: 'All files', extensions: ['*'] }]));
    if (!src) return;
    fill(dataBox, h('div', { class: 'muted small' }, 'Reading the backup…'), h('div', { class: 'bar indeterminate' }, h('i')));
    const p = await safe(() => api.call('deploy:dataInspect', d.folder, src));
    if (!p) { data.picked = null; drawData(); return; }
    data.picked = p;
    data.rows = p.items.map((it) => dataRow(p, it));
    drawData();
  };

  const ok = await new Promise((resolve) => {
    const done = (v) => { closeModal(); resolve(v); };
    goBtn.addEventListener('click', () => {
      err.classList.add('hidden');
      let opts = { full: full.checked, cleanup: cleanup.checked };
      if (data.picked) {
        const items = data.rows.filter((r) => r.on.checked).map((r) => r.read());
        if (!items.length) { err.textContent = 'Tick at least one part of the backup, or remove it.'; err.classList.remove('hidden'); return; }
        const noDb = items.find((i) => i.type === 'database' && !i.service);
        if (noDb) { err.textContent = `${noDb.label}: there is no matching database container in docker-compose.yml.`; err.classList.remove('hidden'); return; }
        opts = { ...opts, data: { items } };
      }
      done(opts);
    });
    openModal(h('h1', {}, `Deploy ${c.project} to ${s.name}?`),
      h('ul', { class: 'plan' }, lines.map((l) => h('li', {}, l))),
      h('div', { class: 'note info' }, 'First the websites are built and the server is checked (disk space, ports, domains). Nothing on the server changes until every check passes. If nginx or the website check fails, the old setup is put back by itself.'),
      h('div', { class: 'section' }, h('h2', {}, 'Options'),
        h('label', { class: 'check' }, full, h('div', { class: 't' }, h('b', {}, 'Send every file again'),
          h('div', { class: 'muted small' }, 'Normally only the files that changed since the copy on the server are sent. Tick this if someone changed files on the server by hand.'))),
        docker ? h('label', { class: 'check' }, cleanup, h('div', { class: 't' }, h('b', {}, 'Clean up old Docker images afterwards'),
          h('div', { class: 'muted small' }, 'Only after every container started fine. The previous version is kept, older leftovers are deleted so the disk does not fill up.'))) : null),
      docker ? h('div', { class: 'section' }, h('h2', {}, 'Load a backup'), dataBox) : null,
      err,
      h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: () => done(null) }, 'Cancel'), goBtn));
    $('#modalCard').classList.add('wide');
    drawData();
  });
  if (!ok) return;
  if (ok.data && !(await confirmBox('Replace the data on the server?', `The database${ok.data.items.filter((i) => i.type === 'database').length > 1 ? 's' : ''} of ${c.project} on ${s.name} will hold the backup's data. A safety copy of the current data is made first.`, 'Yes, deploy with the backup', true))) return;
  const j = await safe(() => api.call('deploy:run', s.id, d.folder, mode, siteIds || null, ok));
  if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
}

async function rollbackDocker(s, d) {
  if (!(await confirmBox(`Roll back the containers of ${d.config.project}?`, 'The containers of the previous Docker deploy (backend, admin…) start again. Press it again to switch back to the newer ones. Databases are not changed: a backup of each one is made on the server before every Docker deploy.', 'Roll back'))) return;
  const j = await safe(() => api.call('deploy:rollbackDocker', s.id, d.folder));
  if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
}

async function rollbackSite(s, d, x) {
  if (!(await confirmBox(`Roll back ${x.domain}?`, 'The website files and the nginx file from before the last deploy come back. Press it again to switch to the newer version. Docker containers are not changed.', 'Roll back'))) return;
  const j = await safe(() => api.call('deploy:rollback', s.id, d.folder, x.id));
  if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
}

function serverSitesCard(s) {
  const body = h('div', {}, h('div', { class: 'muted small' }, 'Every domain nginx serves on this server, with its HTTPS certificate date.'));
  const btn = h('button', { class: 'btn small', onclick: async () => {
    btn.disabled = true;
    fill(body, h('div', { class: 'bar indeterminate' }, h('i')));
    const list = await safe(() => api.call('deploy:sites', s.id));
    btn.disabled = false;
    if (!list) { fill(body, h('div', { class: 'note bad' }, 'Could not read the nginx files.')); return; }
    fill(body, list.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('tr', {}, h('th', {}, 'Domain'), h('th', {}, 'Serves'), h('th', {}, 'HTTPS until'), h('th', {}, 'File')),
      list.map((x) => {
        const days = x.certUntil ? Math.round((new Date(x.certUntil) - Date.now()) / 86400000) : null;
        return h('tr', {},
          h('td', {}, x.names.join(', '), x.ours ? h('span', { class: 'pill ok' }, 'ServerSnap') : null),
          h('td', { class: 'mono' }, x.proxy || x.root || '—'),
          h('td', {}, x.certUntil ? h('span', { class: days < 15 ? 'pill bad' : '' }, `${fmtDate(x.certUntil)} (${days} days)`) : x.ssl ? 'yes' : h('span', { class: 'muted' }, 'none')),
          h('td', { class: 'mono muted' }, x.file));
      }))) : h('div', { class: 'muted' }, 'nginx serves no domains on this server yet.'));
  } }, 'Show');
  return h('div', { class: 'card' }, h('div', { class: 'row' }, h('h2', { style: 'flex:1;margin:0' }, 'Websites on this server'), btn), body);
}

async function deployModal(s, folder) {
  if (!folder) {
    folder = await safe(() => api.call('dialog:folder', 'Choose the project folder (the one with docker-compose.yml)'));
    if (!folder) return;
  }
  openModal(h('h1', {}, 'Set up a project'), h('div', { class: 'muted' }, 'Reading the folder…'), h('div', { class: 'bar indeterminate' }, h('i')));
  $('#modalCard').classList.add('wide');
  const d = await safe(() => api.call('deploy:detect', s.id, folder));
  if (!d) return closeModal();
  const c = JSON.parse(JSON.stringify(d.config));

  const project = h('input', { type: 'text', value: c.project });
  const remoteDir = h('input', { type: 'text', value: c.remoteDir });
  const docker = h('input', { type: 'checkbox', checked: c.docker, disabled: !d.compose });
  const mainDomain = h('input', { type: 'text', value: c.mainDomain || '', placeholder: 'example.com' });
  const email = h('input', { type: 'text', value: c.email || '', placeholder: 'optional: you@mail.com (warnings before a certificate expires)' });
  const err = h('div', { class: 'note bad hidden' });
  const onServer = h('div', { class: 'muted small' }, 'Looking at what already runs on the server…');

  // one block per website folder
  const rows = c.sites.map((site) => {
    const auto = { domain: site.domain || suggestDomain(site.folder, c.mainDomain) };
    const on = h('input', { type: 'checkbox', checked: site.enabled });
    const domain = h('input', { type: 'text', value: site.domain || auto.domain, placeholder: suggestDomain(site.folder, 'example.com') });
    const www = h('input', { type: 'checkbox', checked: site.www });
    const kind = h('select', {}, ...Object.entries(KIND_LABEL).map(([k, l]) => h('option', { value: k, selected: site.kind === k }, l)));
    const port = h('input', { type: 'number', min: 1, max: 65535, style: 'width:110px' });
    const portLabel = h('span', {});
    const build = h('select', {}, h('option', { value: 'build', selected: site.build === 'build' }, 'Build it now (npm run build)'),
      h('option', { value: 'dist', selected: site.build !== 'build' }, 'Use the dist folder as it is'));
    const ssl = h('input', { type: 'checkbox', checked: site.ssl });
    const ws = h('input', { type: 'checkbox', checked: site.ws });
    const socket = h('input', { type: 'checkbox', checked: site.socket });
    const apk = h('input', { type: 'checkbox', checked: site.apk });
    const skipDns = h('input', { type: 'checkbox', checked: site.skipDnsCheck });
    const portField = h('label', { class: 'field' }, portLabel, port);
    const buildField = h('label', { class: 'field' }, 'Website files', build);
    const wsField = h('label', { class: 'check', style: 'border:none;padding:4px' }, ws, h('div', { class: 't' }, 'Live prices on ', h('b', {}, 'ws.' + (domain.value.split('.').slice(-2).join('.') || 'domain'))));
    const socketField = h('label', { class: 'check', style: 'border:none;padding:4px' }, socket, h('div', { class: 't' }, 'Live updates (socket.io)'));
    const apkField = h('label', { class: 'check', style: 'border:none;padding:4px' }, apk, h('div', { class: 't' }, 'APK download (.apk files)'));
    const details = h('div', {});
    const apiKind = (k) => k === 'trading' || k === 'site';
    const sync = () => {
      const k = kind.value;
      portLabel.textContent = apiKind(k) ? 'Backend (API) port' : 'Container port';
      port.value = apiKind(k) ? (site.backendPort || '') : k === 'proxy' ? (site.port || '') : '';
      portField.classList.toggle('hidden', k === 'normal');
      buildField.classList.toggle('hidden', k === 'proxy');
      wsField.classList.toggle('hidden', k !== 'trading');
      socketField.classList.toggle('hidden', k !== 'site');
      apkField.classList.toggle('hidden', k !== 'site');
      wsField.querySelector('b').textContent = 'ws.' + (domain.value.split('.').slice(-2).join('.') || 'domain');
      details.classList.toggle('hidden', !on.checked);
    };
    kind.addEventListener('change', sync);
    port.addEventListener('input', () => { if (apiKind(kind.value)) site.backendPort = Number(port.value) || null; else site.port = Number(port.value) || null; });
    on.addEventListener('change', sync);
    domain.addEventListener('input', sync);
    const info = d.folders.find((f) => f.name === site.folder) || {};
    const hint = [info.service ? `in docker-compose as "${info.service}"${info.servicePort ? ` on port ${info.servicePort}` : ''}` : null,
      info.hasDist ? 'has dist' : 'no dist yet', info.hasModules ? null : 'no node_modules'].filter(Boolean).join(' · ');
    fill(details,
      h('div', { class: 'grid2', style: 'grid-template-columns: 2fr 2fr 1fr 1.4fr; margin-top:8px' },
        h('label', { class: 'field' }, 'Domain', domain), h('label', { class: 'field' }, 'nginx file', kind), portField, buildField),
      h('div', { class: 'row', style: 'margin-top:6px' },
        h('label', { class: 'check', style: 'border:none;padding:4px' }, www, h('div', { class: 't' }, 'Also www.')),
        h('label', { class: 'check', style: 'border:none;padding:4px' }, ssl, h('div', { class: 't' }, 'HTTPS (free certificate)')),
        socketField,
        apkField,
        wsField,
        h('label', { class: 'check', style: 'border:none;padding:4px' }, skipDns, h('div', { class: 't' }, 'Behind Cloudflare / a proxy (skip the DNS check)'))));
    const el = h('div', { class: 'card', style: 'padding:12px 14px;margin:8px 0' },
      h('label', { class: 'check', style: 'border:none;padding:0' }, on, h('div', { class: 't' }, h('b', {}, site.folder), h('span', { class: 'muted small' }, hint ? `  ${hint}` : ''))),
      details);
    sync();
    return {
      el, site, auto, domain,
      read: () => ({ ...site, enabled: on.checked, domain: domain.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''), www: www.checked, kind: kind.value,
        backendPort: apiKind(kind.value) ? Number(port.value) || null : site.backendPort, port: kind.value === 'proxy' ? Number(port.value) || null : site.port,
        build: build.value, ssl: ssl.checked, socket: kind.value === 'site' && socket.checked, apk: kind.value === 'site' && apk.checked, ws: kind.value === 'trading' && ws.checked, skipDnsCheck: skipDns.checked }),
    };
  });

  // typing the main domain fills the website domains that were not changed by hand
  mainDomain.addEventListener('input', () => {
    const m = mainDomain.value.trim().toLowerCase();
    for (const r of rows) {
      if (!r.domain.value || r.domain.value === r.auto.domain) {
        r.auto.domain = suggestDomain(r.site.folder, m);
        r.domain.value = r.auto.domain;
        r.domain.dispatchEvent(new Event('input'));
      }
    }
  });

  const save = h('button', { class: 'btn primary' }, 'Save');
  save.addEventListener('click', async () => {
    err.classList.add('hidden');
    const cfg = { ...c, project: project.value.trim(), remoteDir: remoteDir.value.trim(), docker: docker.checked, mainDomain: mainDomain.value.trim().toLowerCase(), email: email.value.trim(), sites: rows.map((r) => r.read()) };
    save.disabled = true;
    try {
      await api.call('deploy:save', s.id, folder, cfg);
    } catch (e) {
      err.textContent = e.message;
      err.classList.remove('hidden');
      save.disabled = false;
      return;
    }
    closeModal();
    toast(`Saved in ${folder}\\snap.json`);
    await loadServers();
    state.page.tab = 'deploy';
    render();
  });

  fill($('#modalCard'),
    h('h1', {}, `Set up ${folder.split(/[\\/]/).pop()}`),
    h('div', { class: 'muted small mono', style: 'margin:-8px 0 12px' }, folder),
    d.exposed.map((x) => h('div', { class: 'note bad' }, `${x.name} is open to the internet on port ${x.host}. Safer: "127.0.0.1:${x.host}:${x.container}" in docker-compose.yml.`)),
    h('div', { class: 'card' }, h('h2', {}, 'Docker'),
      d.compose ? h('label', { class: 'check', style: 'border:none' }, docker, h('div', { class: 't' }, h('b', {}, 'Upload the project and start it with Docker Compose'),
        h('div', { class: 'muted small' }, `${d.compose.file}: ${d.compose.services.map((x) => x.name + (x.ports.find((p) => Number.isInteger(p.host)) ? ` :${x.ports.find((p) => Number.isInteger(p.host)).host}` : '')).join(' · ')}`)))
        : h('div', { class: 'muted' }, 'No docker-compose.yml in this folder: only the websites are deployed.'),
      h('div', { class: 'grid2', style: 'margin-top:8px' },
        h('label', { class: 'field' }, 'Project name (docker compose -p)', project),
        h('label', { class: 'field' }, 'Folder on the server', remoteDir)),
      h('div', { style: 'margin-top:8px' }, onServer)),
    h('div', { class: 'card' }, h('h2', {}, 'Websites and domains'),
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Main domain (fills the website domains for you)', mainDomain), h('label', { class: 'field' }, 'Email for HTTPS', email)),
      rows.length ? rows.map((r) => r.el) : h('div', { class: 'muted', style: 'margin-top:8px' }, 'No website folders found (folders with index.html, dist/ or a build script).'),
      h('div', { class: 'note info' }, 'Trading = the King / SHUBH nginx file (website, /api and /socket.io to the backend, APK, TradingView, ws. subdomain). ' +
        'Normal = the Milan graborders file (just the website). Container port = the website runs in Docker; nginx only adds the domain and HTTPS. ' +
        'The domain must point to this server (A record). An existing nginx setup for the domain is switched over, and kept so it can be put back.')),
    err,
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), save));

  // what already runs on the server: one click takes its name and folder (the "already hosted" case)
  const insp = await api.call('deploy:inspect', s.id).catch((e) => ({ error: e.message }));
  if (insp.error) { onServer.textContent = `Could not look at the server: ${insp.error}`; return; }
  const t = insp.tools;
  const missing = ['docker', 'nginx', 'certbot'].filter((k) => !t[k]);
  fill(onServer,
    missing.length ? h('div', {}, `Not installed on the server yet: ${missing.join(', ')}`, t.apt && missing.every((k) => k !== 'docker') ? ' (installed for you when needed)' : '') : null,
    insp.projects.length ? h('div', { class: 'row', style: 'margin-top:4px' }, 'Already running here:',
      insp.projects.map((p) => h('button', { class: `btn small${p.name === project.value ? ' primary' : ''}`, title: p.workingDir || '',
        onclick: () => { project.value = p.name; if (p.workingDir) remoteDir.value = p.workingDir; toast(`Using ${p.name} (${p.workingDir || 'folder unknown'}). Deploy "Websites + domains only" to add domains without touching its containers.`); } },
      `${p.name} ${p.running}/${p.containers}`))) : h('div', {}, 'No Docker projects are running on this server yet.'));
  const same = insp.projects.find((p) => p.name === project.value);
  if (same && same.workingDir && !d.saved) remoteDir.value = same.workingDir;
}

// ----- security: what is open to the internet -----
function securityTab(s) {
  const body = h('div', {});
  const btn = h('button', { class: 'btn primary' }, 'Check now');
  const run = async () => {
    btn.disabled = true;
    fill(body, h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Looking at the open ports and Docker projects…'), h('div', { class: 'bar indeterminate' }, h('i'))));
    const r = await safe(() => api.call('security:scan', s.id));
    btn.disabled = false;
    if (state.page.name !== 'server' || state.page.id !== s.id || state.page.tab !== 'security') return;
    if (!r) { fill(body); return; }
    fill(body, securityReport(s, r));
  };
  btn.addEventListener('click', run);
  return h('div', {},
    h('div', { class: 'card' }, h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:260px' }, h('h2', { style: 'margin:0 0 4px' }, 'Is anything open to the internet?'),
        h('div', { class: 'muted small' }, 'Bots scan every server all day for open databases. An open MongoDB without a password gets copied, deleted and held for ransom. ' +
          'Note: ports that Docker publishes skip the ufw firewall, so the fix is in docker-compose.yml.')),
      btn)),
    body,
    sshCard(s),
    shieldCard(s),
    privacyCard(s));
}

const onSecurity = (s) => state.page.name === 'server' && state.page.id === s.id && state.page.tab === 'security';
const loadingCard = (msg) => h('div', { class: 'card' }, h('div', { class: 'muted' }, msg), h('div', { class: 'bar indeterminate' }, h('i')));

// ----- Attack Shield: who is trying to break in, and block them -----
function shieldCard(s) {
  const body = h('div', {});
  const btn = h('button', { class: 'btn' }, 'See who is attacking');
  const run = async () => {
    btn.disabled = true;
    fill(body, loadingCard('Reading the SSH and website logs for break-in attempts…'));
    const r = await safe(() => api.call('shield:status', s.id, {}));
    btn.disabled = false;
    if (!onSecurity(s)) return;
    if (r) { btn.textContent = 'Refresh'; fill(body, shieldReport(s, r, run)); } else fill(body);
  };
  btn.addEventListener('click', run);
  return h('div', { class: 'card', style: 'margin-top:14px' },
    h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:260px' },
        h('h2', { style: 'margin:0 0 4px' }, '🛡️ Attack Shield'),
        h('div', { class: 'muted small' }, 'See who is trying to break in (SSH password guessing and website scanning), and block them with one click.')),
      btn),
    body);
}

function shieldReport(s, r, again) {
  const list = r.attackers || [];
  if (!list.length) {
    return h('div', { class: 'note info', style: 'margin-top:10px' }, h('b', {}, 'Nothing nasty right now. '),
      'No repeated break-in attempts in the recent logs. A clean result is good news.');
  }
  const did = (a) => [
    a.ssh ? `SSH login guessing${a.users.length ? ` (tried: ${a.users.slice(0, 4).join(', ')})` : ''}` : '',
    a.web ? `website scanning${a.codes.length ? ` (${a.codes.join('/')})` : ''}` : '',
  ].filter(Boolean).join(' · ') || '—';
  const block = (ip, undo) => async (e) => {
    e.target.disabled = true;
    const msg = await safe(() => api.call('shield:block', s.id, ip, undo));
    if (msg) { toast(msg); setTimeout(again, 600); } else e.target.disabled = false;
  };
  return h('div', { style: 'margin-top:10px' },
    h('div', { class: 'muted small', style: 'margin-bottom:8px' },
      `${list.length} IP${list.length > 1 ? 's' : ''} seen attacking · ${r.blocked} blocked by you · ${r.banned} auto-banned by fail2ban.`,
      r.hasGeo ? null : ' (Install geoiplookup on the server to also see countries.)'),
    h('div', { style: 'overflow:auto' }, h('table', {},
      h('tr', {}, h('th', {}, 'IP'), r.hasGeo ? h('th', {}, 'Country') : null, h('th', {}, 'What it did'), h('th', {}, 'Tries'), h('th', {})),
      list.map((a) => h('tr', {},
        h('td', { class: 'mono' }, a.ip, a.banned ? h('span', { class: 'pill bad' }, 'banned') : a.blocked ? h('span', { class: 'pill bad' }, 'blocked') : null),
        r.hasGeo ? h('td', { class: 'small' }, a.country || '—') : null,
        h('td', { class: 'small' }, did(a)),
        h('td', { class: 'mono' }, String(a.total)),
        h('td', {}, a.blocked || a.banned
          ? h('button', { class: 'btn small', onclick: block(a.ip, true) }, 'Unblock')
          : h('button', { class: 'btn small danger-fill', onclick: block(a.ip, false) }, 'Block')))))),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn', onclick: again }, 'Refresh')));
}

// ----- Privacy & Lockdown -----
function privacyCard(s) {
  const body = h('div', {});
  const btn = h('button', { class: 'btn' }, 'Check');
  const load = async () => {
    btn.disabled = true;
    fill(body, loadingCard('Checking how the server is locked down…'));
    const c = await safe(() => api.call('privacy:check', s.id));
    btn.disabled = false;
    if (!onSecurity(s)) return;
    if (c) { btn.textContent = 'Re-check'; fill(body, privacyView(s, c, load)); } else fill(body);
  };
  btn.addEventListener('click', load);
  return h('div', { class: 'card', style: 'margin-top:14px' },
    h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:260px' },
        h('h2', { style: 'margin:0 0 4px' }, '🔒 Privacy & Lockdown'),
        h('div', { class: 'muted small' }, 'Lock the server down (key-only SSH, firewall, fail2ban), clear old login records, and auto-delete old logs so your IP does not sit there.')),
      btn),
    body);
}

function statusRow(good, label, detail) {
  return h('div', { style: 'display:flex;gap:10px;padding:6px 0;border-bottom:1px solid var(--line)' },
    h('div', { style: `width:20px;font-weight:700;color:${good ? 'var(--ok)' : 'var(--warn)'}` }, good ? '✔' : '!'),
    h('div', { style: 'flex:1;min-width:0' }, h('b', {}, label), detail ? h('span', { class: 'muted small' }, ' — ' + detail) : null));
}

function privacyView(s, c, refresh) {
  const days = h('input', { type: 'number', value: String(c.retentionDays || 14), min: '1', max: '365', style: 'width:80px' });
  const setRetention = async () => {
    const j = await safe(() => api.call('privacy:retention', s.id, Number(days.value) || 14));
    if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
  };
  return h('div', { style: 'margin-top:10px' },
    statusRow(!c.passwordLogin, c.passwordLogin ? 'Password login is ON' : 'Password login is OFF', c.passwordLogin ? 'anyone can try to guess your password' : 'only your SSH key works — good'),
    statusRow(c.keys > 0, c.keys > 0 ? `SSH key installed (${c.keys})` : 'No SSH key installed', c.keys > 0 ? null : 'add your key before turning off password login'),
    statusRow(c.port !== 22, `SSH port ${c.port}`, c.port === 22 ? 'the default port bots hammer all day' : 'moved off the default — good'),
    statusRow(c.ufwOn, c.ufwOn ? 'Firewall is on' : 'Firewall is off'),
    statusRow(c.fail2banOn, c.fail2banOn ? 'fail2ban is on' : 'fail2ban is off', c.fail2banOn ? 'auto-bans password guessers' : null),
    statusRow(c.retentionDays > 0, c.retentionDays > 0 ? `Logs auto-deleted after ${c.retentionDays} day(s)` : 'Logs are kept forever', c.retentionDays > 0 ? null : 'old login IPs pile up'),
    c.logins ? h('div', { class: 'muted small', style: 'margin:8px 0' }, `About ${c.logins} past login records are stored on the server.`) : null,
    h('div', { class: 'row', style: 'margin-top:12px;flex-wrap:wrap;gap:8px' },
      h('button', { class: 'btn primary', onclick: () => lockdownModal(s, c) }, 'Lock it down…'),
      h('button', { class: 'btn', onclick: () => clearLoginsModal(s) }, 'Clear old login history…')),
    h('div', { class: 'row', style: 'margin-top:10px;align-items:center;gap:8px' },
      h('span', { class: 'muted small' }, 'Auto-delete logs older than'), days, h('span', { class: 'muted small' }, 'days'),
      h('button', { class: 'btn small', onclick: setRetention }, 'Set')),
    h('div', { class: 'note info', style: 'margin-top:12px' }, h('b', {}, 'Hide your location best of all: '),
      'connect through a VPN or a small jump server, so your home/office IP never reaches the server in the first place.'));
}

async function lockdownModal(s, c) {
  // ServerSnap itself logging in with the password would be locked out: the SSH login card makes its key first
  const usesPassword = s.authType !== 'key';
  const keyOnly = h('input', { type: 'checkbox', checked: !usesPassword && c.keys > 0 && c.passwordLogin, disabled: usesPassword || c.keys < 1 });
  const f2b = h('input', { type: 'checkbox', checked: !c.fail2banOn });
  const fw = h('input', { type: 'checkbox', checked: !c.ufwOn });
  const portOn = h('input', { type: 'checkbox', checked: c.port === 22 });
  const portNum = h('input', { type: 'number', value: '2222', min: '1024', max: '65535', style: 'width:90px' });
  const item = (input, title, detail) => h('label', { class: 'check' }, input, h('div', { class: 't' }, h('b', {}, title), detail ? h('div', { class: 'muted small' }, detail) : null));
  const ok = await new Promise((resolve) => {
    const done = (v) => { closeModal(); resolve(v); };
    openModal(h('h1', {}, 'Lock down ' + s.name),
      item(keyOnly, 'Key-only SSH (no password login)', usesPassword
        ? 'Turned off here: ServerSnap logs in with the password and would be locked out. Use "Use a key and turn off password login" in the SSH login card instead: it makes ServerSnap\'s key, tests it, then turns passwords off.'
        : c.keys < 1 ? 'Turned off here: no SSH key is installed, so this would lock you out. Add your key first.' : 'Only your SSH key works. Password guessing becomes useless.'),
      h('label', { class: 'check' }, portOn, h('div', { class: 't' }, h('b', {}, 'Move SSH off port 22 to'), ' ', portNum,
        h('div', { class: 'muted small' }, 'Bots stop finding it. ServerSnap keeps 22 open until you confirm the new port works.'))),
      item(f2b, 'fail2ban', 'Auto-bans an IP after 6 wrong SSH tries.'),
      item(fw, 'Firewall', 'Only SSH, 80 and 443 open to the internet.'),
      h('div', { class: 'note info' }, 'After this: open a ', h('b', {}, 'new'), ' SSH window and log in to check it works ', h('b', {}, 'before'), ' you close your current one.'),
      h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: () => done(false) }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => done(true) }, 'Lock it down')));
  });
  if (!ok) return;
  const opts = { keyOnly: keyOnly.checked, fail2ban: f2b.checked, firewall: fw.checked, sshPort: portOn.checked ? Number(portNum.value) || 0 : 0 };
  if (!opts.keyOnly && !opts.fail2ban && !opts.firewall && !opts.sshPort) return toast('Nothing was ticked.');
  const j = await safe(() => api.call('privacy:lockdown', s.id, opts));
  if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
}

async function clearLoginsModal(s) {
  const web = h('input', { type: 'checkbox' });
  const ok = await new Promise((resolve) => {
    const done = (v) => { closeModal(); resolve(v); };
    openModal(h('h1', {}, 'Clear old login history?'),
      h('div', { class: 'muted' }, 'This wipes the record of who logged in and from which IP (', h('span', { class: 'mono' }, 'last'), ', ', h('span', { class: 'mono' }, 'lastlog'), ', and the SSH auth logs). Useful so an old office IP is not stored on the server.'),
      h('label', { class: 'check' }, web, h('div', { class: 't' }, h('b', {}, 'Also clear the website (nginx) access logs'), h('div', { class: 'muted small' }, 'Visitor IP records for your sites.'))),
      h('div', { class: 'note' }, 'Honest note: these logs are also what show you a break-in. Clear them when things are calm, not during a problem.'),
      h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: () => done(false) }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => done(true) }, 'Clear it')));
  });
  if (!ok) return;
  const j = await safe(() => api.call('privacy:clear', s.id, web.checked));
  if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
}

function securityReport(s, r) {
  const byProject = new Map();
  for (const d of r.dangers) {
    const k = d.project || `_${d.container || d.name}`;
    byProject.set(k, [...(byProject.get(k) || []), d]);
  }
  const dangerCards = [...byProject.values()].map((list) => {
    const d0 = list[0];
    const fixable = list.filter((d) => d.fix.ok);
    return h('div', { class: 'card', style: 'border-color:var(--bad)' },
      h('div', { class: 'row' },
        h('h2', { style: 'flex:1;margin:0' }, d0.project ? `Project ${d0.project}` : d0.name, h('span', { class: 'pill bad' }, 'open to everyone')),
        fixable.length ? h('button', { class: 'btn primary danger-fill', onclick: () => lockModal(s, d0.project, fixable) }, fixable.length > 1 ? 'Close them' : 'Close it') : null),
      list.map((d) => h('div', { style: 'margin-top:8px' },
        h('div', {}, h('b', {}, d.name), ` on port ${d.host}`, d.container ? h('span', { class: 'muted small mono' }, `  ${d.container} · ${d.image}`) : null),
        d.fix.ok ? h('div', { class: 'muted small' }, `Will become 127.0.0.1:${d.host}:${d.port} in ${d.fix.file}.`) : h('div', { class: 'note' }, d.fix.why))));
  });
  return [
    r.dangers.length ? h('div', { class: 'note bad' }, h('b', {}, `${r.dangers.length} database${r.dangers.length > 1 ? 's are' : ' is'} open to the whole internet. `),
      'Close them: the apps keep working, because they reach the database inside Docker by its service name (like mongodb://db:27017).')
      : h('div', { class: 'note info' }, h('b', {}, 'No database is open to the internet. '), 'Good.'),
    dangerCards,
    h('div', { class: 'card' }, h('h2', {}, 'Other open ports'),
      r.open.length ? h('table', {}, h('tr', {}, h('th', {}, 'Port'), h('th', {}, 'What'), h('th', {})),
        r.open.map((o) => h('tr', {}, h('td', { class: 'mono' }, o.port), h('td', {}, o.what),
          h('td', {}, o.kind === 'normal' ? h('span', { class: 'pill ok' }, 'normal') : o.kind === 'app' ? h('span', { class: 'pill' }, 'app port') : h('span', { class: 'pill warn' }, 'check'))))) : h('div', { class: 'muted' }, 'None.'),
      h('div', { class: 'muted small', style: 'margin-top:8px' }, 'App ports (backend, admin panel) are left as they are: your admin panel may use them directly (like http://IP:8082/api). ' +
        `Firewall (ufw): ${r.ufw || 'not installed'}.`)),
  ];
}

async function lockModal(s, project, list) {
  const local = [...new Set(list.flatMap((d) => d.localFolders || []))];
  const also = h('input', { type: 'checkbox', checked: true });
  const ok = await new Promise((resolve) => {
    const done = (v) => { closeModal(); resolve(v); };
    openModal(h('h1', {}, `Close the database${list.length > 1 ? 's' : ''} of ${project}?`),
      h('ul', {},
        h('li', {}, `docker-compose.yml on the server: ${list.map((d) => `${d.host}:${d.port} → 127.0.0.1:${d.host}:${d.port}`).join(', ')} (a copy of the old file is kept).`),
        h('li', {}, `${[...new Set(list.map((d) => d.service))].join(', ')} restart${list.length > 1 ? '' : 's'}: a few seconds without the database. Data stays (it is in the volume).`),
        h('li', {}, 'ServerSnap checks the port is closed and the database runs again. If anything is wrong, the old file comes back by itself.')),
      h('div', { class: 'note info' }, 'After this, MongoDB Compass on your PC cannot connect to IP:port directly anymore. Use an SSH tunnel (Compass → "SSH Tunnel" tab, same login as the server).'),
      local.length ? h('label', { class: 'check' }, also, h('div', { class: 't' }, h('b', {}, `Also change docker-compose.yml in ${local.join(', ')}`),
        h('div', { class: 'muted small' }, 'Otherwise the next Deploy from this PC opens the port again.'))) : null,
      h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: () => done(false) }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => done(true) }, 'Close it')));
  });
  if (!ok) return;
  const j = await safe(() => api.call('security:lock', s.id, project, [...new Set(list.map((d) => d.service))], local.length && also.checked));
  if (j) { state.jobs.set(j.id, j); go({ name: 'activity' }); }
}

// ----- Site Doctor: why is my website down? -----
const LEVEL_ICON = { ok: '✔', warn: '!', fail: '✖' };
const LEVEL_COLOR = { ok: 'var(--ok)', warn: 'var(--warn)', fail: 'var(--bad)' };

function doctorTab(s) {
  const domain = h('input', { type: 'text', placeholder: 'example.com', style: 'flex:1;min-width:220px', value: state.doctorDomain || '' });
  const cdn = h('input', { type: 'checkbox' });
  const btn = h('button', { class: 'btn primary' }, 'Check');
  const chips = h('div', { class: 'row', style: 'margin-top:8px' });
  const body = h('div', {});
  const run = async () => {
    const d = domain.value.trim();
    if (!d) return domain.focus();
    state.doctorDomain = d;
    btn.disabled = true;
    fill(body, h('div', { class: 'card' }, h('div', { class: 'muted' }, `Checking ${d}: DNS, the internet side, nginx, the app behind it, HTTPS, disk…`), h('div', { class: 'bar indeterminate' }, h('i'))));
    const r = await safe(() => api.call('doctor:check', s.id, d, cdn.checked));
    btn.disabled = false;
    if (state.page.name !== 'server' || state.page.id !== s.id || state.page.tab !== 'doctor') return;
    fill(body, r ? doctorReport(s, r, run) : null);
  };
  btn.addEventListener('click', run);
  domain.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  (async () => {
    const list = (await safe(() => api.call('deploy:list', s.id))) || [];
    const names = [...new Set(list.flatMap((d) => (d.config ? d.config.sites.filter((x) => x.enabled && x.domain).map((x) => x.domain) : [])))];
    fill(chips, names.length ? ['Your domains:', names.map((n) => h('button', { class: 'btn small', onclick: () => { domain.value = n; run(); } }, n))] : null);
  })();
  return h('div', {},
    h('div', { class: 'card' },
      h('h2', { style: 'margin:0 0 4px' }, 'Why is my website down?'),
      h('div', { class: 'muted small', style: 'margin-bottom:10px' }, 'One check of everything between a visitor and your app. You get a plain answer, and a fix button when ServerSnap can fix it.'),
      h('div', { class: 'row' }, domain, btn),
      h('label', { class: 'check', style: 'border:none;padding:4px 0' }, cdn, h('div', { class: 't' }, 'This domain is behind Cloudflare / a proxy on purpose')),
      chips),
    body);
}

function doctorReport(s, r, again) {
  return h('div', {},
    h('div', { class: `note ${r.level === 'ok' ? 'info' : 'bad'}`, style: r.level === 'warn' ? 'border-color:var(--warn)' : '' }, h('b', {}, r.verdict)),
    h('div', { class: 'card' },
      r.findings.map((f) => h('div', { style: 'display:flex;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)' },
        h('div', { style: `width:20px;font-weight:700;color:${LEVEL_COLOR[f.level]}` }, LEVEL_ICON[f.level]),
        h('div', { style: 'flex:1;min-width:0' },
          h('div', {}, h('b', {}, f.title), ' — ', f.text),
          f.fix ? h('button', { class: 'btn small', style: 'margin-top:6px', onclick: async (e) => {
            e.target.disabled = true;
            const msg = await safe(() => api.call('doctor:fix', s.id, f.fix));
            e.target.disabled = false;
            if (msg) { toast(msg); setTimeout(again, 4000); }
          } }, f.fix.label) : null,
          f.logs && f.logs.length ? h('details', {}, h('summary', {}, 'Last lines of its log'), h('pre', { class: 'mono small', style: 'white-space:pre-wrap;max-height:220px;overflow:auto' }, f.logs.join('\n'))) : null))),
      r.errlog.length ? h('details', { style: 'margin-top:8px' }, h('summary', {}, 'nginx error log (last lines)'), h('pre', { class: 'mono small', style: 'white-space:pre-wrap' }, r.errlog.join('\n'))) : null,
      h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn', onclick: again }, 'Check again'))));
}

// ----- new client from a template -----
async function templateModal(s, linked) {
  let source = null;
  const domain = h('input', { type: 'text', placeholder: 'newclient.com' });
  const brand = h('input', { type: 'text', placeholder: 'newclient' });
  const target = h('input', { type: 'text', placeholder: 'D:\\NewClient' });
  const err = h('div', { class: 'note bad hidden' });
  const picked = h('div', { class: 'muted small mono' }, 'No template chosen yet.');
  const sources = h('div', { class: 'row' });
  let targetTouched = false;
  let brandTouched = false;
  target.addEventListener('input', () => { targetTouched = true; });
  brand.addEventListener('input', () => { brandTouched = true; });
  const suggest = () => {
    const label = domain.value.trim().toLowerCase().replace(/^https?:\/\//, '').split('.')[0] || '';
    if (!brandTouched) brand.value = label;
    if (!targetTouched && source && label) target.value = source.replace(/[\\/][^\\/]+[\\/]?$/, '') + '\\' + label.charAt(0).toUpperCase() + label.slice(1);
  };
  domain.addEventListener('input', suggest);
  const pick = (f) => { source = f; picked.textContent = f; for (const b of sources.children) b.classList.toggle('primary', b.dataset.f === f); suggest(); };
  fill(sources, (linked || []).filter((d) => d.config).map((d) => h('button', { class: 'btn small', 'data-f': d.folder, onclick: () => pick(d.folder) }, d.folder.split(/[\\/]/).pop())),
    h('button', { class: 'btn small', onclick: async () => { const f = await safe(() => api.call('dialog:folder', 'Choose the template project (for example D:\\king)')); if (f) pick(f); } }, 'Choose a folder…'));
  const next = h('button', { class: 'btn primary' }, 'Preview the changes');
  next.addEventListener('click', async () => {
    err.classList.add('hidden');
    if (!source) { err.textContent = 'Choose the template project first.'; err.classList.remove('hidden'); return; }
    next.disabled = true;
    next.textContent = 'Reading the template…';
    try {
      const p = await api.call('template:plan', s.id, { source, target: target.value.trim(), newDomain: domain.value.trim(), newBrand: brand.value.trim() });
      templatePreview(s, p);
    } catch (e) {
      err.textContent = e.message;
      err.classList.remove('hidden');
      next.disabled = false;
      next.textContent = 'Preview the changes';
    }
  });
  openModal(h('h1', {}, 'New client from a template'),
    h('div', { class: 'muted', style: 'margin:-6px 0 12px' }, 'Copies a project you already have (like King) to a new folder and makes it a separate client: new domain, brand name, free ports, this server\'s IP, new passwords, database closed. The template folder is not changed.'),
    h('label', { class: 'field' }, 'Template project', sources), picked,
    h('div', { class: 'grid2', style: 'margin-top:10px' },
      h('label', { class: 'field' }, 'New client\'s domain', domain),
      h('label', { class: 'field' }, 'New brand name (replaces the old one in texts)', brand)),
    h('label', { class: 'field', style: 'margin-top:8px' }, 'New folder on this PC', target),
    err,
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), next));
  $('#modalCard').classList.add('wide');
}

function templatePreview(s, p) {
  const portRows = p.ports.map((x) => {
    const inp = h('input', { type: 'number', min: 1, max: 65535, value: x.to, style: 'width:100px' });
    return { x, inp, el: h('tr', {}, h('td', {}, x.service), h('td', { class: 'mono' }, `${x.from} → `), h('td', {}, inp), h('td', { class: 'muted small' }, `inside the container: ${x.container}`)) };
  });
  const pairRows = p.pairs.map((x) => {
    const on = h('input', { type: 'checkbox', checked: x.on });
    const to = x.hidden ? null : h('input', { type: 'text', value: x.to, style: 'width:100%' });
    const el = h('tr', {},
      h('td', {}, on),
      h('td', {}, h('b', {}, x.label), h('div', { class: 'muted small' }, `${x.count} times in ${x.files} file${x.files === 1 ? '' : 's'}`)),
      h('td', { class: 'mono small' }, x.hidden ? h('span', { class: 'muted' }, 'old password') : x.from),
      h('td', {}, x.hidden ? h('span', { class: 'muted small' }, 'a new random one') : to),
      h('td', {}, x.examples && x.examples.length ? h('details', {}, h('summary', { class: 'small' }, 'where'), h('pre', { class: 'mono small', style: 'white-space:pre-wrap;max-width:360px' }, x.examples.join('\n'))) : null));
    return { x, on, to, el };
  });
  const lockDb = h('input', { type: 'checkbox', checked: p.lockDb });
  const err = h('div', { class: 'note bad hidden' });
  const bar = h('div', { class: 'bar hidden' }, h('i', { style: 'width:0%' }));
  const go = h('button', { class: 'btn primary' }, 'Create the new client');
  go.addEventListener('click', async () => {
    err.classList.add('hidden');
    const plan = { ...p,
      ports: portRows.map((r) => ({ ...r.x, to: Number(r.inp.value) || r.x.to })),
      pairs: pairRows.map((r) => ({ ...r.x, on: r.on.checked, to: r.to ? r.to.value : r.x.to })),
      lockDb: lockDb.checked };
    const dup = plan.ports.map((x) => x.to).find((v, i, a) => a.indexOf(v) !== i);
    if (dup) { err.textContent = `Port ${dup} is used twice.`; err.classList.remove('hidden'); return; }
    go.disabled = true;
    go.textContent = 'Copying…';
    bar.classList.remove('hidden');
    const off = api.onTemplateProgress((e) => { bar.firstChild.style.width = `${Math.round((e.done / Math.max(1, e.total)) * 100)}%`; });
    try {
      const r = await api.call('template:create', s.id, plan);
      off();
      await loadServers();
      openModal(h('h1', {}, 'New client created'),
        h('p', {}, `${r.folder}: ${r.files} files copied, ${r.changed} changed for the new client.`),
        r.notSaved ? h('div', { class: 'note bad' }, `Deploy settings need a look: ${r.notSaved.join(' ')}`) : h('div', { class: 'note info' }, 'Deploy settings are ready (snap.json). Websites are built on the first deploy, because the old dist folders hold the old domain.'),
        h('div', { class: 'note' }, 'Before deploying: point the new domains to this server (A records), and look at the logo, colours and texts — ServerSnap only changed names, addresses and passwords. The new client starts with an empty database.'),
        h('div', { class: 'modal-foot' },
          h('button', { class: 'btn', onclick: () => api.call('deploy:openFolder', r.folder) }, 'Open folder'),
          h('button', { class: 'btn', onclick: () => { closeModal(); state.page.tab = 'deploy'; render(); } }, 'Close'),
          h('button', { class: 'btn primary', onclick: () => { state.page.tab = 'deploy'; render(); deployModal(s, r.folder); } }, 'Check deploy settings')));
    } catch (e) {
      off();
      err.textContent = e.message;
      err.classList.remove('hidden');
      go.disabled = false;
      go.textContent = 'Create the new client';
    }
  });
  fill($('#modalCard'),
    h('h1', {}, `${p.source.split(/[\\/]/).pop()} → ${p.target.split(/[\\/]/).pop()}`),
    h('div', { class: 'muted small mono', style: 'margin:-8px 0 12px' }, `${p.target} · ${p.fileCount} files · ${fmtBytes(p.totalBytes)} · project "${p.project}"`),
    p.serverChecked ? null : h('div', { class: 'note' }, 'Could not look at the server, so free ports are picked only from your other project folders. Check them below.'),
    h('div', { class: 'card' }, h('h2', {}, 'Ports (new free ones on this server)'),
      portRows.length ? h('table', {}, portRows.map((r) => r.el)) : h('div', { class: 'muted' }, 'No published ports in docker-compose.yml.'),
      h('label', { class: 'check', style: 'border:none;padding:6px 0 0' }, lockDb, h('div', { class: 't' }, h('b', {}, 'Close the database to the internet'), h('div', { class: 'muted small' }, '127.0.0.1 in front of the MongoDB / Redis / MySQL ports')))),
    h('div', { class: 'card' }, h('h2', {}, 'Text changed in the copied files'),
      pairRows.length ? h('div', { class: 'table-wrap' }, h('table', {}, h('tr', {}, h('th', {}), h('th', {}, 'What'), h('th', {}, 'Old'), h('th', {}, 'New'), h('th', {})), pairRows.map((r) => r.el)))
        : h('div', { class: 'muted' }, 'Nothing found to change.'),
      h('div', { class: 'muted small', style: 'margin-top:6px' }, 'Look at "where" for the brand name: it also changes e-mail addresses and links that contain it.')),
    p.skipped.length ? h('div', { class: 'muted small' }, `Not copied: ${p.skipped.join(', ')} (installed / built again on deploy).`) : null,
    err, bar,
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: () => templateModal(s, []) }, 'Back'), go));
}

async function runScan(id) {
  state.scanStep = { id, step: 'Connecting…' };
  render();
  const v = await safe(() => api.call('servers:scan', id));
  state.scanStep = null;
  if (v) toast('Scan finished');
  render();
}

async function testServer(id) {
  toast('Connecting…');
  const r = await safe(() => api.call('servers:test', id));
  if (!r) return;
  const privText = { root: 'logged in as root', sudo: 'admin rights through sudo', 'sudo-pass': 'admin rights through sudo (password)', none: 'NO admin rights: backups will be incomplete' }[r.priv];
  toast(`Connected to ${r.hostname} (${r.os}) — ${privText}`, r.priv === 'none');
}

async function startBackup(id) {
  const j = await safe(() => api.call('backup:start', id));
  if (j) { state.jobs.set(j.id, j); await loadServers(); go({ name: 'activity' }); }
}

// ----- add / edit server -----
function serverModal(existing) {
  const s = existing || { port: 22, username: 'root', authType: 'password', has: {} };
  const f = {
    name: h('input', { type: 'text', value: s.name || '', placeholder: 'My website server' }),
    host: h('input', { type: 'text', value: s.host || '', placeholder: '203.0.113.10 or server.example.com' }),
    port: h('input', { type: 'number', value: s.port || 22 }),
    username: h('input', { type: 'text', value: s.username || 'root' }),
    password: h('input', { type: 'password', placeholder: s.has.password ? '•••••• (saved — leave empty to keep)' : '' }),
    keyPath: h('input', { type: 'text', value: s.keyPath || '', placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519' }),
    passphrase: h('input', { type: 'password', placeholder: s.has.passphrase ? '•••••• (saved)' : 'Only if the key has one' }),
    sudoPassword: h('input', { type: 'password', placeholder: s.has.sudoPassword ? '•••••• (saved)' : 'Only if not root and different from the login password' }),
    hostDbPassword: h('input', { type: 'password', placeholder: s.has.hostDbPassword ? '•••••• (saved)' : 'Only if MySQL on the server asks for one' }),
  };
  let auth = s.authType || 'password';
  const pwBox = h('div', {}, h('label', { class: 'field' }, 'Password', f.password));
  const keyBox = h('div', { class: 'grid2' },
    h('label', { class: 'field' }, 'SSH key file', h('div', { class: 'row' }, h('div', { style: 'flex:1' }, f.keyPath),
      h('button', { class: 'btn', onclick: async () => { const p = await safe(() => api.call('dialog:keyFile')); if (p) f.keyPath.value = p; } }, 'Browse'))),
    h('label', { class: 'field' }, 'Key passphrase', f.passphrase));
  const syncAuth = () => { pwBox.classList.toggle('hidden', auth !== 'password'); keyBox.classList.toggle('hidden', auth !== 'key'); };
  const radio = h('div', { class: 'radio' }, ...[['password', 'Password'], ['key', 'SSH key']].map(([v, l]) =>
    h('label', {}, h('input', { type: 'radio', name: 'auth', value: v, checked: auth === v, onchange: () => { auth = v; syncAuth(); } }), l)));
  syncAuth();
  const err = h('div', { class: 'note bad hidden' });
  const saveBtn = h('button', { class: 'btn primary' }, existing ? 'Save' : 'Save & connect');

  saveBtn.addEventListener('click', async () => {
    err.classList.add('hidden');
    if (!f.host.value.trim()) { err.textContent = 'Enter the server address.'; err.classList.remove('hidden'); return; }
    const input = {
      id: s.id, name: f.name.value, host: f.host.value, port: Number(f.port.value) || 22, username: f.username.value,
      authType: auth, keyPath: auth === 'key' ? f.keyPath.value.trim() : null,
    };
    for (const k of ['password', 'passphrase', 'sudoPassword', 'hostDbPassword']) if (f[k].value) input[k] = f[k].value;
    if (!existing && auth === 'password' && !input.password) { err.textContent = 'Enter the password.'; err.classList.remove('hidden'); return; }
    saveBtn.disabled = true;
    saveBtn.textContent = 'Connecting…';
    try {
      const saved = await api.call('servers:save', input);
      const changedLogin = !existing || existing.host !== saved.host || existing.port !== saved.port;
      if (changedLogin && existing) await api.call('servers:forgetKey', saved.id);
      if (!existing || changedLogin || input.password || input.keyPath !== existing.keyPath) {
        const t = await api.call('servers:test', saved.id);
        if (t.priv === 'none') toast('Connected, but this login has no admin rights. Use root or a sudo user for full backups.', true);
        else toast(`Connected to ${t.hostname}`);
      }
      closeModal();
      await loadServers();
      go({ name: 'server', id: saved.id, tab: 'what' });
      if (!existing) runScan(saved.id);
    } catch (e) {
      err.textContent = e.message;
      err.classList.remove('hidden');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = existing ? 'Save' : 'Save & connect';
    }
  });

  openModal(
    h('h1', {}, existing ? 'Edit server' : 'Add a server'),
    h('div', { class: 'grid2' },
      h('label', { class: 'field' }, 'Name', f.name),
      h('label', { class: 'field' }, 'Address (IP or domain)', f.host),
      h('label', { class: 'field' }, 'Username', f.username),
      h('label', { class: 'field' }, 'SSH port', f.port)),
    h('div', { style: 'margin:14px 0 8px' }, radio),
    pwBox, keyBox,
    h('details', {}, h('summary', {}, 'Advanced'),
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'sudo password', f.sudoPassword), h('label', { class: 'field' }, 'MySQL root password (server-installed MySQL)', f.hostDbPassword)),
      existing && existing.knownHostKey ? h('div', { class: 'small muted', style: 'margin-top:10px' }, 'Server key: ', h('span', { class: 'mono' }, existing.knownHostKey), ' ',
        h('button', { class: 'btn small', onclick: async () => { if (await safe(() => api.call('servers:forgetKey', existing.id), 'Server key forgotten. It will be learned on the next connection.')) loadServers(); } }, 'Forget server key')) : null),
    h('div', { class: 'muted small', style: 'margin-top:10px' }, 'Passwords are encrypted with your Windows account and never leave this PC.'),
    err,
    h('div', { class: 'modal-foot' },
      existing ? h('button', { class: 'btn danger', style: 'margin-right:auto', onclick: () => deleteServer(existing) }, 'Delete server') : null,
      h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), saveBtn));
  (existing ? f.name : f.host).focus();
}

function deleteServer(s) {
  openModal(h('h1', {}, `Delete ${s.name}?`),
    h('p', {}, 'The server is removed from ServerSnap. Your backup files stay on this PC and can still be restored.'),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: async () => {
        if (await safe(() => api.call('servers:remove', s.id), 'Server deleted')) { closeModal(); await loadServers(); go({ name: 'home' }); }
      } }, 'Delete')));
}

// ----- backups -----
async function renderBackups(main) {
  fill(main, h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', {}, 'Backups')), h('div', { class: 'muted' }, 'Loading…')));
  const list = (await safe(() => api.call('backups:list'))) || [];
  if (state.page.name !== 'backups') return;
  const importBtn = h('button', { class: 'btn', onclick: async () => {
    const m = await safe(() => api.call('backups:import'));
    if (m) restoreWizard(m);
  } }, 'Restore from a folder…');
  if (!list.length) {
    fill(main, h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', {}, 'Backups')), importBtn),
      h('div', { class: 'card empty' }, h('h1', {}, 'No backups yet'), h('p', {}, 'Open a server and press "Back up now".')));
    return;
  }
  const rows = list.map((b) => h('tr', {},
    h('td', {}, h('b', {}, b.server.name), h('div', { class: 'muted small' }, b.server.host)),
    h('td', { class: 'nowrap' }, fmtDate(b.createdAt)),
    h('td', {}, h('span', { class: `pill ${b.status}` }, b.status === 'ok' ? 'complete' : b.status)),
    h('td', { class: 'nowrap' }, fmtBytes(b.totalBytes)),
    h('td', { class: 'muted small' }, summaryOf(b)),
    h('td', { class: 'actions' },
      h('button', { class: 'btn small primary', onclick: () => restoreWizard(b) }, 'Restore…'), ' ',
      h('button', { class: 'btn small', onclick: () => api.call('backups:open', b.dir) }, 'Open folder'), ' ',
      h('button', { class: 'btn small danger', onclick: () => confirmDeleteBackup(b) }, 'Delete'))));
  fill(main, 
    h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', {}, 'Backups'), h('div', { class: 'meta' }, `${list.length} backup(s)`)), importBtn),
    h('div', { class: 'card' }, h('table', {}, h('thead', {}, h('tr', {}, ...['Server', 'Date', 'Status', 'Size', 'Contains', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows))));
}

function summaryOf(b) {
  const c = { database: 0, volume: 0, files: 0 };
  for (const i of b.items) if (i.status === 'ok' || i.status === 'warning') c[i.type]++;
  return [c.database && `${c.database} database(s)`, c.volume && `${c.volume} volume(s)`, c.files && `${c.files} folder(s)`].filter(Boolean).join(', ') || '—';
}

function confirmDeleteBackup(b) {
  openModal(h('h1', {}, 'Delete this backup?'), h('p', {}, `${b.server.name} — ${fmtDate(b.createdAt)} (${fmtBytes(b.totalBytes)}). This cannot be undone.`),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: async () => {
        if (await safe(() => api.call('backups:delete', b.dir), 'Backup deleted')) { closeModal(); render(); }
      } }, 'Delete')));
}

// ----- restore wizard -----
function restoreWizard(b) {
  const usable = b.items.filter((i) => i.status === 'ok' || i.status === 'warning');
  const checks = new Map(usable.map((i) => [i.id, h('input', { type: 'checkbox', checked: true })]));
  const target = h('select', {}, h('option', { value: '' }, '— choose a server —'),
    ...state.servers.map((s) => h('option', { value: s.id, selected: b.server && s.id === b.server.id }, `${s.name} (${s.host})`)));
  const installDocker = h('input', { type: 'checkbox', checked: true });
  const startProjects = h('input', { type: 'checkbox', checked: true });
  const useDumps = h('input', { type: 'checkbox', checked: true });
  const agree = h('input', { type: 'checkbox' });
  const planBox = h('div', { class: 'small' });
  const startBtn = h('button', { class: 'btn primary', disabled: true }, 'Start restore');
  const typeLabel = { database: 'Database', volume: 'Docker volume', files: 'Folder' };

  const opts = () => ({ items: [...checks].filter(([, c]) => c.checked).map(([id]) => id), installDocker: installDocker.checked, startProjects: startProjects.checked, useDumps: useDumps.checked });
  const refresh = async () => {
    startBtn.disabled = !(target.value && agree.checked && opts().items.length);
    const p = await safe(() => api.call('restore:plan', b.dir, opts()));
    if (!p) return;
    const t = state.servers.find((s) => s.id === target.value);
    fill(planBox, 
      h('b', {}, 'What will happen:'),
      h('ol', { style: 'margin:6px 0 0; padding-left:20px' },
        p.needsDocker ? h('li', {}, installDocker.checked ? 'Check Docker (install it if missing)' : 'Check Docker is installed') : null,
        p.files.length ? h('li', {}, `Put back ${p.files.length} folder(s): `, h('span', { class: 'mono' }, p.files.join(', '))) : null,
        p.volumes.length ? h('li', {}, `Refill ${p.volumes.length} Docker volume(s)`) : null,
        p.projects.length ? h('li', {}, `Start Docker project(s): ${p.projects.join(', ')}`) : null,
        p.dbs.length ? h('li', {}, `Load ${p.dbs.length} database copy(ies)`) : null),
      t && b.server && t.host !== b.server.host ? h('div', { class: 'note info' }, `Moving to a new server: when it is done, point your domain's DNS to ${t.host}.`) : null);
  };
  for (const c of [...checks.values(), installDocker, startProjects, useDumps, agree]) c.addEventListener('change', refresh);
  target.addEventListener('change', refresh);

  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    const j = await safe(() => api.call('restore:start', { dir: b.dir, targetServerId: target.value, options: opts() }));
    if (j) { closeModal(); state.jobs.set(j.id, j); go({ name: 'activity' }); } else startBtn.disabled = false;
  });

  openModal(
    h('h1', {}, 'Restore a backup'),
    h('div', { class: 'muted' }, `${b.server.name} — ${fmtDate(b.createdAt)} — ${fmtBytes(b.totalBytes)}`),
    h('div', { class: 'card', style: 'margin-top:14px' }, h('h2', {}, '1. What to put back'),
      usable.map((i) => h('label', { class: 'check' }, checks.get(i.id), h('div', { class: 't' }, h('b', {}, i.label), h('div', { class: 'muted small' }, typeLabel[i.type])), h('span', { class: 'size' }, fmtBytes(i.bytes))))),
    h('div', { class: 'card' }, h('h2', {}, '2. Onto which server'), target,
      h('div', { class: 'muted small', style: 'margin-top:6px' }, 'Moving host? Add the new server first (left menu → "+ Add server"), then pick it here.'),
      h('label', { class: 'check' }, installDocker, h('div', { class: 't' }, 'Install Docker if it is missing')),
      h('label', { class: 'check' }, startProjects, h('div', { class: 't' }, 'Start the Docker projects after restoring')),
      h('label', { class: 'check' }, useDumps, h('div', { class: 't' }, 'Use the safe database copies (recommended)', h('div', { class: 'muted small' }, 'Untick to use the raw database files instead.')))),
    h('div', { class: 'card' }, planBox),
    h('label', { class: 'check' }, agree, h('div', { class: 't' }, 'I understand that files, volumes and databases with the same names on that server will be replaced.')),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), startBtn));
  refresh();
}

// ----- activity -----
let activityTimer = null;
function scheduleActivityRender() {
  if (state.page.name !== 'activity' || activityTimer) return;
  activityTimer = setTimeout(() => { activityTimer = null; if (state.page.name === 'activity') renderActivity($('#main')); }, 400);
}

function renderActivity(main) {
  const jobs = [...state.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  const stateLabel = { running: 'running', done: 'finished', partial: 'finished with problems', failed: 'failed', stopped: 'stopped' };
  const statePill = { running: 'running', done: 'ok', partial: 'warn', failed: 'bad', stopped: 'warn' };
  const logEls = [];
  const cards = jobs.map((j) => {
    const items = Object.entries(j.items || {});
    const logEl = h('div', { class: 'log' }, (j.log || []).slice(-300).map((l) => h('div', { class: l.level }, `${new Date(l.at).toLocaleTimeString()}  ${l.msg}`)));
    logEls.push(logEl);
    return h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h2', { style: 'flex:1;margin:0' }, j.title, h('span', { class: `pill ${statePill[j.state]}` }, stateLabel[j.state] || j.state)),
        h('span', { class: 'muted small' }, new Date(j.startedAt).toLocaleString()),
        j.state === 'running' ? h('button', { class: 'btn small danger', onclick: () => api.call('jobs:stop', j.id) }, 'Stop') : null,
        j.result && j.result.dir ? h('button', { class: 'btn small', onclick: () => api.call('backups:open', j.result.dir) }, 'Open folder') : null),
      j.state === 'running' && !items.length ? h('div', { class: 'bar indeterminate' }, h('i')) : null,
      items.length ? h('div', { class: 'items' }, items.map(([, it]) => {
        const total = it.total || (it.sizeKb ? it.sizeKb * 1024 : 0);
        const pct = it.status === 'ok' || it.status === 'warning' ? 100 : total && it.bytes ? Math.min(99, (it.bytes / total) * 100) : 0;
        return h('div', {},
          h('div', { class: 'it' }, h('span', { class: 'l' }, it.label), it.detail ? h('span', { class: 'muted small' }, it.detail) : null,
            h('span', { class: 'muted small' }, it.bytes ? fmtBytes(it.bytes) : ''), it.status ? h('span', { class: `pill ${it.status === 'running' ? 'running' : it.status}` }, it.status) : null),
          it.status === 'running' ? h('div', { class: `bar ${total ? '' : 'indeterminate'}` }, h('i', { style: total ? `width:${pct}%` : '' })) : null);
      })) : null,
      j.result && j.result.urls && j.result.urls.length ? h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'Live:'),
        j.result.urls.map((u) => h('button', { class: 'btn small', onclick: () => api.call('deploy:openUrl', u.replace(/\/?$/, '/')) }, u))) : null,
      j.result && j.result.error ? h('div', { class: 'note bad' }, j.result.error) : null,
      logEl);
  });
  fill(main, 
    h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', {}, 'Activity')),
      jobs.some((j) => j.state !== 'running') ? h('button', { class: 'btn', onclick: async () => { await api.call('jobs:clear'); await loadJobs(); render(); } }, 'Clear finished') : null),
    cards.length ? cards : h('div', { class: 'card empty' }, h('h1', {}, 'Nothing running'), h('p', {}, 'Backups and restores show their progress here.')));
  for (const el of logEls) el.scrollTop = el.scrollHeight;
}

async function loadJobs() {
  const list = (await safe(() => api.call('jobs:list'))) || [];
  state.jobs = new Map(list.map((j) => [j.id, j]));
  renderSide();
}

// ----- settings -----
async function renderSettings(main) {
  const st = await safe(() => api.call('settings:get'));
  if (!st || state.page.name !== 'settings') return;
  const root = h('input', { type: 'text', value: st.backupRoot || '', placeholder: st.defaultBackupRoot });
  const token = h('input', { type: 'password', placeholder: st.telegram.hasToken ? '•••••• (saved)' : '123456:ABC-DEF…' });
  const chat = h('input', { type: 'text', value: st.telegram.chatId, placeholder: 'e.g. 123456789' });
  const tray = h('input', { type: 'checkbox', checked: st.closeToTray });
  const boot = h('input', { type: 'checkbox', checked: st.startWithWindows });
  const save = async (quiet) => {
    const input = { backupRoot: root.value.trim() || null, closeToTray: tray.checked, startWithWindows: boot.checked, telegram: { chatId: chat.value } };
    if (token.value) input.telegram.token = token.value;
    return safe(() => api.call('settings:set', input), quiet ? null : 'Saved');
  };
  fill(main, 
    h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', {}, 'Settings'), h('div', { class: 'meta' }, `ServerSnap ${st.version}`))),
    updateCard('ServerSnap'),
    h('div', { class: 'card' }, h('h2', {}, 'Backup folder'),
      h('label', { class: 'field' }, 'Where backups are kept (each server can also have its own)',
        h('div', { class: 'row' }, h('div', { style: 'flex:1' }, root),
          h('button', { class: 'btn', onclick: async () => { const p = await safe(() => api.call('dialog:folder', 'Where to keep backups')); if (p) root.value = p; } }, 'Choose…')))),
    h('div', { class: 'card' }, h('h2', {}, 'Telegram alerts'),
      h('div', { class: 'muted small', style: 'margin-bottom:10px' },
        '1) In Telegram, open @BotFather, send /newbot and copy the token. 2) Send any message to your new bot. 3) Open @userinfobot to see your chat ID.'),
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Bot token', token), h('label', { class: 'field' }, 'Chat ID', chat)),
      h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn', onclick: async () => {
        if (await save(true)) await safe(() => api.call('settings:testTelegram'), 'Test message sent — check Telegram');
      } }, 'Send test message'))),
    h('div', { class: 'card' }, h('h2', {}, 'App'),
      h('label', { class: 'check' }, tray, h('div', { class: 't' }, h('b', {}, 'Keep running in the tray when the window is closed'), h('div', { class: 'muted small' }, 'Needed for automatic backups.'))),
      h('label', { class: 'check' }, boot, h('div', { class: 't' }, h('b', {}, 'Start with Windows'), h('div', { class: 'muted small' }, 'Starts hidden in the tray.')))),
    h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => save(false) }, 'Save'),
      h('button', { class: 'btn ghost', onclick: () => api.call('app:openLog') }, 'Open log file')));
}

// ---------- wiring ----------
$('#addServer').addEventListener('click', () => serverModal());
for (const a of document.querySelectorAll('.side-nav a')) a.addEventListener('click', () => go({ name: a.dataset.page }));

api.onJob((j) => {
  const old = state.jobs.get(j.id);
  state.jobs.set(j.id, { ...old, ...j });
  if (j.state !== 'running') {
    const ok = j.state === 'done';
    toast(`${j.title}: ${ok ? 'finished' : j.state}`, !ok);
    loadServers().then(() => { if (state.page.name === 'server') render(); });
  }
  renderSide();
  scheduleActivityRender();
});
api.onJobEvent(({ jobId, event: e }) => {
  const j = state.jobs.get(jobId);
  if (!j) return;
  j.items = j.items || {};
  j.log = j.log || [];
  if (e.type === 'log') j.log.push(e);
  else if (e.type === 'item') j.items[e.item.id] = { label: e.item.label, status: e.item.status, bytes: e.item.bytes, sizeKb: e.item.sizeKb, detail: e.item.detail };
  else if (e.type === 'progress') { const it = j.items[e.id] || (j.items[e.id] = { label: e.id }); it.bytes = e.bytes; if (e.total) it.total = e.total; }
  else if (e.type === 'step') j.items[`step:${Object.keys(j.items).length}`] = { label: e.label, status: e.status, detail: e.detail };
  scheduleActivityRender();
});
api.onScanStep(({ id, step }) => {
  if (state.scanStep && state.scanStep.id === id) {
    state.scanStep.step = step;
    if (state.page.name === 'server' && state.page.id === id) render();
  }
});
api.onServersChanged(() => loadServers());
setInterval(() => { if (state.page.name !== 'activity') renderSide(); }, 60000);

(async () => {
  await loadServers();
  await loadJobs();
  render();
})();
