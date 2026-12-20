'use strict';
// Updates ServerSnap from inside the app, without running an installer (.exe files that Windows
// Smart App Control blocks). An update is a .zip of the app folder (build.ps1 makes it):
//   1. the .zip is unpacked next to the running app (<install>\app.update) and checked:
//      same app (ServerSnap or Client), a newer version, every needed file there
//   2. the app closes; a small .cmd waits for it, swaps app.update in (the old one is kept as
//      app-previous), and opens ServerSnap again. If the swap fails, the old app is put back.
// It runs through the official electron.exe that Windows already trusts.
const fs = require('fs');
const path = require('path');

const NEEDED = ['package.json', 'main.js', 'preload.js', 'src/deploy.js', 'src/ssh.js', 'ui/common.js'];

// 1.6.10 > 1.6.9 (numbers, not text)
function cmpVersion(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

// <install>\app (this code) + <install>\electron\electron.exe, or null when not installed that way
// (running from the source folder with npm start).
function layout(appDir) {
  const installDir = path.dirname(appDir);
  const electronExe = path.join(installDir, 'electron', 'electron.exe');
  if (path.basename(appDir).toLowerCase() !== 'app' || !fs.existsSync(electronExe)) return null;
  return { appDir, installDir, electronExe, updateDir: path.join(installDir, 'app.update'), previousDir: path.join(installDir, 'app-previous') };
}

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch (_) { return null; } };

/**
 * Unpacks and checks an update. unpack(zip, dir) does the extraction (tar.exe in the app, tests too).
 * Returns { version }. Throws with a plain explanation, and then leaves nothing behind.
 */
async function prepare(zipFile, { appDir, unpack }) {
  const L = layout(appDir);
  if (!L) throw new Error('Updates work in the installed ServerSnap only (not when it runs from its source folder).');
  if (!/\.zip$/i.test(zipFile) || !fs.existsSync(zipFile)) throw new Error('Choose a ServerSnap update file (ServerSnap-update-<version>.zip).');
  const current = readJson(path.join(appDir, 'package.json')) || {};
  const isClient = fs.existsSync(path.join(appDir, 'client.flag'));
  fs.rmSync(L.updateDir, { recursive: true, force: true });
  fs.mkdirSync(L.updateDir, { recursive: true });
  try {
    await unpack(zipFile, L.updateDir);
    const pkg = readJson(path.join(L.updateDir, 'package.json'));
    if (!pkg || pkg.name !== current.name) throw new Error('This file is not a ServerSnap update.');
    const missing = NEEDED.filter((f) => !fs.existsSync(path.join(L.updateDir, f)));
    if (missing.length) throw new Error(`The update file is incomplete (missing ${missing.join(', ')}). Build it again.`);
    const updClient = fs.existsSync(path.join(L.updateDir, 'client.flag'));
    if (updClient !== isClient) throw new Error(isClient ? 'This is the update for ServerSnap (admin). Choose ServerSnap-Client-update-….zip.' : 'This is the update for ServerSnap Client. Choose ServerSnap-update-….zip.');
    const c = cmpVersion(pkg.version, current.version);
    if (c === 0) throw new Error(`Version ${pkg.version} is already installed.`);
    if (c < 0) throw new Error(`This update is older (${pkg.version}) than the installed version (${current.version}).`);
    return { version: pkg.version, from: current.version };
  } catch (err) {
    fs.rmSync(L.updateDir, { recursive: true, force: true });
    throw err;
  }
}

// The .cmd that swaps the folders once this app (pid) has closed. start=false: do not reopen (tests).
// The swap runs as a small Node script in ServerSnap's own electron.exe (ELECTRON_RUN_AS_NODE).
// electron.exe is a window program, so nothing opens a terminal: the old .cmd version made every
// tasklist/find/ping open its own console window (Windows Terminal showed them) and could hang there.
function swapScript({ installDir, pid, start = true }) {
  return `'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const I = ${JSON.stringify(installDir)};
const PID = ${Number(pid)};
const START = ${start ? 'true' : 'false'};
const p = (n) => path.join(I, n);
const alive = () => { try { process.kill(PID, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  let closed = false;
  for (let n = 0; n < 60; n++) { if (!alive()) { closed = true; break; } await sleep(1000); }
  if (closed && fs.existsSync(p('app.update/package.json'))) {
    try { fs.rmSync(p('app-previous'), { recursive: true, force: true }); } catch (_) {}
    // Windows may still hold a file of the closed app for a moment: try a few times
    let moved = false;
    for (let m = 0; m < 10 && !moved; m++) {
      try { fs.renameSync(p('app'), p('app-previous')); moved = true; } catch (_) { await sleep(1000); }
    }
    if (moved) {
      try { fs.renameSync(p('app.update'), p('app')); }
      catch (_) { try { fs.renameSync(p('app-previous'), p('app')); } catch (_) {} }
    }
  }
  if (START) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    spawn(p('electron/electron.exe'), [p('app')], { detached: true, stdio: 'ignore', env }).unref();
  }
})();
`;
}

// After an update: the version in "Installed apps" and in the install marker follow the app.
function syncInstalledVersion(appDir, version, setRegistry) {
  const L = layout(appDir);
  if (!L) return false;
  const markerFile = path.join(L.installDir, 'serversnap-install.json');
  const marker = readJson(markerFile);
  if (!marker || marker.version === version) return false;
  marker.version = version;
  fs.writeFileSync(markerFile, JSON.stringify(marker));
  if (marker.uninstallKey && setRegistry) setRegistry(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${marker.uninstallKey}`, version);
  return true;
}

// The update buttons of both apps. handle = the app's IPC helper, getWin() its window.
function registerIpc(handle, { app, dialog, getWin, appDir, isBusy = () => false }) {
  const os = require('os');
  const { spawn, execFileSync } = require('child_process');
  const local = require('./deploy-local');
  const sys = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);
  const unpack = (zip, dir) => local.run(local.tarBin(), ['-xf', zip, '-C', dir]);

  // the version shown in Windows "Installed apps" follows an update
  try {
    syncInstalledVersion(appDir, app.getVersion(), (key, v) => execFileSync(sys('reg.exe'), ['add', key, '/v', 'DisplayVersion', '/d', v, '/f'], { windowsHide: true, stdio: 'ignore' }));
  } catch (_) { /* not installed / no registry: nothing to show */ }

  handle('update:info', () => ({ installed: !!layout(appDir), version: app.getVersion() }));
  handle('update:pick', async () => {
    const guess = ['D:\\serversnap\\installer_output', app.getPath('downloads')].find((d) => fs.existsSync(d));
    const r = await dialog.showOpenDialog(getWin(), { title: 'Choose the ServerSnap update file', defaultPath: guess, filters: [{ name: 'ServerSnap update', extensions: ['zip'] }], properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('update:install', async (file) => {
    if (isBusy()) throw new Error('A job is still running. Wait for it to finish, then update.');
    const r = await prepare(file, { appDir, unpack });
    const L = layout(appDir);
    const js = path.join(os.tmpdir(), `serversnap-update-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(js, swapScript({ installDir: L.installDir, pid: process.pid }));
    spawn(process.execPath, [js], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).unref();
    setTimeout(() => app.quit(), 1200);
    return r;
  });
}

module.exports = { cmpVersion, layout, prepare, swapScript, syncInstalledVersion, registerIpc, NEEDED };
