'use strict';
// ServerSnap Deploy: compose reading, project detection, and the server scripts run for real
// in a local shell against a scratch folder with fake nginx / certbot / curl / docker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCompose, exposedDatabases } = require('../src/compose');
const deploy = require('../src/deploy');
const { sh, SH } = require('./harness');

const KING_COMPOSE = `# REMOVE THE DUPLICATE VERSION AND SERVICES SECTION AT THE BOTTOM!
services:
  backend:
    build: ./server
    ports:
      - 8082:8082
    restart: unless-stopped
    environment:
      DATABASE_CONNECTION: mongodb://db:27017/grap   # inline comment
  db:
    image: mongo:4.0-xenial
    ports:
      - 2757:27017
  redis:
    image: redis:6.2-alpine
    command: >
      sh -c "redis-server --port 6379"
  web:
    build: ./admin
    ports:
      - "3062:80"
  # web1:
  #   build: ./graborders
  #   ports:
  #     - 3015:80
  web2:
    build:
      context: ./web2
    ports:
      - target: 80
        published: 3013
  safe:
    image: mongo:7
    ports: ["127.0.0.1:2800:27017"]
volumes:
  phone:
`;

test('compose: services, builds, ports; commented services ignored', () => {
  const c = parseCompose(KING_COMPOSE);
  const by = Object.fromEntries(c.services.map((s) => [s.name, s]));
  assert.deepEqual(Object.keys(by), ['backend', 'db', 'redis', 'web', 'web2', 'safe']);
  assert.equal(by.backend.build, './server');
  assert.deepEqual(by.backend.ports, [{ ip: null, host: 8082, container: 8082 }]);
  assert.equal(by.web.ports[0].host, 3062);
  assert.equal(by.web2.build, './web2');
  assert.deepEqual(by.web2.ports, [{ ip: null, host: 3013, container: 80 }]);
  assert.deepEqual(by.safe.ports, [{ ip: '127.0.0.1', host: 2800, container: 27017 }]);
  // only the database open to the internet is reported, not the one on 127.0.0.1
  assert.deepEqual(exposedDatabases(c).map((x) => `${x.name}:${x.host}`), ['MongoDB:2757']);
});

test('compose: ${VAR:-default} from .env', () => {
  const text = 'services:\n  db:\n    image: mongo\n    ports:\n      - "${DB_PORT:-2747}:27017"\n  web:\n    ports:\n      - ${WEB_PORT:-3061}:80\n';
  assert.equal(parseCompose(text, {}).services[0].ports[0].host, 2747);
  assert.equal(parseCompose(text, { DB_PORT: '2999' }).services[0].ports[0].host, 2999);
  assert.equal(parseCompose(text, { WEB_PORT: '' }).services[1].ports[0].host, 3061);
});

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapdeploy-'));
  const proj = path.join(dir, 'Milan');
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }); fs.writeFileSync(path.join(proj, f), s); };
  w('docker-compose.yml', KING_COMPOSE);
  w('server/package.json', JSON.stringify({ scripts: { build: 'tsc', start: 'node dist' } }));
  w('admin/package.json', JSON.stringify({ scripts: { build: 'vite build' } }));
  w('admin/index.html', '<html></html>');
  w('graborders/package.json', JSON.stringify({ scripts: { build: 'vite build' } }));
  w('graborders/index.html', '<html></html>');
  w('graborders/dist/index.html', '<html>built</html>');
  w('PC/package.json', JSON.stringify({ scripts: { build: 'vite build' } }));
  w('PC/index.html', '<html></html>');
  fs.mkdirSync(path.join(proj, 'PC', 'node_modules'));
  w('web2/package.json', JSON.stringify({ scripts: { build: 'vite build' } }));
  w('web2/index.html', '<html></html>');
  w('notes/readme.txt', 'x');
  return proj;
}

test('prebuilt: a Dockerfile copying ./build is built on the PC; one building in Docker is not', () => {
  const proj = makeProject();
  const w = (f, s) => fs.writeFileSync(path.join(proj, f), s);
  const compose = { services: [{ name: 'web', build: './admin' }, { name: 'backend', build: './server' }] };
  w('admin/Dockerfile', 'FROM nginx:alpine\nCOPY ./nginx.conf /etc/nginx/conf.d/default.conf\nCOPY ./build /usr/share/nginx/html\n');
  w('server/Dockerfile', 'FROM node:18\nCOPY . /app/\n');
  w('admin/package.json', JSON.stringify({ scripts: { build: 'react-scripts build', 'build:production': 'cross-env X=1 npm run build' } }));
  assert.deepEqual(deploy.prebuiltServices(proj, compose), [
    { service: 'web', folder: 'admin', output: 'build', target: '/usr/share/nginx/html', script: 'build:production' },
  ]);
  w('admin/package.json', JSON.stringify({ scripts: { build: 'vite build' } }));
  assert.equal(deploy.prebuiltServices(proj, compose)[0].script, 'build');
  w('admin/Dockerfile', 'FROM node:18 AS build\nRUN npm run build\nFROM nginx\nCOPY --from=build /app/build /usr/share/nginx/html\n');
  assert.deepEqual(deploy.prebuiltServices(proj, compose), []);
  const p = { service: 'web', folder: 'admin', output: 'build', target: '/usr/share/nginx/html' };
  assert.match(deploy.clearBuildScript({ remoteDir: '/root/magical' }, p), /\/root\/magical\/admin\/build/);
  assert.match(deploy.servedBuildScript({ project: 'magical' }, p), /com\.docker\.compose\.service=web/);
});

test('detect: suggests "site" (website + API) for backend sites, a port for the container site, admin off', () => {
  const proj = makeProject();
  const d = deploy.detect(proj);
  assert.equal(d.saved, false);
  const c = d.config;
  assert.equal(c.project, 'milan');
  assert.equal(c.remoteDir, '/root/Milan');
  assert.equal(c.docker, true);
  const by = Object.fromEntries(c.sites.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(by).sort(), ['PC', 'admin', 'graborders', 'web2']);
  assert.equal(by.graborders.kind, 'site');
  assert.equal(by.graborders.backendPort, 8082);
  assert.equal(by.graborders.socket, false);
  assert.equal(by.graborders.apk, false);
  assert.equal(by.graborders.build, 'dist');      // no node_modules: use the dist that is there
  assert.equal(by.PC.build, 'build');             // node_modules there: build it
  assert.equal(by.PC.www, false);
  assert.equal(by.web2.kind, 'proxy');
  assert.equal(by.web2.port, 3013);
  assert.equal(by.admin.enabled, false);
  assert.deepEqual(d.exposed.map((x) => x.host), [2757]);
  assert.equal(deploy.defaultDomain('PC', 'milan.com'), 'pc.milan.com');
  assert.equal(deploy.defaultDomain('graborders', 'milan.com'), 'milan.com');
});

test('validate catches bad input; save writes snap.json that detect then reads back', () => {
  const proj = makeProject();
  const c = deploy.detect(proj).config;
  for (const s of c.sites) s.enabled = false;
  const g = c.sites.find((s) => s.id === 'graborders');
  g.enabled = true;
  g.domain = 'https://Milan.com';
  assert.match(deploy.validate(c).join(' '), /enter a domain/);
  g.domain = 'milan.com';
  c.remoteDir = '/root';
  assert.match(deploy.validate(c).join(' '), /Folder on the server/);
  c.remoteDir = '/root/milan';
  g.backendPort = null;
  assert.match(deploy.validate(c).join(' '), /backend port/);
  g.backendPort = 8082;
  g.root = '/etc/nginx';
  assert.match(deploy.validate(c).join(' '), /inside \/var\/www/);
  g.root = null;
  assert.deepEqual(deploy.validate(c), []);
  deploy.save(proj, c);
  const again = deploy.detect(proj);
  assert.equal(again.saved, true);
  assert.equal(again.config.sites.find((s) => s.id === 'graborders').domain, 'milan.com');
  assert.equal(again.config.sites.find((s) => s.id === 'PC').enabled, false);
});

