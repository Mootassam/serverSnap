'use strict';
// Runs a deploy for the Activity page: one step per part, live server output in the log.
//   mode: 'all' (Docker + websites) | 'docker' | 'sites'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const deploy = require('./deploy');
const local = require('./deploy-local');
const { KINDS } = require('./nginx-templates');
const sync = require('./deploy-sync');
const dataLoad = require('./deploy-data');
const dockerFix = require('./dockerfile-fix');
const watchdog = require('./watchdog');
const envCheck = require('./env-check');
const safety = require('./docker-safety');

const LONG = 60 * 60 * 1000;
const SEND_TRIES = 3;

const isLost = (err) => err && (err.code === 'CONNECTION_LOST' || /ECONNRESET|EPIPE|ETIMEDOUT|No response|keepalive|Not connected/i.test(err.message || ''));

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(Object.assign(new Error('Stopped.'), { code: 'ABORTED' }));
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(Object.assign(new Error('Stopped.'), { code: 'ABORTED' })); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Runs a generated script as root, turning its @@ markers into steps and its lines into the log.
async function runScript(remote, script, { say, step, signal, stepPrefix }) {
  const result = { fail: null, warnings: [], done: null, count: null };
  const parse = deploy.markerParser((kind, rest) => {
    if (kind === 'STEP') {
      const [id, status, detail] = rest.split('|');
      step(`${stepPrefix}:${id}`, null, status, detail);
    } else if (kind === 'WARN') { result.warnings.push(rest); say(rest, 'warn'); }
    else if (kind === 'FAIL') { result.fail = rest; say(rest, 'error'); }
    else if (kind === 'DONE') result.done = rest;
    else if (kind === 'COUNT') result.count = rest;
  }, (line) => say(line));
  const r = await remote.exec('bash -s', { root: true, stdin: script, onData: parse, signal, timeoutMs: LONG });
  parse('\n');
  if (r.code !== 0 && !result.fail) result.fail = (r.stderr || `exit code ${r.code}`).trim().split('\n').slice(-3).join(' ');
  return result;
}

/**
 * opts: { server (host…), folder, mode, siteIds?, connect(), signal, onEvent,
 *         full (send every file), cleanup (old images, default on), data (a backup to load, see deploy-data.js) }
 * Returns { status: 'ok' | 'partial' | 'failed', urls: [], problems: [] }
 * Order: build on this PC → checks (nothing on the server is changed until they pass) → Docker → websites.
 */
