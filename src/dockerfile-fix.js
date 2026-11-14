'use strict';
// Websites in Docker must never run "npm install" / "npm run build" on the server: it is slow and
// small servers run out of memory. This finds website Dockerfiles that build inside Docker and turns
// them into the short nginx one (the build is made on this PC by deploy-job, see prebuiltServices):
//
//   FROM nginx:alpine
//   COPY ./nginx.conf /etc/nginx/conf.d/default.conf
//   COPY ./build /usr/share/nginx/html
//
// Backends (express, nest…) and server-rendered apps (Next.js, Nuxt) are never touched.
const fs = require('fs');
const path = require('path');
const { parseEnv } = require('./compose');

const BACKUP = '.before-serversnap';

// A website that becomes plain files after "npm run build".
const STATIC_DEPS = ['react-scripts', 'vite', '@vitejs/plugin-react', 'react-dom', 'vue', '@vue/cli-service', '@angular/core', 'svelte', 'preact'];
// Needs a running Node server: leave its Dockerfile alone.
const SERVER_DEPS = ['next', 'nuxt', 'express', '@nestjs/core', 'fastify', 'koa', '@hapi/hapi', '@remix-run/node', '@sveltejs/kit', 'astro'];

// RUN lines that build or install inside Docker.
const BUILD_RE = /^\s*RUN\s+.*\b(?:npm\s+run\s+build|yarn\s+(?:run\s+)?build|pnpm\s+(?:run\s+)?build|npx\s+vite\s+build|react-scripts\s+build|ng\s+build)\b/im;
const INSTALL_RE = /^\s*RUN\s+.*\b(?:npm\s+(?:i|install|ci)|yarn(?:\s+install)?|pnpm\s+(?:i|install))\b/im;

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const serviceDir = (s) => path.posix.normalize(String(s.build).replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/$/, '');