test('port conflicts: other projects and programs, not our own containers', () => {
  const compose = parseCompose(KING_COMPOSE);
  const insp = deploy.parseInspect([
    '@@LISTEN', '22', '80', '2757', '3062', '8082', '@@CONTAINERS',
    'milan\t/root/Milan\tmilan-backend-1\trunning\t0.0.0.0:8082->8082/tcp, :::8082->8082/tcp',
    'king\t/root/king\tking-web-1\trunning\t0.0.0.0:3062->80/tcp',
    '@@TOOLS', 'docker=1', 'compose=2', '@@END'].join('\n'));
  assert.equal(insp.tools.compose, 2);
  const c = deploy.portConflicts(compose, 'milan', insp);
  assert.deepEqual(c.map((x) => [x.port, x.by]), [[2757, 'another program on the server'], [3062, 'project king (king-web-1)']]);
  assert.deepEqual(deploy.serverProjects(insp).map((p) => [p.name, p.workingDir, p.running]), [['king', '/root/king', 1], ['milan', '/root/Milan', 1]]);
});

test('nginx files: names, backend on 127.0.0.1, container port', () => {
  const cfg = { project: 'milan' };
  const t = deploy.nginxFile(cfg, { kind: 'trading', domain: 'milan.com', www: true, backendPort: 8083 }, '/var/www/milan.com/html');
  assert.match(t, /server_name milan\.com www\.milan\.com;/);
  assert.match(t, /proxy_pass http:\/\/127\.0\.0\.1:8083\/api\/;/);
  assert.match(t, /root \/var\/www\/milan\.com\/html;/);
  assert.match(t, /location ~\* \\\.apk\$/);
  assert.doesNotMatch(t, /__[A-Z]+__/);
  const n = deploy.nginxFile(cfg, { kind: 'normal', domain: 'shop.com', www: false }, '/var/www/shop.com/html');
  assert.match(n, /try_files \$uri \$uri\/ \/index\.html =404;/);
  assert.doesNotMatch(n, /proxy_pass/);
  const p = deploy.nginxFile(cfg, { kind: 'proxy', domain: 'app.com', www: false, port: 3013 }, null);
  assert.match(p, /proxy_pass http:\/\/127\.0\.0\.1:3013;/);
});

