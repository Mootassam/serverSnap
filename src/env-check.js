'use strict';
// Checks the .env files before a deploy, on this PC, so a wrong value never goes live:
//   - a website built on this PC with REACT_APP_ / VITE_ / VUE_APP_ values pointing to localhost
//     (they are baked into the website: visitors' browsers would call their own computer)
//   - keys that .env.example lists but .env does not have
//   - a backend in Docker that reaches its database at localhost, while the database is another
//     container (inside Docker, localhost is the backend container itself: use the service name)
const fs = require('fs');
const path = require('path');
const { parseEnv } = require('./compose');
const db = require('./db');

const PUBLIC_RE = /^(REACT_APP_|VITE_|VUE_APP_)/;
const LOCAL_RE = /\b(localhost|127\.0\.0\.1|0\.0\.0\.0)\b/;
const DB_URL_RE = /^(mongodb(\+srv)?|redis|rediss|mysql|mariadb|postgres|postgresql):\/\/(?:[^@/]*@)?(localhost|127\.0\.0\.1)\b/i;

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const label = (folder, dir) => path.relative(folder, dir).replace(/\//g, '\\') || '.';

// The values a build on this PC reads (later files win), and the files that exist.
function envOf(dir, files) {
  const env = {};
  const found = [];
  for (const f of files) {
    const t = read(path.join(dir, f));
    if (t != null) { Object.assign(env, parseEnv(t)); found.push(f); }
  }
  return { env, found };
}

// Keys of .env.example (or .env.sample) that the real env files do not have.
function missingKeys(dir, env) {
  for (const f of ['.env.example', '.env.sample', '.env.template']) {
    const t = read(path.join(dir, f));
    if (t != null) return { file: f, keys: Object.keys(parseEnv(t)).filter((k) => !(k in env)) };
  }
  return { file: null, keys: [] };
}

/**
 * websites: folders built on this PC (absolute paths), backends: folders of Docker services that are
 * not websites, compose: the parsed compose file (for its database services).
 * Returns a list of plain-language warnings (empty = all fine).
 */
function checkEnv(folder, { websites = [], backends = [], compose = null, skipLocalhost = [] } = {}) {
  const warnings = [];
  for (const dir of [...new Set(websites)]) {
    const name = label(folder, dir);
    const { env } = envOf(dir, ['.env', '.env.production', '.env.local', '.env.production.local']);
    if (!skipLocalhost.includes(dir)) {
      const local = Object.entries(env).filter(([k, v]) => PUBLIC_RE.test(k) && LOCAL_RE.test(v)).map(([k]) => k);
      if (local.length) {
        warnings.push(`${name}: ${local.join(', ')} in its .env point${local.length === 1 ? 's' : ''} to localhost. ` +
          'The website is built on this PC with these values, so visitors would call their own computer. Set the real server address (for example https://your-domain/api).');
      }
    }
    const miss = missingKeys(dir, env);
    if (miss.keys.length) warnings.push(`${name}: ${miss.keys.join(', ')} ${miss.keys.length === 1 ? 'is' : 'are'} listed in ${miss.file} but missing from its .env.`);
  }

  const dbNames = compose ? (compose.services || []).filter((s) => db.kindFromImage(s.image)).map((s) => s.name) : [];
  for (const dir of [...new Set(backends)]) {
    const name = label(folder, dir);
    const { env, found } = envOf(dir, ['.env']);
    const miss = missingKeys(dir, env);
    if (miss.keys.length) warnings.push(`${name}: ${miss.keys.join(', ')} ${miss.keys.length === 1 ? 'is' : 'are'} listed in ${miss.file} but missing from its .env.`);
    if (!found.length && miss.file) warnings.push(`${name}: there is a ${miss.file} but no .env, so the backend starts without its settings.`);
    if (dbNames.length) {
      const bad = Object.entries(env).filter(([, v]) => DB_URL_RE.test(v)).map(([k]) => k);
      if (bad.length) {
        warnings.push(`${name}: ${bad.join(', ')} reach${bad.length === 1 ? 'es' : ''} the database at localhost, but in Docker the database is the "${dbNames[0]}" container. ` +
          `Use the service name instead of localhost (for example mongodb://${dbNames[0]}:27017/yourdb).`);
      }
    }
  }
  return warnings;
}

module.exports = { checkEnv, missingKeys, envOf };