async function runDeploy({ server, folder, mode = 'all', siteIds = null, connect, signal, onEvent, full = false, cleanup = true, data = null }) {
  const say = (msg, level = 'info') => onEvent({ type: 'log', level, msg, at: Date.now() });
  const labels = {};
  const step = (id, label, status, detail) => {
    if (label) labels[id] = label;
    onEvent({ type: 'item', item: { id, label: labels[id] || id, status, detail: detail || '' } });
  };
  // A website whose code uses TradingView paths needs the Trading nginx file: switch it before anything else.
  let kinds = { fixed: [], cannot: [] };
  try { kinds = deploy.fixTradingKinds(folder); } catch (_) { /* invalid snap.json: validate() below explains it */ }
  for (const m of kinds.fixed) {
    say(`${m.folder}: its code uses ${m.found.join(', ')}, which only the Trading nginx file serves. ` +
      `Switched it from "${KINDS[m.kind] ? KINDS[m.kind].label : m.kind}" to "Trading" with live prices (saved in snap.json).`, 'warn');
  }
  const cfg = deploy.load(folder);
  const errs = deploy.validate(cfg);
  if (errs.length) throw new Error(errs.join(' '));
  const stamp = stampNow();
  const problems = [];
  const urls = [];
  let failed = 0;
  for (const m of kinds.cannot) {
    const msg = `${m.folder}: its code uses ${m.found.join(', ')}, but its nginx type is "${KINDS[m.kind] ? KINDS[m.kind].label : m.kind}" and no API port is set. ` +
      'Those parts will answer 404. Open Edit, set the API port and choose "Trading".';
    problems.push(msg); say(msg, 'warn');
  }
  const doDocker = mode !== 'sites' && cfg.docker;
  const sites = mode === 'docker' ? [] : cfg.sites.filter((s) => s.enabled && (!siteIds || siteIds.includes(s.id)));
  if (!doDocker && !sites.length) throw new Error(mode === 'docker' ? 'This project does not use Docker (see Edit).' : 'No website is switched on for this project (see Edit).');
  if (data && !doDocker) throw new Error('Loading a backup needs the Docker part of the deploy (Deploy everything or Docker only).');
  const compose = doDocker ? deploy.readCompose(folder) : null;
  if (doDocker && !compose) throw new Error('docker-compose.yml is missing in the project folder.');
  if (data) dataLoad.validate(data, compose);

  // ---------- 1. build the websites on this PC (a broken build stops here, before the server) ----------
  const dists = {};
  for (const site of sites) {
    if (!KINDS[site.kind].static) continue;
    const dir = path.join(folder, site.folder);
    if (site.build === 'build') {
      const id = `site:${site.id}:build`;
      step(id, `${site.domain}: build ${site.folder} on this PC`, 'running');
      try {
        dists[site.id] = await local.buildSite(dir, { signal, onLine: (l) => say(`[${site.folder}] ${l}`) });
      } catch (err) {
        if (err.code === 'ABORTED') throw err;
        step(id, null, 'failed');
        throw new Error(`${site.folder}: the build failed, so nothing was changed on the server. ${err.message}`);
      }
      if (!dists[site.id]) { step(id, null, 'failed'); throw new Error(`${site.folder}: the build finished but there is no dist/index.html. Nothing was changed on the server.`); }
      step(id, null, 'ok');
    } else {
      dists[site.id] = local.distOf(dir);
      if (!dists[site.id]) throw new Error(`${site.folder} has no dist/index.html. Choose "Build it now" for this website in Edit.`);
    }
  }

  // ---------- website Dockerfiles that run npm install / npm run build: never on the server ----------
  let sb = { fixed: [], cannot: [] };
  if (doDocker) {
    sb = dockerFix.fixServerBuilds(folder, compose);
    for (const x of sb.fixed) {
      say(`${x.folder}: its Dockerfile ran npm install / npm run build on the server. Switched it to the short nginx Dockerfile ` +
        `(COPY ./${x.output}): it is now built on this PC. Old file kept as ${x.folder}\\Dockerfile${dockerFix.BACKUP}` +
        `${x.wroteConf ? `; nginx.conf created (port ${x.port})` : ''}${x.fixedIgnore ? `; removed "${x.output}" from .dockerignore` : ''}.`, 'warn');
    }
    for (const x of [...sb.fixed, ...sb.cannot]) for (const w of x.warnings) { problems.push(w); say(w, 'warn'); }
    if (sb.cannot.length) {
      throw new Error('Stopped before changing anything on the server, so no website is built there. ' +
        sb.cannot.map((x) => `${x.folder}: ${x.reasons.join('; ')}.`).join(' '));
    }
  }

  // ---------- containers that only copy a finished build (admin): build them here too ----------
  const prebuilt = doDocker ? deploy.prebuiltServices(folder, compose) : [];

  // ---------- .env files: nothing pointing to localhost, nothing missing ----------
  {
    const websites = [
      ...sites.filter((s) => KINDS[s.kind].static && s.build === 'build').map((s) => path.join(folder, s.folder)),
      ...prebuilt.map((p) => path.join(folder, p.folder)),
    ];
    const backends = doDocker ? (compose.services || []).filter((s) => s.build)
      .map((s) => path.join(folder, String(s.build).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')))
      .filter((d) => !websites.includes(d) && !cfg.sites.some((x) => path.join(folder, x.folder) === d)) : [];
    const skipLocalhost = [...sb.fixed, ...sb.cannot].filter((x) => x.warnings.length).map((x) => path.join(folder, x.folder));
    for (const w of envCheck.checkEnv(folder, { websites, backends, compose, skipLocalhost })) { problems.push(w); say(w, 'warn'); }
  }
  for (const p of prebuilt) {
    const id = `prebuilt:${p.service}:build`;
    const dir = path.join(folder, p.folder);
    step(id, `${p.folder}: build on this PC (npm run ${p.script})`, 'running');
    try {
      await local.buildSite(dir, { signal, script: p.script, onLine: (l) => say(`[${p.folder}] ${l}`) });
    } catch (err) {
      if (err.code === 'ABORTED') throw err;
      step(id, null, 'failed');
      throw new Error(`${p.folder}: the build failed, so nothing was changed on the server. ${err.message}`);
    }
    const index = path.join(dir, p.output, 'index.html');
    if (!fs.existsSync(index)) { step(id, null, 'failed'); throw new Error(`${p.folder}: the build finished but there is no ${p.output}/index.html. Nothing was changed on the server.`); }
    p.sha1 = crypto.createHash('sha1').update(fs.readFileSync(index)).digest('hex');
    step(id, null, 'ok');
  }

  step('connect', 'Connect to the server', 'running');
  let remote = await connect();
  // Sending files survives a dropped connection: reconnect and send again. The upload only sends what
  // the server does not have yet, and nothing goes live until the files are all there.
  const sendWithRetry = async (label, fn) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn(remote);
      } catch (err) {
        if (err.code === 'ABORTED' || !isLost(err) || attempt >= SEND_TRIES) throw err;
        const wait = attempt * 10;
        say(`${label}: the connection dropped while sending files. Reconnecting in ${wait}s and carrying on ` +
          `(files already on the server are not sent again; try ${attempt + 1} of ${SEND_TRIES}).`, 'warn');
        try { remote.close(); } catch (_) { /* already closed */ }
        await sleep(wait * 1000, signal);
        remote = await connect();
      }
    }
  };
  try {
    if (remote.priv === 'none') throw new Error('Deploying needs root (or sudo) on the server.');
    const insp = deploy.parseInspect(await remote.run(deploy.inspectScript(), { root: true, timeoutMs: 60000 }));
    step('connect', null, 'ok', server.host);
    say(`Logs on the server: ${deploy.STATE_DIR}/logs/${cfg.project}-${stamp}.log`);

    // ---------- 2. checks: everything that would make the deploy stop halfway ----------
    step('checks', 'Checks before deploy (disk, ports, domains)', 'running');
    const fails = [];
    if (doDocker) {
      if (!insp.tools.docker) fails.push('Docker is not installed on the server. Press "Set up server" on the Deploy tab.');
      else if (!insp.tools.compose) fails.push('Docker Compose is not installed on the server. Press "Set up server" on the Deploy tab.');
      const conflicts = deploy.portConflicts(compose, cfg.project, insp);
      if (conflicts.length) {
        fails.push('These ports are already used on the server: ' + conflicts.map((c) => `${c.port} (${c.service}) by ${c.by}`).join('; ') +
          '. Change the port in docker-compose.yml (the left number in "8082:8082"), then deploy again.');
      }
    }
    const disk = sync.judgeChecks(sync.parseChecks(await remote.run(sync.checksScript(doDocker ? cfg.remoteDir : null), { root: true, timeoutMs: 30000 })), { needDocker: doDocker });
    fails.push(...disk.fails);
    for (const w of disk.warns) { problems.push(w); say(w, 'warn'); }
    const dnsInfo = {};
    for (const site of sites) {
      const info = { wwwOk: site.www, ws: site.kind === 'trading' && site.ws ? `ws.${deploy.baseDomain(site.domain)}` : '' };
      dnsInfo[site.id] = info;
      if (site.skipDnsCheck) continue;
      const r = await local.dnsCheck(site.domain, server.host);
      if (!r.ok) { fails.push(local.dnsMessage(site.domain, r)); continue; }
      if (site.www) {
        info.wwwOk = (await local.dnsCheck(`www.${site.domain}`, server.host)).ok;
        if (!info.wwwOk) say(`www.${site.domain} does not point to the server: the HTTPS certificate is made for ${site.domain} only.`, 'warn');
      }
      if (info.ws && !(await local.dnsCheck(info.ws, server.host)).ok) {
        const msg = `${info.ws} (live prices) does not point to the server, so it is skipped and live prices will not connect. Add an A record ${info.ws} → ${server.host} and deploy again.`;
        problems.push(msg); say(msg, 'warn');
        info.ws = '';
      }
    }
    if (fails.length) {
      step('checks', null, 'failed', `${fails.length} problem${fails.length === 1 ? '' : 's'}`);
      for (const f of fails) say(f, 'error');
      throw new Error(`Stopped before changing anything on the server. ${fails.join(' ')}`);
    }
    step('checks', null, 'ok', disk.warns.length ? 'with warnings' : 'all good');

    // ---------- 3. Docker ----------
    if (doDocker) {
      const same = deploy.serverProjects(insp).find((p) => p.name === cfg.project);
      if (same && same.workingDir && same.workingDir !== cfg.remoteDir) {
        say(`Note: project ${cfg.project} is already running from ${same.workingDir} on the server, but this deploy uses ${cfg.remoteDir}.`, 'warn');
      }
      // website folders that are uploaded as dist anyway do not need to go up with the project
      const skip = cfg.sites.filter((s) => s.enabled && s.kind !== 'proxy' && !(compose.services || []).some((x) => x.build && x.build.replace(/^\.\//, '').replace(/\/$/, '') === s.folder)).map((s) => `./${s.folder}`);
      for (const p of prebuilt) await remote.run(deploy.clearBuildScript(cfg, p), { root: true, timeoutMs: 60000, signal });
      step('upload', full ? 'Upload the project (every file)' : 'Upload the project (only what changed)', 'running');
      const up = await sendWithRetry('Project upload', (rem) => sync.syncDir(rem, folder, cfg.remoteDir, {
        exclude: [...(cfg.exclude || deploy.DEFAULT_EXCLUDE), ...skip], full, say, signal, name: cfg.project,
        onBytes: (b, total) => step('upload', null, 'running', `${Math.round((b / total) * 100)}%`),
      }));
      step('upload', null, 'ok', up.sent ? `${up.sent} file${up.sent === 1 ? '' : 's'} · ${(up.bytes / 1048576).toFixed(1)} MB` : 'nothing changed');
      // a copy of every running database, on the server, before anything changes
      if (safety.databases(compose).length) {
        step('dbbackup', 'Back up the databases before the deploy', 'running');
        const b = safety.parseBackup((await remote.exec('bash -s', { root: true, stdin: safety.backupScript(cfg.project, compose, stamp), timeoutMs: 60 * 60 * 1000, signal })).stdout);
        for (const x of b.saved) say(`Database "${x.service}" backed up: ${x.file} (${(x.bytes / 1048576).toFixed(1)} MB). The last ${safety.KEEP} are kept.`);
        for (const x of b.skipped) say(`Database "${x.service}": ${x.why}.`);
        for (const x of b.failed) { const m = `Database "${x.service}" could not be backed up before the deploy: ${x.why}`; problems.push(m); say(m, 'warn'); }
        step('dbbackup', null, b.failed.length ? 'warning' : 'ok', b.saved.length ? `${b.saved.length} saved on the server` : 'nothing running yet');
      }
      if (data) await dataLoad.loadData(remote, cfg, compose, data, { say, step, signal, stamp });
      if (cleanup) await remote.exec(sync.keepPreviousScript(cfg.project), { root: true, timeoutMs: 60000, signal });
      step('up:docker', 'Build and start the containers (can take a few minutes)', 'running');
      const r = await runScript(remote, deploy.upScript(cfg, stamp), { say, step, signal, stepPrefix: 'up' });
      if (r.fail) { step('up:docker', null, 'failed', r.fail); throw new Error(r.fail); }
      if (r.warnings.length) { problems.push(...r.warnings); step('up:docker', null, 'warning', r.count ? `${r.count} running` : ''); }
      // proof: the running container serves the exact index.html just built on this PC
      for (const p of prebuilt) {
        const id = `prebuilt:${p.service}:check`;
        step(id, `${p.folder}: check the container runs the new build`, 'running');
        const served = String(await remote.run(deploy.servedBuildScript(cfg, p), { root: true, timeoutMs: 30000, signal })).trim();
        if (served === p.sha1) step(id, null, 'ok');
        else {
          const msg = `${p.folder}: container "${p.service}" is NOT serving the new build${served ? '' : ' (could not read it)'}. Check it in the Docker tab.`;
          problems.push(msg); say(msg, 'warn'); step(id, null, 'warning');
        }
      }
      // only after a good start: the previous images stay (tagged), older leftovers go
      if (cleanup && !r.warnings.length) {
        step('cleanup', 'Clean up old Docker images', 'running');
        const c = await remote.exec(sync.cleanupScript(), { root: true, timeoutMs: 10 * 60 * 1000, signal });
        const freed = sync.freedText(c.stdout);
        step('cleanup', null, 'ok', freed ? `${freed} freed` : 'nothing to clean');
      }
    }

    // ---------- 4. websites ----------
    for (const site of sites) {
      const sid = `site:${site.id}`;
      const L = (t) => `${site.domain}: ${t}`;
      const { wwwOk, ws } = dnsInfo[site.id];
      try {
        // where the website lives on the server (an existing setup keeps its folder)
        let root = null;
        if (KINDS[site.kind].static) {
          const info = deploy.parseKv(await remote.run(deploy.siteInfoScript(site.domain), { root: true, timeoutMs: 30000 }));
          root = site.root || (info.root && deploy.isRootDir(info.root) ? info.root : null) || `/var/www/${site.domain}/html`;
          if (info.root && info.root !== root) say(`${site.domain} used ${info.root} before; it now uses ${root}.`, 'warn');
          else if (info.root) say(`${site.domain}: keeping its website folder ${root}`);
          // next to the live folder, starting from a copy of it; the server script swaps it in
          step(`${sid}:upload`, L(full ? 'upload the website (every file)' : 'upload the website (only what changed)'), 'running');
          const up = await sendWithRetry(`${site.domain} upload`, (rem) => sync.syncDir(rem, dists[site.id], root + '.new', {
            mirror: true, liveDir: root, full, say, signal, name: site.id,
            onBytes: (b, total) => step(`${sid}:upload`, null, 'running', `${Math.round((b / total) * 100)}%`),
          }));
          step(`${sid}:upload`, null, 'ok', up.sent || up.removed ? `${up.sent} new or changed, ${up.removed} removed · ${(up.bytes / 1048576).toFixed(1)} MB` : 'nothing changed');
        }
        // nginx + HTTPS + check (puts everything back by itself on failure)
        step(`${sid}:nginx`, L('nginx file'), 'running');
        step(`${sid}:ssl`, L('HTTPS'), site.ssl ? 'waiting' : 'skipped');
        step(`${sid}:check`, L('check the website answers'), 'waiting');
        const r = await runScript(remote, deploy.siteScript(cfg, site, { root, staged: !!root, ws, wwwOk, email: cfg.email, stamp }), { say, step, signal, stepPrefix: sid });
        if (r.fail) {
          for (const k of ['nginx', 'ssl', 'check']) step(`${sid}:${k}`, null, 'failed');
          throw new Error(r.fail);
        }
        if (r.warnings.length) problems.push(...r.warnings.map((w) => `${site.domain}: ${w}`));
        urls.push(r.done || `http://${site.domain}`);
        say(`✅ ${r.done || site.domain} is live.`);
      } catch (err) {
        if (err.code === 'ABORTED' || err.code === 'CONNECTION_LOST') throw err;
        failed++;
        problems.push(`${site.domain}: ${err.message}`);
        say(`${site.domain}: ${err.message}`, 'error');
      }
    }

    // ---------- Auto-repair: on by default once something is live ----------
    if (urls.length || doDocker) await ensureAutoRepair(remote, sites, { say, step });
  } finally {
    remote.close();
  }
  const status = !problems.length ? 'ok' : failed && !urls.length && !doDocker ? 'failed' : 'partial';
  return { status, urls, problems };
}

// Switches Auto-repair on when it was never set up. Switched off by hand = left off.
async function ensureAutoRepair(remote, sites, { say, step }) {
  try {
    const st = watchdog.parseStatus(await remote.run(watchdog.statusScript(), { root: true, timeoutMs: 30000 }));
    if (st.on) return;
    if (st.offByHand) { say('Auto-repair is off because it was switched off by hand. Switch it on in the Auto-repair tile.'); return; }
    step('autorepair', 'Switch on Auto-repair', 'running');
    await remote.run(watchdog.installScript(watchdog.deployDefaults(sites)), { root: true, timeoutMs: 60000 });
    step('autorepair', null, 'ok', 'checks every minute');
    say('Auto-repair is now on: every minute it restarts crashed containers and a stopped nginx, and cleans a full disk, even when this PC is off.');
  } catch (err) {
    if (err.code === 'ABORTED' || err.code === 'CONNECTION_LOST') throw err;
    say(`Could not switch on Auto-repair: ${err.message}. Switch it on in the Auto-repair tile.`, 'warn');
  }
}

// Puts back the containers of the previous Docker deploy (run again to switch back).
async function runDockerRollback({ folder, connect, signal, onEvent }) {
  const say = (msg, level = 'info') => onEvent({ type: 'log', level, msg, at: Date.now() });
  const step = (id, label, status, detail) => onEvent({ type: 'item', item: { id, label: label || id, status, detail: detail || '' } });
  const cfg = deploy.load(folder);
  if (!cfg.docker) throw new Error('This project does not use Docker.');
  const remote = await connect();
  try {
    const r = await runScript(remote, safety.rollbackScript(cfg), { say, step, signal, stepPrefix: 'docker' });
    if (r.fail) throw new Error(r.fail);
    say(`Containers of the previous deploy are running again (${r.count || '?'} running). The databases were not changed; their backups are in ${safety.STATE_DIR}/db-backups on the server.`);
    return { status: 'ok' };
  } finally {
    remote.close();
  }
}

// Rollback of one website (files + nginx file from before the last deploy).
async function runRollback({ folder, siteId, connect, signal, onEvent }) {
  const say = (msg, level = 'info') => onEvent({ type: 'log', level, msg, at: Date.now() });
  const step = (id, label, status, detail) => onEvent({ type: 'item', item: { id, label: label || id, status, detail: detail || '' } });
  const cfg = deploy.load(folder);
  const site = cfg.sites.find((s) => s.id === siteId);
  if (!site) throw new Error('Website not found in snap.json.');
  const remote = await connect();
  try {
    let root = null;
    if (KINDS[site.kind] && KINDS[site.kind].static) {
      const info = deploy.parseKv(await remote.run(deploy.siteInfoScript(site.domain), { root: true, timeoutMs: 30000 }));
      root = site.root || info.root || `/var/www/${site.domain}/html`;
    }
    const r = await runScript(remote, deploy.rollbackScript(cfg, site, root), { say, step: (id, _l, st, d) => step(id, `Put back the previous version of ${site.domain}`, st, d), signal, stepPrefix: 'rb' });
    if (r.fail) throw new Error(r.fail);
    return { status: 'ok' };
  } finally {
    remote.close();
  }
}

module.exports = { runDeploy, runRollback, runDockerRollback, runScript, stampNow };