test('nginx "Website + API": always /api/; socket.io and APK are optional', () => {
  const cfg = { project: 'nexus' };
  const base = { kind: 'site', domain: 'nexus.com', www: true, backendPort: 8084 };
  // plain: API yes, no socket, no apk
  const plain = deploy.nginxFile(cfg, base, '/var/www/nexus.com/html');
  assert.match(plain, /location \^~ \/api\/ \{/);
  assert.match(plain, /proxy_pass http:\/\/127\.0\.0\.1:8084\/api\/;/);
  assert.match(plain, /try_files \$uri \$uri\/ \/index\.html;/);
  assert.doesNotMatch(plain, /socket\.io/);
  assert.doesNotMatch(plain, /\\\.apk\$/);
  assert.doesNotMatch(plain, /__[A-Z]+__/);
  assert.doesNotMatch(plain, /tradingview/i, 'no TradingView clutter');
  // with both toggles on
  const full = deploy.nginxFile(cfg, { ...base, socket: true, apk: true }, '/var/www/nexus.com/html');
  assert.match(full, /location \^~ \/socket\.io\/ \{/);
  assert.match(full, /proxy_pass http:\/\/127\.0\.0\.1:8084;/, 'socket proxies to the backend root');
  assert.match(full, /location ~\* \\\.apk\$ \{/);
  assert.match(full, /application\/vnd\.android\.package-archive/);
  assert.doesNotMatch(full, /__[A-Z]+__/);
});

test('validate: a "site" needs a backend port', () => {
  const proj = makeProject();
  const c = deploy.detect(proj).config;
  for (const s of c.sites) s.enabled = false;
  const g = c.sites.find((s) => s.id === 'graborders');
  g.enabled = true; g.domain = 'nexus.com';
  assert.equal(g.kind, 'site');
  g.backendPort = null;
  assert.match(deploy.validate(c).join(' '), /backend port/);
  g.backendPort = 8084;
  assert.deepEqual(deploy.validate(c), []);
  // socket / apk survive a save + reload
  g.socket = true; g.apk = true;
  deploy.save(proj, c);
  const again = deploy.detect(proj).config.sites.find((s) => s.id === 'graborders');
  assert.equal(again.socket, true);
  assert.equal(again.apk, true);
});

// ---------- the server scripts, run for real ----------
const FAKES = {
  nginx: `#!/bin/sh
echo "nginx $*" >> "$SNAP_ROOT/calls.log"
[ "$1" = "-t" ] || exit 0
N="$SNAP_ROOT/etc/nginx"
# FAKE_NGINX_FAIL=1: always fails. FAKE_NGINX_FAIL=<name>: fails while sites-enabled/<name> exists.
if [ "$FAKE_NGINX_FAIL" = 1 ]; then echo "nginx: [emerg] unexpected"; exit 1; fi
if [ -n "$FAKE_NGINX_FAIL" ] && [ -e "$N/sites-enabled/$FAKE_NGINX_FAIL" ]; then
  echo "nginx: [emerg] 123#123: unexpected end of file, expecting ; or } in /etc/nginx/sites-enabled/$FAKE_NGINX_FAIL:3"; exit 1
fi
# like real nginx: $fwd_proto must be defined in a file nginx really loads
files="$N/nginx.conf $(ls "$N"/sites-enabled/* 2>/dev/null)"
grep -qs 'include /etc/nginx/conf.d/' "$N/nginx.conf" && files="$files $(ls "$N"/conf.d/*.conf 2>/dev/null)"
if cat $files 2>/dev/null | grep -q '[$]fwd_proto' && ! cat $files 2>/dev/null | grep -Eq '^[[:space:]]*map .*[$]fwd_proto'; then
  echo 'nginx: [emerg] 123#123: unknown "fwd_proto" variable'; exit 1
fi
echo "nginx: configuration file test is successful"
exit 0
`,
  certbot: `#!/bin/sh
echo "certbot $*" >> "$SNAP_ROOT/calls.log"
exit \${FAKE_CERTBOT_RC:-0}
`,
  curl: `#!/bin/sh
echo "curl $*" >> "$SNAP_ROOT/calls.log"
# FAKE_CODES="tvscan=404 /api/=502": the first part found in the address decides the answer
for a in "$@"; do u="$a"; done
for pair in $FAKE_CODES; do case "$u" in *"\${pair%%=*}"*) printf %s "\${pair#*=}"; exit 0;; esac; done
printf %s "\${FAKE_CODE:-200}"
`,
  docker: `#!/bin/sh
echo "docker $*" >> "$SNAP_ROOT/calls.log"
case "$*" in
  "compose version") exit 0;;
  *" up -d --build"*) echo "Container milan-backend-1 Started"; exit \${FAKE_UP_RC:-0};;
  "compose -p "*" ps") echo "NAME STATUS";;
  *"status=running -q"*) echo a; [ -n "$FAKE_DOWN" ] || echo b;;
  *"ps -a --filter"*) echo a; echo b;;
esac
exit 0
`,
};

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snaproot-')).replace(/\\/g, '/');
  for (const d of ['etc/nginx/sites-available', 'etc/nginx/sites-enabled', 'etc/nginx/conf.d', 'bin', 'var/www']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc/nginx/nginx.conf'), 'http {\n  # server_names_hash_bucket_size 64;\n  include /etc/nginx/conf.d/*.conf;\n  include /etc/nginx/sites-enabled/*;\n}\n');
  for (const [n, body] of Object.entries(FAKES)) fs.writeFileSync(path.join(root, 'bin', n), body, { mode: 0o755 });
  return root;
}

// Git Bash paths: C:/Users/... -> /c/Users/...
const posix = (p) => p.replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`);

async function runOn(root, script, env = {}) {
  const r = await sh(`PATH=${posix(root)}/bin:$PATH bash -s`, { stdin: script, env: { SNAP_ROOT: posix(root), ...env } });
  const markers = r.stdout.split('\n').filter((l) => l.startsWith('@@'));
  return { ...r, markers, fail: (markers.find((m) => m.startsWith('@@FAIL')) || '').slice(7), done: (markers.find((m) => m.startsWith('@@DONE')) || '').slice(7) };
}

const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const exists = (root, f) => fs.existsSync(path.join(root, f));
const CFG = { project: 'milan' };
const SITE = { id: 'graborders', folder: 'graborders', domain: 'milan.com', www: true, kind: 'trading', backendPort: 8083, ssl: true, ws: true };

function stage(root, rootDir, html) {
  fs.mkdirSync(path.join(root, rootDir + '.new'), { recursive: true });
  fs.writeFileSync(path.join(root, rootDir + '.new', 'index.html'), html);
}

test('site script: fresh trading website with www, live prices and HTTPS', { skip: !SH }, async () => {
  const root = scratch();
  const webRoot = 'var/www/milan.com/html';
  stage(root, webRoot, 'v1');
  const r = await runOn(root, deploy.siteScript(CFG, SITE, { root: `/${webRoot}`, staged: true, ws: 'ws.milan.com', wwwOk: true, email: '', stamp: 'S1' }));
  assert.equal(r.fail, '', r.stdout + r.stderr);
  assert.equal(r.done, 'https://milan.com');
  const conf = read(root, 'etc/nginx/sites-available/milan.com');
  assert.match(conf, /server_name milan\.com www\.milan\.com;/);
  assert.match(conf, /127\.0\.0\.1:8083/);
  assert.ok(exists(root, 'etc/nginx/sites-enabled/milan.com'));
  assert.ok(exists(root, 'etc/nginx/sites-available/ws.milan.com'));
  assert.ok(exists(root, 'etc/nginx/conf.d/fwd_proto.conf'));
  // in nginx.conf itself (the commented default line is switched on), never a second file: certbot 0.40 adds its own copy otherwise
  assert.match(read(root, 'etc/nginx/nginx.conf'), /^  server_names_hash_bucket_size 128;$/m);
  assert.ok(!exists(root, 'etc/nginx/conf.d/serversnap-tuning.conf'), 'no separate tuning file');
  assert.equal(read(root, `${webRoot}/index.html`), 'v1');
  assert.ok(!exists(root, `${webRoot}.new`));
  const calls = read(root, 'calls.log');
  assert.match(calls, /certbot --nginx --cert-name milan\.com -d milan\.com -d www\.milan\.com .*--redirect --register-unsafely-without-email/);
  assert.match(calls, /certbot --nginx -d ws\.milan\.com/);
  assert.match(calls, /curl .*https:\/\/milan\.com\//);
  assert.ok(r.markers.includes('@@STEP ssl|ok|https://milan.com'));

  // deploying again keeps the old version for rollback, and does not add ws twice
  fs.writeFileSync(path.join(root, 'etc/nginx/sites-available/ws.milan.com'), read(root, 'etc/nginx/sites-available/ws.milan.com'));
  fs.copyFileSync(path.join(root, 'etc/nginx/sites-available/ws.milan.com'), path.join(root, 'etc/nginx/sites-enabled/ws.milan.com'));
  stage(root, webRoot, 'v2');
  const r2 = await runOn(root, deploy.siteScript(CFG, SITE, { root: `/${webRoot}`, staged: true, ws: 'ws.milan.com', wwwOk: true, stamp: 'S2' }));
  assert.equal(r2.fail, '', r2.stdout);
  assert.match(r2.stdout, /already set up/);
  assert.equal(read(root, `${webRoot}/index.html`), 'v2');
  assert.equal(read(root, `${webRoot}.prev/index.html`), 'v1');
  assert.ok(exists(root, 'root/serversnap-deploy/backups/milan.com.S2'));

  // rollback: v1 files and the S1-era nginx file come back
  fs.appendFileSync(path.join(root, 'etc/nginx/sites-available/milan.com'), '# changed later\n');
  const rb = await runOn(root, deploy.rollbackScript(CFG, SITE, `/${webRoot}`));
  assert.equal(rb.fail, '', rb.stdout);
  assert.equal(read(root, `${webRoot}/index.html`), 'v1');
  assert.doesNotMatch(read(root, 'etc/nginx/sites-available/milan.com'), /changed later/);

  // the list of websites on the server
  const sites = deploy.parseSites((await runOn(root, deploy.sitesListScript())).stdout);
  const m = sites.find((s) => s.names.includes('milan.com'));
  assert.ok(m && m.ours, JSON.stringify(sites));
  assert.match(m.root, /var\/www\/milan\.com\/html$/);
});

test('self-repair: hand-made server without conf.d and an unloaded $fwd_proto leftover', { skip: !SH }, async () => {
  const root = scratch();
  // nginx.conf set up by hand: no conf.d include
  fs.writeFileSync(path.join(root, 'etc/nginx/nginx.conf'), 'http {\n  include /etc/nginx/sites-enabled/*;\n}\n');
  // the map text exists, but only in a file nginx never loads (used to fool the old check)
  fs.writeFileSync(path.join(root, 'etc/nginx/sites-available/old-site'), 'map $http_x_forwarded_proto $fwd_proto {\n  default https;\n}\n');
  const webRoot = 'var/www/milan.com/html';
  stage(root, webRoot, 'v1');
  const r = await runOn(root, deploy.siteScript(CFG, SITE, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: true, stamp: 'S1' }));
  assert.equal(r.fail, '', r.stdout + r.stderr);
  assert.match(read(root, 'etc/nginx/sites-enabled/00-serversnap-fwd_proto'), /map \$http_x_forwarded_proto \$fwd_proto/);
  assert.match(read(root, 'etc/nginx/nginx.conf'), /http \{\n\tserver_names_hash_bucket_size 128;/, 'added inside http { }');
  assert.ok(!exists(root, 'etc/nginx/sites-enabled/00-serversnap-tuning'));
  assert.ok(!exists(root, 'etc/nginx/conf.d/fwd_proto.conf'), 'not written where nginx would not read it');
  assert.equal(read(root, `${webRoot}/index.html`), 'v1');
});

test('old ServerSnap tuning file is moved into nginx.conf so certbot 0.40 does not add a duplicate', { skip: !SH }, async () => {
  const root = scratch();
  fs.writeFileSync(path.join(root, 'etc/nginx/conf.d/serversnap-tuning.conf'), '# Made by ServerSnap: bigger slots so long domain names fit.\nserver_names_hash_bucket_size 128;\n');
  const webRoot = 'var/www/milan.com/html';
  stage(root, webRoot, 'v1');
  const r = await runOn(root, deploy.siteScript(CFG, SITE, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: true, stamp: 'S1' }));
  assert.equal(r.fail, '', r.stdout + r.stderr);
  assert.ok(!exists(root, 'etc/nginx/conf.d/serversnap-tuning.conf'), 'old file gone');
  assert.equal((read(root, 'etc/nginx/nginx.conf').match(/^\s*server_names_hash_bucket_size/mg) || []).length, 1, 'exactly one, in nginx.conf');
  assert.match(r.stdout, /Moved server_names_hash_bucket_size into nginx.conf/);
});

test('self-repair: a server already broken by a missing $fwd_proto is fixed before deploying', { skip: !SH }, async () => {
  const root = scratch();
  // an earlier half-finished deploy: a site uses $fwd_proto, nothing defines it
  fs.writeFileSync(path.join(root, 'etc/nginx/sites-enabled/other.com'), 'server {\n  server_name other.com;\n  location / { proxy_set_header X-Forwarded-Proto $fwd_proto; }\n}\n');
  const webRoot = 'var/www/milan.com/html';
  stage(root, webRoot, 'v1');
  const r = await runOn(root, deploy.siteScript(CFG, { ...SITE, kind: 'normal' }, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: true, stamp: 'S1' }));
  assert.equal(r.fail, '', r.stdout + r.stderr);
  assert.match(r.stdout, /Auto-fix: added the missing \$fwd_proto definition/);
  assert.ok(exists(root, 'etc/nginx/conf.d/fwd_proto.conf'));
  assert.equal(read(root, `${webRoot}/index.html`), 'v1');
});

test('self-repair: a broken hand-made file is named, and nothing is changed', { skip: !SH }, async () => {
  const root = scratch();
  fs.writeFileSync(path.join(root, 'etc/nginx/sites-enabled/broken.com'), 'server {\n  server_name broken.com;\n  root /x\n');
  const webRoot = 'var/www/milan.com/html';
  stage(root, webRoot, 'v1');
  const r = await runOn(root, deploy.siteScript(CFG, SITE, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: true, stamp: 'S1' }), { FAKE_NGINX_FAIL: 'broken.com' });
  assert.match(r.fail, /already broken before this deploy, so nothing was changed/);
  assert.match(r.fail, /sites-enabled\/broken\.com, line 3/);
  assert.match(r.fail, /not made by ServerSnap/);
  assert.ok(!exists(root, 'etc/nginx/sites-enabled/milan.com'));
  assert.ok(exists(root, `${webRoot}.new/index.html`), 'the new website was not moved in');
});

test('site script: switching an existing hand-made site off and back on failure', { skip: !SH }, async () => {
  const root = scratch();
  // an old hand-made file serving the domain (the "already hosted" case)
  const old = 'server {\n  listen 80;\n  server_name milan.com www.milan.com;\n  root /var/www/milan/html;\n}\n';
  fs.writeFileSync(path.join(root, 'etc/nginx/sites-enabled/milan-old'), old);
  const webRoot = 'var/www/milan.com/html';
  fs.mkdirSync(path.join(root, webRoot), { recursive: true });
  fs.writeFileSync(path.join(root, webRoot, 'index.html'), 'live');

  // the health check fails -> everything is put back
  stage(root, webRoot, 'broken');
  const bad = await runOn(root, deploy.siteScript(CFG, { ...SITE, kind: 'normal', ws: false }, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: true, stamp: 'S1' }), { FAKE_CODE: '502' });
  assert.match(bad.fail, /answered 502/);
  assert.equal(read(root, 'etc/nginx/sites-enabled/milan-old'), old);
  assert.ok(!exists(root, 'etc/nginx/sites-enabled/milan.com'));
  assert.ok(!exists(root, 'etc/nginx/sites-available/milan.com'));
  assert.equal(read(root, `${webRoot}/index.html`), 'live');

  // nginx -t fails -> also put back
  stage(root, webRoot, 'broken');
  const bad2 = await runOn(root, deploy.siteScript(CFG, { ...SITE, kind: 'normal' }, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: true, stamp: 'S2' }), { FAKE_NGINX_FAIL: 'milan.com' });
  assert.match(bad2.fail, /nginx did not accept/);
  assert.match(bad2.fail, /sites-enabled\/milan\.com, line 3/);
  assert.equal(read(root, 'etc/nginx/sites-enabled/milan-old'), old);
  assert.equal(read(root, `${webRoot}/index.html`), 'live');

  // works -> the old file is switched off (kept in backups)
  stage(root, webRoot, 'new');
  const ok = await runOn(root, deploy.siteScript(CFG, { ...SITE, kind: 'normal' }, { root: `/${webRoot}`, staged: true, ws: '', wwwOk: false, stamp: 'S3' }), { FAKE_CERTBOT_RC: '1' });
  assert.equal(ok.fail, '', ok.stdout);
  assert.ok(!exists(root, 'etc/nginx/sites-enabled/milan-old'));
  assert.ok(exists(root, 'root/serversnap-deploy/backups/milan-old.S3.off'));
  assert.equal(read(root, `${webRoot}/index.html`), 'new');
  // certbot failed: still live on http, with a warning
  assert.equal(ok.done, 'http://milan.com');
  assert.ok(ok.markers.some((m) => m.startsWith('@@WARN certbot could not')));
  const lastCertbot = read(root, 'calls.log').split('\n').filter((l) => l.startsWith('certbot')).pop();
  assert.doesNotMatch(lastCertbot, /-d www\.milan\.com/);
});

test('site script: refuses to touch a file that also serves other domains', { skip: !SH }, async () => {
  const root = scratch();
  const shared = 'server {\n  server_name milan.com king.com;\n}\n';
  fs.writeFileSync(path.join(root, 'etc/nginx/sites-enabled/shared'), shared);
  const r = await runOn(root, deploy.siteScript(CFG, { ...SITE, kind: 'proxy', port: 3013, ws: false }, { root: null, staged: false, ws: '', wwwOk: true, stamp: 'S1' }));
  assert.match(r.fail, /also serves other domains \(king\.com\)/);
  assert.equal(read(root, 'etc/nginx/sites-enabled/shared'), shared);
  assert.ok(!exists(root, 'etc/nginx/sites-available/milan.com'));
});

test('docker script: compose up and container count', { skip: !SH }, async () => {
  const root = scratch();
  fs.mkdirSync(path.join(root, 'srv/milan'), { recursive: true });
  const cfg = { project: 'milan', remoteDir: '/srv/milan' };
  const r = await runOn(root, deploy.upScript(cfg, 'S1'));
  assert.equal(r.fail, '', r.stdout + r.stderr);
  assert.ok(r.markers.includes('@@COUNT 2/2'));
  assert.match(read(root, 'calls.log'), /docker compose -p milan up -d --build/);
  const down = await runOn(root, deploy.upScript(cfg, 'S2'), { FAKE_DOWN: '1' });
  assert.ok(down.markers.some((m) => m.startsWith('@@WARN 1 of 2 containers')));
  const failed = await runOn(root, deploy.upScript(cfg, 'S3'), { FAKE_UP_RC: '3' });
  assert.match(failed.fail, /docker compose up failed/);
  const missing = await runOn(root, deploy.upScript({ project: 'milan', remoteDir: '/nope' }, 'S4'));
  assert.match(missing.fail, /is missing on the server/);
});

test('full deploy over SSH: upload, docker, two websites, redeploy and rollback', { skip: !SH, timeout: 240000 }, async () => {
  const { startServer } = require('./harness');
  const { Remote } = require('../src/ssh');
  const { runDeploy, runRollback } = require('../src/deploy-job');
  const root = scratch();
  const proj = makeProject();
  fs.mkdirSync(path.join(proj, 'node_modules', 'x'), { recursive: true });
  const cfg = deploy.detect(proj).config;
  for (const s of cfg.sites) Object.assign(s, { enabled: false, skipDnsCheck: true });
  Object.assign(cfg.sites.find((s) => s.id === 'graborders'), { enabled: true, domain: 'milan.com', kind: 'normal', build: 'dist', ws: false });
  Object.assign(cfg.sites.find((s) => s.id === 'web2'), { enabled: true, domain: 'app.milan.com', www: false });
  cfg.remoteDir = '/srv/milan';
  deploy.save(proj, cfg);

  const srv = await startServer({ env: { SNAP_ROOT: posix(root), PATH: `${path.join(root, 'bin')};${path.dirname(SH)};${process.env.PATH}` } });
  const connect = async () => {
    const r = new Remote({ host: '127.0.0.1', port: srv.port, username: 'u', password: srv.password });
    await r.connect();
    r.priv = 'root'; // the test server runs as the local user
    return r;
  };
  const events = [];
  try {
    const res = await runDeploy({ server: { host: '127.0.0.1' }, folder: proj, mode: 'all', connect, onEvent: (e) => events.push(e) });
    const logText = events.filter((e) => e.type === 'log').map((e) => e.msg).join('\n');
    assert.equal(res.status, 'ok', `${JSON.stringify(res)}\n${logText}`);
    assert.deepEqual(res.urls.sort(), ['https://app.milan.com', 'https://milan.com']);
    // the project went up without node_modules and without the website folder (it goes up as dist)
    assert.ok(exists(root, 'srv/milan/docker-compose.yml'));
    assert.ok(exists(root, 'srv/milan/server/package.json'));
    assert.ok(!exists(root, 'srv/milan/node_modules'));
    assert.ok(!exists(root, 'srv/milan/graborders'));
    assert.ok(exists(root, 'srv/milan/web2/package.json'), 'web2 is built by docker compose, so it is uploaded');
    assert.match(read(root, 'calls.log'), /docker compose -p milan up -d --build/);
    assert.equal(read(root, 'var/www/milan.com/html/index.html'), '<html>built</html>');
    assert.match(read(root, 'etc/nginx/sites-available/app.milan.com'), /proxy_pass http:\/\/127\.0\.0\.1:3013;/);
    const items = Object.fromEntries(events.filter((e) => e.type === 'item').map((e) => [e.item.id, e.item]));
    assert.equal(items['up:docker'].status, 'ok');
    assert.equal(items['site:graborders:check'].status, 'ok');
    // Auto-repair was never set up: the deploy switched it on, with the websites it put live
    assert.equal(items.autorepair && items.autorepair.status, 'ok');
    assert.ok(exists(root, 'etc/cron.d/serversnap-watchdog'));
    assert.match(read(root, 'usr/local/sbin/serversnap-watchdog'), /https:\/\/milan\.com\//);

    // a new build goes live, and Roll back brings the old one back
    fs.writeFileSync(path.join(proj, 'graborders', 'dist', 'index.html'), '<html>v2</html>');
    const again = await runDeploy({ server: { host: '127.0.0.1' }, folder: proj, mode: 'sites', siteIds: ['graborders'], connect, onEvent: () => {} });
    assert.equal(again.status, 'ok');
    assert.equal(read(root, 'var/www/milan.com/html/index.html'), '<html>v2</html>');
    await runRollback({ folder: proj, siteId: 'graborders', connect, onEvent: () => {} });
    assert.equal(read(root, 'var/www/milan.com/html/index.html'), '<html>built</html>');
  } finally {
    srv.close();
  }
});

test('deploy carries on when the connection drops in the middle of the upload', { skip: !SH, timeout: 240000 }, async () => {
  const { startServer } = require('./harness');
  const { Remote } = require('../src/ssh');
  const { runDeploy } = require('../src/deploy-job');
  const root = scratch();
  const proj = makeProject();
  const cfg = deploy.detect(proj).config;
  for (const s of cfg.sites) Object.assign(s, { enabled: false, skipDnsCheck: true });
  Object.assign(cfg.sites.find((s) => s.id === 'graborders'), { enabled: true, domain: 'milan.com', kind: 'normal', build: 'dist', ws: false });
  cfg.remoteDir = '/srv/milan';
  deploy.save(proj, cfg);

  const srv = await startServer({ env: { SNAP_ROOT: posix(root), PATH: `${path.join(root, 'bin')};${path.dirname(SH)};${process.env.PATH}` } });
  let connects = 0;
  let drops = 0;
  const connect = async () => {
    connects++;
    const r = new Remote({ host: '127.0.0.1', port: srv.port, username: 'u', password: srv.password });
    await r.connect();
    r.priv = 'root';
    if (connects === 1) {
      // the first connection dies as soon as files are sent (like the "Keepalive timeout" on a slow line)
      r.upload = async () => { drops++; r.close(); throw Object.assign(new Error('Connection to the server was lost: Keepalive timeout'), { code: 'CONNECTION_LOST' }); };
    }
    return r;
  };
  const events = [];
  try {
    const res = await runDeploy({ server: { host: '127.0.0.1' }, folder: proj, mode: 'all', connect, onEvent: (e) => events.push(e) });
    const logText = events.filter((e) => e.type === 'log').map((e) => e.msg).join('\n');
    assert.equal(res.status, 'ok', `${JSON.stringify(res)}\n${logText}`);
    assert.equal(drops, 1);
    assert.equal(connects, 2, 'reconnected once');
    assert.match(logText, /connection dropped while sending files\. Reconnecting/);
    assert.ok(exists(root, 'srv/milan/docker-compose.yml'), 'the project arrived after reconnecting');
    assert.equal(read(root, 'var/www/milan.com/html/index.html'), '<html>built</html>');
  } finally {
    srv.close();
  }
});

test('wrong nginx type: a website using TradingView paths is switched to Trading before deploy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapkind-'));
  const site = (name, code) => {
    fs.mkdirSync(path.join(dir, name, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'package.json'), '{"name":"x"}');
    fs.writeFileSync(path.join(dir, name, 'src', 'api.js'), code);
  };
  site('pc', "fetch('/api/tvscan/global/scan', { method: 'POST' });\nnew WebSocket(`wss://ws.${host}/ws/socket.io/websocket`);\n");
  site('shop', "fetch('/api/products');\n");
  site('plain', "fetch('/tv-static/tv.js');\n");
  // build output must not count (only the website's own code)
  fs.mkdirSync(path.join(dir, 'shop', 'node_modules', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shop', 'node_modules', 'lib', 'x.js'), "'/api/tvscan/'");
  const base = { enabled: true, www: false, build: 'dist', root: null, ssl: true, socket: false, apk: false, ws: false, skipDnsCheck: false };
  deploy.save(dir, {
    project: 'kindtest', remoteDir: '/root/kindtest', docker: false, sites: [
      { ...base, id: 'pc', folder: 'pc', domain: 'pc.example.com', kind: 'site', backendPort: 8083 },
      { ...base, id: 'shop', folder: 'shop', domain: 'shop.example.com', kind: 'site', backendPort: 8083 },
      { ...base, id: 'plain', folder: 'plain', domain: 'plain.example.com', kind: 'normal', backendPort: null },
    ],
  });

  const mm = deploy.detect(dir).tradingMismatch;
  assert.deepEqual(mm.map((m) => m.id), ['pc', 'plain']);
  assert.deepEqual(mm[0].found, ['/api/tvscan/ (live quotes)', 'ws. live prices WebSocket']);
  assert.equal(mm[0].canFix, true);
  assert.equal(mm[1].canFix, false, 'no API port: cannot become trading by itself');

  const r = deploy.fixTradingKinds(dir);
  assert.deepEqual(r.fixed.map((m) => m.id), ['pc']);
  assert.deepEqual(r.cannot.map((m) => m.id), ['plain']);
  const cfg = deploy.load(dir);
  const pc = cfg.sites.find((s) => s.id === 'pc');
  assert.equal(pc.kind, 'trading');
  assert.equal(pc.ws, true);
  assert.equal(cfg.sites.find((s) => s.id === 'shop').kind, 'site', 'a normal API site is left alone');
  assert.deepEqual(deploy.detect(dir).tradingMismatch.map((m) => m.id), ['plain']);
  assert.deepEqual(deploy.fixTradingKinds(dir).fixed, [], 'nothing left to switch');
});

test('nginx tile: status shows config errors, and restart refuses while a file is broken', { skip: !SH }, async () => {
  const root = scratch();
  const ok = deploy.parseKv((await runOn(root, deploy.nginxStatusScript())).stdout);
  assert.equal(ok.installed, '1');
  assert.equal(ok.test, 'ok');

  fs.writeFileSync(path.join(root, 'etc/nginx/sites-enabled/broken.com'), 'server {\n');
  const bad = deploy.parseKv((await runOn(root, deploy.nginxStatusScript(), { FAKE_NGINX_FAIL: 'broken.com' })).stdout);
  assert.equal(bad.test, 'fail');
  assert.match(bad.why, /unexpected end of file/);

  const before = read(root, 'calls.log');
  const r = deploy.parseKv((await runOn(root, deploy.nginxRestartScript(), { FAKE_NGINX_FAIL: 'broken.com' })).stdout);
  assert.equal(r.ok, '0');
  assert.equal(r.refused, '1');
  assert.match(r.why, /unexpected end of file/);
  const after = read(root, 'calls.log').slice(before.length);
  assert.doesNotMatch(after, /nginx -s stop|systemctl restart/, 'nothing was stopped');
});

test('server builds: website Dockerfiles running npm build are switched to the short nginx one; backends are not', () => {
  const fix = require('../src/dockerfile-fix');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'snapdocker-'));
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }); fs.writeFileSync(path.join(proj, f), s); };
  const pkg = (deps, build = 'react-scripts build') => JSON.stringify({ scripts: { build }, dependencies: deps });
  // Create React App, built in Docker (multi-stage), build hidden by .dockerignore
  w('admin/package.json', pkg({ react: '18', 'react-dom': '18', 'react-scripts': '5' }));
  w('admin/Dockerfile', 'FROM node:18 AS build\nWORKDIR /app\nCOPY . .\nRUN npm install\nRUN npm run build\nFROM nginx:alpine\nCOPY --from=build /app/build /usr/share/nginx/html\n');
  w('admin/.dockerignore', 'node_modules\nbuild\n');
  // Vite, served by "serve" on port 3000
  w('shop/package.json', pkg({ react: '18', vite: '5' }, 'vite build'));
  w('shop/Dockerfile', 'FROM node:18\nWORKDIR /app\nCOPY . .\nRUN npm install && npm run build\nCMD ["npx", "serve", "-s", "dist", "-l", "3000"]\n');
  // backend (express, builds TypeScript) and Next.js: must stay as they are
  w('server/package.json', pkg({ express: '4' }, 'tsc'));
  w('server/Dockerfile', 'FROM node:18\nCOPY . /app/\nRUN npm install\nRUN npm run build\nCMD ["npm", "start"]\n');
  w('next/package.json', pkg({ next: '14', react: '18' }, 'next build'));
  w('next/Dockerfile', 'FROM node:18\nCOPY . .\nRUN npm install\nRUN npm run build\nCMD ["npm", "start"]\n');
  // already the short nginx Dockerfile
  w('pc/package.json', pkg({ vite: '5' }, 'vite build'));
  w('pc/Dockerfile', fix.prebuiltDockerfile('dist'));
  w('pc/nginx.conf', 'server { listen 80; }\n');
  const svc = (name, dir, container) => ({ name, build: `./${dir}`, ports: [{ host: 9000, container }] });
  const compose = { services: [svc('admin', 'admin', 80), svc('shop', 'shop', 3000), svc('backend', 'server', 8082), svc('next', 'next', 3000), svc('pc', 'pc', 80)] };

  const found = fix.serverBuilds(proj, compose);
  assert.deepEqual(found.map((x) => [x.folder, x.output, x.port, x.canFix]), [['admin', 'build', 80, true], ['shop', 'dist', 3000, true]]);

  const r = fix.fixServerBuilds(proj, compose);
  assert.equal(r.fixed.length, 2);
  const rd = (f) => fs.readFileSync(path.join(proj, f), 'utf8');
  assert.match(rd('admin/Dockerfile'), /^FROM nginx:alpine$/m);
  assert.match(rd('admin/Dockerfile'), /^COPY \.\/build \/usr\/share\/nginx\/html$/m);
  assert.doesNotMatch(rd('admin/Dockerfile'), /^RUN /m, 'nothing runs on the server');
  assert.match(rd('admin/Dockerfile.before-serversnap'), /RUN npm run build/, 'old Dockerfile kept');
  assert.match(rd('admin/nginx.conf'), /listen 80;/);
  assert.equal(rd('admin/.dockerignore').trim(), 'node_modules', '"build" no longer hidden from Docker');
  assert.match(rd('shop/Dockerfile'), /^COPY \.\/dist /m);
  assert.match(rd('shop/nginx.conf'), /listen 3000;/, 'nginx listens where compose sends visitors');
  assert.match(rd('server/Dockerfile'), /RUN npm install/, 'backend untouched');
  assert.match(rd('next/Dockerfile'), /RUN npm run build/, 'Next.js untouched');
  // now built on the PC by the normal deploy, and nothing is left to switch
  assert.deepEqual(deploy.prebuiltServices(proj, compose).map((p) => p.folder).sort(), ['admin', 'pc', 'shop']);
  assert.deepEqual(fix.serverBuilds(proj, compose), []);
});