// Where "npm run build" puts the website: build (Create React App) or dist (Vite, Vue).
function outputFolder(dir, docker, deps) {
  const fromDocker = /COPY\s+--from=\S+\s+\S*?\/(build|dist)\/?\s/i.exec(docker);
  if (fromDocker) return fromDocker[1];
  for (const f of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
    const m = /outDir\s*:\s*['"`]\.?\/?(build|dist)['"`]/.exec(read(path.join(dir, f)) || '');
    if (m) return m[1];
  }
  if (deps.vite || deps['@vue/cli-service'] || deps['@angular/core']) return 'dist';
  return 'build';
}

// The website's env files as the build on this PC reads them (later files win).
function localEnv(dir) {
  const env = {};
  for (const f of ['.env', '.env.production', '.env.local', '.env.production.local']) Object.assign(env, parseEnv(read(path.join(dir, f)) || ''));
  return env;
}

function spaNginxConf(port) {
  return `# Made by ServerSnap: serves the website built on your PC.
server {
    listen ${port};
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    # hashed files: cached for a year
    location ~* \\.(?:js|css|woff2?|ttf|eot|svg|png|jpe?g|gif|webp|ico)$ {
        try_files $uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable";
        access_log off;
    }

    # index.html never cached: visitors always get the newest build
    location = /index.html {
        add_header Cache-Control "no-cache";
    }

    # single-page app: every address opens index.html
    location / {
        try_files $uri $uri/ /index.html;
    }
}
`;
}

function prebuiltDockerfile(output) {
  return `# Made by ServerSnap: the website is built on your PC (npm run build), so the server never runs
# npm install / npm run build. The old Dockerfile is kept as Dockerfile${BACKUP}.
FROM nginx:alpine

# Copy custom nginx config
COPY ./nginx.conf /etc/nginx/conf.d/default.conf

# Copy pre-built React app
COPY ./${output} /usr/share/nginx/html
`;
}

/**
 * Website services whose Dockerfile builds (or installs) inside Docker.
 * Each: { service, folder, output, port, canFix, reasons: [why it cannot be switched], warnings: [] }
 */
function serverBuilds(folder, compose) {
  const out = [];
  for (const s of (compose && compose.services) || []) {
    if (!s.build) continue;
    const name = serviceDir(s);
    const dir = path.join(folder, name);
    const docker = read(path.join(dir, 'Dockerfile'));
    if (!docker || !(BUILD_RE.test(docker) || INSTALL_RE.test(docker))) continue;
    const pkg = readJson(path.join(dir, 'package.json'));
    if (!pkg || !(pkg.scripts && (pkg.scripts.build || pkg.scripts['build:production']))) continue;
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    if (!STATIC_DEPS.some((d) => deps[d]) || SERVER_DEPS.some((d) => deps[d])) continue; // not a static website

    const output = outputFolder(dir, docker, deps);
    const port = ((s.ports || []).find((p) => Number.isInteger(p.container)) || {}).container || 80;
    const reasons = [];
    const warnings = [];

    // build-time values the old Dockerfile passed in (ARG/ENV) must exist on this PC
    const env = localEnv(dir);
    const wanted = [...docker.matchAll(/^\s*(?:ARG|ENV)\s+((?:REACT_APP_|VITE_|VUE_APP_)[A-Z0-9_]*)/gim)].map((m) => m[1]);
    const missing = [...new Set(wanted)].filter((k) => !(k in env) && !(k in process.env));
    if (missing.length) reasons.push(`its Dockerfile passes ${missing.join(', ')} to the build, but ${name}\\.env on this PC does not have ${missing.length === 1 ? 'it' : 'them'}. Add ${missing.length === 1 ? 'it' : 'them'} to ${name}\\.env (or .env.production) and deploy again`);
    const local = Object.entries(env).filter(([k, v]) => /^(REACT_APP_|VITE_|VUE_APP_)/.test(k) && /\b(localhost|127\.0\.0\.1)\b/.test(v)).map(([k]) => k);
    if (local.length) warnings.push(`${name}: ${local.join(', ')} in the .env on this PC point${local.length === 1 ? 's' : ''} to localhost. The website is now built on this PC, so visitors would call localhost: set the real server address`);

    // an nginx.conf that is already there must listen on the container port
    const conf = read(path.join(dir, 'nginx.conf'));
    if (conf) {
      const listen = /^\s*listen\s+(?:[\d.]+:)?(\d+)/m.exec(conf);
      const confPort = listen ? Number(listen[1]) : 80;
      if (confPort !== port) reasons.push(`${name}\\nginx.conf listens on ${confPort}, but docker-compose.yml sends visitors to container port ${port}. Make them the same and deploy again`);
    }
    out.push({ service: s.name, folder: name, output, port, canFix: !reasons.length, reasons, warnings });
  }
  return out;
}

// .dockerignore lines that would hide the build folder from Docker ("build", "/dist/", …).
function ignoreFix(text, output) {
  const lines = String(text).split(/\r?\n/);
  const keep = lines.filter((l) => !new RegExp(`^\\s*/?${output}/?\\s*$`).test(l));
  return keep.length === lines.length ? null : keep.join('\n');
}

// Switches every fixable one to the short nginx Dockerfile (old files kept as *.before-serversnap).
// Returns { fixed: [...], cannot: [...] } with the entries of serverBuilds.
function fixServerBuilds(folder, compose) {
  const all = serverBuilds(folder, compose);
  const fixed = all.filter((x) => x.canFix);
  for (const x of fixed) {
    const dir = path.join(folder, x.folder);
    const df = path.join(dir, 'Dockerfile');
    if (!fs.existsSync(df + BACKUP)) fs.copyFileSync(df, df + BACKUP);
    fs.writeFileSync(df, prebuiltDockerfile(x.output));
    const conf = path.join(dir, 'nginx.conf');
    if (!fs.existsSync(conf)) { fs.writeFileSync(conf, spaNginxConf(x.port)); x.wroteConf = true; }
    const ign = path.join(dir, '.dockerignore');
    const ignText = read(ign);
    const newIgn = ignText == null ? null : ignoreFix(ignText, x.output);
    if (newIgn != null) {
      if (!fs.existsSync(ign + BACKUP)) fs.writeFileSync(ign + BACKUP, ignText);
      fs.writeFileSync(ign, newIgn);
      x.fixedIgnore = true;
    }
  }
  return { fixed, cannot: all.filter((x) => !x.canFix) };
}

module.exports = { serverBuilds, fixServerBuilds, prebuiltDockerfile, spaNginxConf, BACKUP };
