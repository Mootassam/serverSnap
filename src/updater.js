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
function swapScript({ installDir, pid, start = true }) {
  const I = installDir.replace(/"/g, '');
  const open = start ? `start "" "${I}\\electron\\electron.exe" "${I}\\app"` : 'rem (no reopen)';
  // no ( ) blocks: %n% inside a block would be read only once
  return `@echo off
setlocal
rem full paths: another "find" (Git) may come first in PATH
set "S=%SystemRoot%\\System32"
set /a n=0
:wait
"%S%\\tasklist.exe" /FI "PID eq ${Number(pid)}" 2>nul | "%S%\\find.exe" " ${Number(pid)} " >nul
if errorlevel 1 goto closed
set /a n+=1
if %n% GEQ 60 goto open
"%S%\\ping.exe" -n 2 127.0.0.1 >nul
goto wait
:closed
if not exist "${I}\\app.update\\package.json" goto open
if exist "${I}\\app-previous" rmdir /s /q "${I}\\app-previous"
rem Windows may still hold a file of the closed app for a moment: try a few times
set /a m=0
:swap
move "${I}\\app" "${I}\\app-previous" >nul 2>nul
if not errorlevel 1 goto moved
set /a m+=1
if %m% GEQ 10 goto open
"%S%\\ping.exe" -n 2 127.0.0.1 >nul
goto swap
:moved
move "${I}\\app.update" "${I}\\app" >nul 2>nul
if errorlevel 1 move "${I}\\app-previous" "${I}\\app" >nul 2>nul
:open
${open}
endlocal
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
    const cmd = path.join(os.tmpdir(), `serversnap-update-${process.pid}-${Date.now()}.cmd`);
    fs.writeFileSync(cmd, swapScript({ installDir: L.installDir, pid: process.pid }));
    spawn(sys('cmd.exe'), ['/d', '/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.quit(), 1200);
    return r;
  });
}

module.exports = { cmpVersion, layout, prepare, swapScript, syncInstalledVersion, registerIpc, NEEDED };