test('server builds: not switched when build values are missing or the port does not match', () => {
  const fix = require('../src/dockerfile-fix');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'snapdocker-'));
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }); fs.writeFileSync(path.join(proj, f), s); };
  const docker = 'FROM node:18 AS build\nARG REACT_APP_API_URL\nENV REACT_APP_API_URL=$REACT_APP_API_URL\nRUN npm ci && npm run build\nFROM nginx\nCOPY --from=build /app/build /usr/share/nginx/html\n';
  w('admin/package.json', JSON.stringify({ scripts: { build: 'react-scripts build' }, dependencies: { 'react-scripts': '5' } }));
  w('admin/Dockerfile', docker);
  const compose = { services: [{ name: 'admin', build: './admin', ports: [{ host: 3011, container: 80 }] }] };

  let [x] = fix.serverBuilds(proj, compose);
  assert.equal(x.canFix, false);
  assert.match(x.reasons[0], /REACT_APP_API_URL/);
  fix.fixServerBuilds(proj, compose);
  assert.equal(fs.readFileSync(path.join(proj, 'admin/Dockerfile'), 'utf8'), docker, 'left alone');

  // the value exists on this PC, but points to localhost: switched, with a warning
  w('admin/.env', 'REACT_APP_API_URL=http://localhost:8082/api\n');
  [x] = fix.serverBuilds(proj, compose);
  assert.equal(x.canFix, true);
  assert.match(x.warnings[0], /REACT_APP_API_URL .*localhost/);

  // an existing nginx.conf listening on another port than compose uses
  w('admin/nginx.conf', 'server {\n  listen 3000;\n}\n');
  [x] = fix.serverBuilds(proj, compose);
  assert.equal(x.canFix, false);
  assert.match(x.reasons[0], /listens on 3000, but docker-compose\.yml sends visitors to container port 80/);
});

test('checks after deploy: API, TradingView and live prices are tested, problems become warnings', { skip: !SH }, async () => {
  const run = async (env) => {
    const root = scratch();
    const webRoot = 'var/www/milan.com/html';
    stage(root, webRoot, 'v1');
    const r = await runOn(root, deploy.siteScript(CFG, SITE, { root: `/${webRoot}`, staged: true, ws: 'ws.milan.com', wwwOk: true, stamp: 'S1' }), { SNAP_API_WAIT: '0', ...env });
    return { r, root, calls: read(root, 'calls.log') };
  };
  // all good
  let { r, calls } = await run({});
  assert.equal(r.fail, '', r.stdout);
  assert.ok(r.markers.includes('@@STEP parts|ok|all answer'), r.markers.join('\n'));
  assert.match(calls, /curl .*https:\/\/milan\.com\/api\//);
  assert.match(calls, /curl .*https:\/\/milan\.com\/tv-static\/tv\.js/);
  assert.match(calls, /curl .*-X POST .*https:\/\/milan\.com\/api\/tvscan\/global\/scan/);
  const wsCall = calls.split('\n').find((l) => l.includes('https://ws.milan.com/'));
  assert.ok(wsCall && !/ -sk /.test(wsCall), 'the ws. certificate is checked for real (no -k)');

  // the 404s of the wrong nginx type, a backend that is down, and no certificate on ws.
  ({ r } = await run({ FAKE_CODES: 'tvscan=404 tv-static=404 /api/=502 ws.milan.com=000' }));
  assert.equal(r.fail, '', 'the website is up: nothing is put back');
  assert.equal(r.done, 'https://milan.com');
  const warns = r.markers.filter((m) => m.startsWith('@@WARN')).join('\n');
  assert.match(warns, /The API \(https:\/\/milan\.com\/api\/\) answers 502: the backend on port 8083/);
  assert.match(warns, /TradingView charts .* answer 404/);
  assert.match(warns, /Live quotes .* answer 404/);
  assert.match(warns, /Live prices: https:\/\/ws\.milan\.com does not answer with a valid certificate/);
  assert.ok(r.markers.includes('@@STEP parts|warning|see the warnings'));

  // a static website has no API: no extra checks
  const root = scratch();
  stage(root, 'var/www/milan.com/html', 'v1');
  const s = await runOn(root, deploy.siteScript(CFG, { ...SITE, kind: 'normal' }, { root: '/var/www/milan.com/html', staged: true, ws: '', wwwOk: true, stamp: 'S1' }));
  assert.equal(s.fail, '');
  assert.doesNotMatch(read(root, 'calls.log'), /\/api\//);
});

test('.env check: localhost in a website built on this PC, missing keys, a backend reaching its database at localhost', () => {
  const { checkEnv } = require('../src/env-check');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'snapenv-'));
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }); fs.writeFileSync(path.join(proj, f), s); };
  const compose = { services: [{ name: 'backend', build: './server' }, { name: 'db', image: 'mongo:6' }] };
  const dirs = { websites: [path.join(proj, 'web'), path.join(proj, 'pc')], backends: [path.join(proj, 'server')], compose };

  // everything right: no warnings
  w('web/.env', 'VITE_API_URL=https://king.com/api\n');
  w('pc/.env.production', 'REACT_APP_API=https://king.com/api\n');
  w('server/.env', 'MONGO_URL=mongodb://db:27017/king\nJWT_SECRET=x\n');
  w('server/.env.example', 'MONGO_URL=\nJWT_SECRET=\n');
  assert.deepEqual(checkEnv(proj, dirs), []);

  // the usual mistakes
  w('web/.env', 'VITE_API_URL=http://localhost:8082/api\nVITE_TITLE=King\n');
  w('web/.env.example', 'VITE_API_URL=\nVITE_WS_URL=\n');
  w('pc/.env.production.local', 'REACT_APP_API=http://127.0.0.1:8082\n');
  w('server/.env', 'MONGO_URL=mongodb://localhost:27017/king\n');
  const warns = checkEnv(proj, dirs);
  assert.equal(warns.length, 5, warns.join('\n'));
  assert.match(warns[0], /^web: VITE_API_URL in its \.env points to localhost/);
  assert.match(warns[1], /^web: VITE_WS_URL is listed in \.env\.example but missing from its \.env\./);
  assert.match(warns[2], /^pc: REACT_APP_API in its \.env points to localhost/, '.env.production.local wins over .env.production');
  assert.match(warns[3], /^server: JWT_SECRET is listed in \.env\.example but missing/);
  assert.match(warns[4], /^server: MONGO_URL reaches the database at localhost, but in Docker the database is the "db" container\. Use the service name .*mongodb:\/\/db:27017/);

  // a folder already warned about localhost (Dockerfile switch) is not warned twice
  assert.ok(!checkEnv(proj, { ...dirs, skipLocalhost: [path.join(proj, 'web')] }).some((x) => /^web: VITE_API_URL .* localhost/.test(x)));
  // without a database container, a backend at localhost is not flagged (it may use a database outside Docker)
  assert.ok(!checkEnv(proj, { ...dirs, compose: { services: [] } }).some((x) => /reaches the database/.test(x)));
  // .env.example but no .env at all
  fs.rmSync(path.join(proj, 'server/.env'));
  assert.ok(checkEnv(proj, dirs).some((x) => /^server: there is a \.env\.example but no \.env/.test(x)));
});

// a fake docker for the database backup and the container rollback
const SAFETY_DOCKER = `#!/bin/sh
echo "docker $*" >> "$SNAP_ROOT/calls.log"
case "$*" in
  "compose version") exit 0;;
  "ps -q --filter label=com.docker.compose.project=milan --filter label=com.docker.compose.service=db") echo dbcid;;
  "exec dbcid sh -c "*) if [ -n "$FAKE_DUMP_FAIL" ]; then echo "mongodump: authentication failed" >&2; exit 1; fi; echo "DUMP-DATA-0123456789-0123456789-0123456789";;
  "images --format "*) [ -n "$FAKE_NO_PREV" ] || printf '%s\n' milan-backend:serversnap-prev milan-web:serversnap-prev; printf '%s\n' milan-backend:latest milan-web:latest mongo:6 milanx-backend:serversnap-prev other-backend:serversnap-prev;;
  "ps -a -q --filter"*) echo a; echo b;;
  "ps -q --filter"*"status=running") echo a; echo b;;
esac
exit 0
`;

test('database backup before a Docker deploy: running databases are dumped on the server, the last 5 kept', { skip: !SH }, async () => {
  const safety = require('../src/docker-safety');
  const root = scratch();
  fs.writeFileSync(path.join(root, 'bin/docker'), SAFETY_DOCKER, { mode: 0o755 });
  const compose = { services: [{ name: 'backend', build: './server' }, { name: 'db', image: 'mongo:6' }, { name: 'pg', image: 'postgres:16' }, { name: 'cache', image: 'redis:7' }] };
  assert.deepEqual(safety.databases(compose), [{ name: 'db', kind: 'mongo' }, { name: 'pg', kind: 'postgres' }]);

  const b = safety.parseBackup((await runOn(root, safety.backupScript('milan', compose, 'S1'))).stdout);
  assert.deepEqual(b.saved.map((x) => [x.service, x.file]), [['db', '/root/serversnap-deploy/db-backups/milan-db-S1.archive.gz']]);
  assert.ok(b.saved[0].bytes > 20);
  assert.deepEqual(b.skipped.map((x) => x.service), ['pg'], 'a database that is not running yet is skipped');
  const zlib = require('zlib');
  const dump = zlib.gunzipSync(fs.readFileSync(path.join(root, 'root/serversnap-deploy/db-backups/milan-db-S1.archive.gz'))).toString();
  assert.match(dump, /^DUMP-DATA-/, 'the file is the real dump, gzipped');

  // only the newest 5 stay
  for (const s of ['S2', 'S3', 'S4', 'S5', 'S6', 'S7']) await runOn(root, safety.backupScript('milan', compose, s));
  assert.equal(fs.readdirSync(path.join(root, 'root/serversnap-deploy/db-backups')).filter((f) => f.startsWith('milan-db-')).length, 5);

  // a failing dump is reported with its reason, and leaves no empty file behind
  const f = safety.parseBackup((await runOn(root, safety.backupScript('milan', compose, 'BAD'), { FAKE_DUMP_FAIL: '1' })).stdout);
  assert.deepEqual(f.failed, [{ service: 'db', why: 'mongodump: authentication failed' }]);
  assert.ok(!exists(root, 'root/serversnap-deploy/db-backups/milan-db-BAD.archive.gz'));
  assert.ok(!exists(root, 'root/serversnap-deploy/db-backups/milan-db-BAD.archive.gz.err'));
  // no database in the project: nothing to do
  assert.equal(safety.backupScript('milan', { services: [{ name: 'web', build: './web' }] }, 'S1'), 'true');
});

test('container rollback: the images of the previous deploy come back, pressing again switches back', { skip: !SH }, async () => {
  const safety = require('../src/docker-safety');
  const root = scratch();
  fs.writeFileSync(path.join(root, 'bin/docker'), SAFETY_DOCKER, { mode: 0o755 });
  fs.mkdirSync(path.join(root, 'srv/milan'), { recursive: true });
  const cfg = { project: 'milan', remoteDir: '/srv/milan' };
  const r = await runOn(root, safety.rollbackScript(cfg));
  assert.equal(r.fail, '', r.stdout + r.stderr);
  assert.equal(r.done, '2');
  assert.ok(r.markers.includes('@@COUNT 2/2'));
  const calls = read(root, 'calls.log');
  // swap: newer -> swap, previous -> latest, swap -> previous (so Roll back again switches back)
  assert.match(calls, /docker tag milan-backend:latest milan-backend:serversnap-swap\ndocker tag milan-backend:serversnap-prev milan-backend:latest\ndocker tag milan-backend:serversnap-swap milan-backend:serversnap-prev/);
  assert.match(calls, /docker tag milan-web:serversnap-prev milan-web:latest/);
  assert.doesNotMatch(calls, /milanx-backend|other-backend|mongo:6 /, 'only this project\'s images');
  assert.match(calls, /docker compose -p milan up -d --no-build/, 'no build on the server');

  // nothing kept yet
  const none = await runOn(root, safety.rollbackScript(cfg), { FAKE_NO_PREV: '1' });
  assert.match(none.fail, /no previous version of milan on the server yet/);
  // project folder missing
  const gone = await runOn(root, safety.rollbackScript({ project: 'milan', remoteDir: '/srv/nope' }));
  assert.match(gone.fail, /\/srv\/nope is not on the server/);
});

test('DNS helper: lists every record the websites need, with what to add', async () => {
  const dns = require('../src/dns-helper');
  const cfg = { sites: [
    { id: 'graborders', folder: 'graborders', enabled: true, domain: 'indiaallvorafx.site', www: true, kind: 'trading', ws: true },
    { id: 'PC', folder: 'PC', enabled: true, domain: 'pc.indiaallvorafx.site', www: true, kind: 'trading', ws: true },
    { id: 'admin', folder: 'admin', enabled: false, domain: 'admin.indiaallvorafx.site', kind: 'proxy' },
    { id: 'shop', folder: 'shop', enabled: true, domain: 'shop.example.co', www: false, kind: 'site', skipDnsCheck: true },
  ] };
  assert.deepEqual(dns.neededRecords(cfg).map((r) => [r.name, r.host, r.zone, r.required]), [
    ['indiaallvorafx.site', '@', 'indiaallvorafx.site', true],
    ['www.indiaallvorafx.site', 'www', 'indiaallvorafx.site', false],
    ['ws.indiaallvorafx.site', 'ws', 'indiaallvorafx.site', true],
    ['pc.indiaallvorafx.site', 'pc', 'indiaallvorafx.site', true],
    ['www.pc.indiaallvorafx.site', 'www.pc', 'indiaallvorafx.site', false],
    ['shop.example.co', 'shop', 'example.co', true],
  ], 'ws. only once, switched-off websites left out');

  // the situation from today: ws. and www.pc. missing, one pointing elsewhere
  const answers = { 'indiaallvorafx.site': ['1.2.3.4'], 'www.indiaallvorafx.site': ['1.2.3.4'], 'pc.indiaallvorafx.site': ['9.9.9.9'] };
  const check = async (name) => { const ips = answers[name] || []; return { ok: ips.length > 0 && ips.every((x) => x === '1.2.3.4'), ips, serverIps: ['1.2.3.4'] }; };
  const r = await dns.dnsReport(cfg, 'srv', check);
  assert.deepEqual(r.serverIps, ['1.2.3.4']);
  assert.deepEqual(r.records.map((x) => [x.name, x.status]), [
    ['indiaallvorafx.site', 'ok'], ['www.indiaallvorafx.site', 'ok'], ['ws.indiaallvorafx.site', 'missing'],
    ['pc.indiaallvorafx.site', 'wrong'], ['www.pc.indiaallvorafx.site', 'missing'], ['shop.example.co', 'skipped'],
  ]);
});

// ---------- SSH: log in with a key only ----------
async function sshdSetup({ include = false, keysBrokenWhenKeysOnly = false } = {}) {
  const { startServer } = require('./harness');
  const { Remote } = require('../src/ssh');
  const root = scratch();
  fs.mkdirSync(path.join(root, 'etc/ssh'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  const original = `${include ? 'Include /etc/ssh/sshd_config.d/*.conf\n' : ''}PasswordAuthentication yes\nX11Forwarding yes\n`;
  fs.writeFileSync(path.join(root, 'etc/ssh/sshd_config'), original);
  const srv = await startServer({ sshdRoot: root, keysBrokenWhenKeysOnly, env: { SNAP_ROOT: posix(root), HOME: `${posix(root)}/home`, PATH: `${path.dirname(SH)};${process.env.PATH}` } });
  const login = async (privateKey) => {
    const r = new Remote({ host: '127.0.0.1', port: srv.port, username: 'u', ...(privateKey ? { privateKey } : { password: srv.password }) });
    await r.connect();
    r.priv = 'root';
    return r;
  };
  const saved = [];
  const keyFile = path.join(root, 'server.key');
  const deps = {
    server: { authType: 'password', username: 'u', password: srv.password },
    connectWith: login,
    makeKeyPair: () => require('../src/clients').makeKeyPair('serversnap-test'),
    saveKey: (k) => { fs.writeFileSync(keyFile, k); return keyFile; },
    saveServer: (p) => saved.push(p),
  };
  return { root, srv, login, saved, deps, original, keyFile };
}

test('SSH keys only: key added and tested, passwords refused, and back on again', { skip: !SH, timeout: 120000 }, async () => {
  const h = require('../src/ssh-harden');
  const t = await sshdSetup();
  try {
    const steps = [];
    const r = await h.switchToKeys({ ...t.deps, say: (m) => steps.push(m) });
    assert.equal(r.newKey, true);
    assert.equal(r.keyPath, t.keyFile);
    assert.match(fs.readFileSync(t.keyFile, 'utf8'), /BEGIN OPENSSH PRIVATE KEY/, 'a normal OpenSSH key, usable with ssh -i');
    assert.deepEqual(t.saved, [{ authType: 'key', keyPath: t.keyFile, sudoPassword: t.srv.password }], 'not root: the password stays for sudo');
    assert.equal(steps.length, 4);
    // the server: own file, read first
    assert.match(read(t.root, 'etc/ssh/sshd_config.d/00-serversnap-keys-only.conf'), /^PasswordAuthentication no$/m);
    assert.ok(read(t.root, 'etc/ssh/sshd_config').startsWith('# ServerSnap: keys only\nInclude /etc/ssh/sshd_config.d/*.conf\n'));
    assert.match(read(t.root, 'home/.ssh/authorized_keys'), /^ssh-ed25519 \S+ serversnap-test$/m);
    // passwords are refused now, the key works
    await assert.rejects(t.login(null));
    const k = await t.login(fs.readFileSync(t.keyFile, 'utf8'));
    const st = require('../src/deploy').parseKv(await k.run(h.statusScript()));
    assert.equal(st.keysonly, '1');
    assert.equal(st.keys, '1');
    // and back on: the file goes, sshd_config is exactly as before
    assert.equal(h.marker((await k.exec('bash -s', { root: true, stdin: h.passwordsBackScript() })).stdout), null);
    k.close();
    assert.ok(!exists(t.root, 'etc/ssh/sshd_config.d/00-serversnap-keys-only.conf'));
    assert.equal(read(t.root, 'etc/ssh/sshd_config'), t.original);
    (await t.login(null)).close();
  } finally { t.srv.close(); }
});

test('SSH keys only: never locks you out (bad key, or keys broken by the change)', { skip: !SH, timeout: 120000 }, async () => {
  const h = require('../src/ssh-harden');
  // 1. the new key cannot log in: nothing changes, the key is taken out again
  let t = await sshdSetup({ include: true });
  try {
    const other = require('../src/clients').makeKeyPair('other').privateKey;
    const connectWith = (pk) => t.login(pk ? other : null);
    await assert.rejects(h.switchToKeys({ ...t.deps, connectWith }), /new key could not log in .*Nothing was changed: the password still works/);
    assert.deepEqual(t.saved, []);
    assert.ok(!exists(t.root, 'etc/ssh/sshd_config.d/00-serversnap-keys-only.conf'));
    assert.equal(read(t.root, 'home/.ssh/authorized_keys').trim(), '', 'the unused key was removed');
    assert.equal(read(t.root, 'etc/ssh/sshd_config'), t.original, 'sshd_config with Include is never touched');
    (await t.login(null)).close();
  } finally { t.srv.close(); }

  // 2. the key works before, but not after the change: password login is turned back on by itself
  t = await sshdSetup({ keysBrokenWhenKeysOnly: true });
  try {
    await assert.rejects(h.switchToKeys(t.deps), /key login did not work .*password login was turned back on/);
    assert.deepEqual(t.saved.map((p) => p.authType), ['key', 'password'], 'ServerSnap goes back to the password too');
    assert.ok(!exists(t.root, 'etc/ssh/sshd_config.d/00-serversnap-keys-only.conf'));
    assert.equal(read(t.root, 'etc/ssh/sshd_config'), t.original);
    (await t.login(null)).close();
  } finally { t.srv.close(); }

  // 3. a server without /etc/ssh/sshd_config: refused, nothing changed
  t = await sshdSetup();
  try {
    fs.rmSync(path.join(t.root, 'etc/ssh/sshd_config'));
    await assert.rejects(h.switchToKeys(t.deps), /sshd_config is missing.*The password still works/);
    (await t.login(null)).close();
  } finally { t.srv.close(); }
  // only real public keys are accepted
  assert.throws(() => h.addKeyScript("ssh-ed25519 AAAA'; rm -rf / #"), /Not an SSH public key/);
});

test('SSH: "Turn password login back on" also clears the Lockdown password lines, keeps its SSH port', { skip: !SH }, async () => {
  const h = require('../src/ssh-harden');
  const root = scratch();
  fs.mkdirSync(path.join(root, 'etc/ssh/sshd_config.d'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc/ssh/sshd_config'), '# ServerSnap: keys only\nInclude /etc/ssh/sshd_config.d/*.conf\nX11Forwarding yes\n');
  fs.writeFileSync(path.join(root, 'etc/ssh/sshd_config.d/00-serversnap-keys-only.conf'), 'PasswordAuthentication no\n');
  fs.writeFileSync(path.join(root, 'etc/ssh/sshd_config.d/00-serversnap.conf'), '# Made by ServerSnap\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nChallengeResponseAuthentication no\nPort 2222\n');
  const r = await runOn(root, h.passwordsBackScript());
  assert.equal(h.marker(r.stdout), null, r.stdout + r.stderr);
  assert.ok(!exists(root, 'etc/ssh/sshd_config.d/00-serversnap-keys-only.conf'));
  assert.equal(read(root, 'etc/ssh/sshd_config.d/00-serversnap.conf'), '# Made by ServerSnap\nPort 2222\n');
  assert.equal(read(root, 'etc/ssh/sshd_config'), 'X11Forwarding yes\n', 'the Include line ServerSnap added is taken out again');
});
