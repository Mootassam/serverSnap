'use strict';
// Safety around a Docker deploy:
//   - backupScript: before the new containers start, every running database of the project is
//     dumped on the server (gzip), the last KEEP per database are kept
//   - rollbackScript: puts back the containers of the previous deploy (the images keepPreviousScript
//     tagged ":serversnap-prev"). Running it again switches back to the newer ones.
const { q } = require('./shell');
const db = require('./db');

const STATE_DIR = '/root/serversnap-deploy';
const KEEP = 5;
const rp = (p) => '"${SNAP_ROOT:-}"' + q(p);

const composeCmd = 'if docker compose version >/dev/null 2>&1; then DC="docker compose"; elif command -v docker-compose >/dev/null 2>&1; then DC="docker-compose"; else echo "@@FAIL Docker Compose is missing on the server."; exit 1; fi';

// Database services of a compose file: [{ name, kind }]
function databases(compose) {
  return ((compose && compose.services) || []).map((s) => ({ name: s.name, kind: db.kindFromImage(s.image) })).filter((s) => s.kind);
}

// One line per database: "@@BACKUP service|file|bytes", "@@SKIP service|why" or "@@BACKUPFAIL service|why".
function backupScript(project, compose, stamp) {
  const dbs = databases(compose);
  if (!dbs.length) return 'true';
  const dir = `${STATE_DIR}/db-backups`;
  return `set -u
D=${rp(dir)}
mkdir -p "$D" && chmod 700 "$D"
${dbs.map((x) => {
    const file = `${dir}/${project}-${x.name}-${stamp}.${db.KINDS[x.kind].ext}`;
    // left unquoted so the shell expands the *; only safe characters can reach it
    const pattern = `${project}-${x.name}-*.${db.KINDS[x.kind].ext}`;
    if (!/^[A-Za-z0-9._-]+-[A-Za-z0-9._-]+-\*\.[a-z.]+$/.test(pattern)) throw new Error(`Unexpected database service name: ${x.name}`);
    return `cid=$(docker ps -q --filter ${q(`label=com.docker.compose.project=${project}`)} --filter ${q(`label=com.docker.compose.service=${x.name}`)} | head -n 1)
if [ -z "$cid" ]; then
  echo "@@SKIP ${x.name}|not running (nothing to back up yet)"
else
  F=${rp(file)}
  docker exec "$cid" sh -c ${q(db.dumpScript(x.kind))} 2>"$F.err" | gzip -6 > "$F"
  rc=\${PIPESTATUS[0]}
  size=$(wc -c < "$F" 2>/dev/null || echo 0)
  if [ "$rc" = 0 ] && [ "$size" -gt 20 ]; then
    rm -f "$F.err"; chmod 600 "$F"
    echo "@@BACKUP ${x.name}|${file}|$size"
    ls -1t "$D"/${pattern} 2>/dev/null | tail -n +${KEEP + 1} | while read -r old; do rm -f "$old"; done
  else
    why=$(tail -n 1 "$F.err" 2>/dev/null); rm -f "$F" "$F.err"
    echo "@@BACKUPFAIL ${x.name}|\${why:-the dump was empty (exit code $rc)}"
  fi
fi`;
  }).join('\n')}
true`;
}

function parseBackup(text) {
  const out = { saved: [], skipped: [], failed: [] };
  for (const line of String(text).replace(/\r/g, '').split('\n')) {
    const m = /^@@(BACKUP|SKIP|BACKUPFAIL) ([^|]+)\|(.*)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'BACKUP') { const [file, size] = m[3].split('|'); out.saved.push({ service: m[2], file, bytes: Number(size) || 0 }); }
    else if (m[1] === 'SKIP') out.skipped.push({ service: m[2], why: m[3] });
    else out.failed.push({ service: m[2], why: m[3] });
  }
  return out;
}

// Swaps the project's images with the ones of the previous deploy, then restarts without building.
function rollbackScript(cfg) {
  const P = cfg.project;
  return `set -u
R="\${SNAP_ROOT:-}"
step() { echo "@@STEP $1|$2|\${3:-}"; }
step rollback running "Put back the containers of the previous deploy"
${composeCmd}
cd ${rp(cfg.remoteDir)} 2>/dev/null || { echo "@@FAIL The project folder ${cfg.remoteDir} is not on the server."; exit 1; }
n=0
for prev in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E ${q(`^(${P.replace(/[.]/g, '\\.')})[-_][^:]+:serversnap-prev$`)}); do
  repo=\${prev%:serversnap-prev}
  # newer one becomes the "previous" one, so pressing Roll back again switches back
  docker tag "$repo:latest" "$repo:serversnap-swap" 2>/dev/null
  docker tag "$prev" "$repo:latest" || { echo "@@FAIL Could not put back $repo."; exit 1; }
  docker tag "$repo:serversnap-swap" "$prev" 2>/dev/null && docker rmi "$repo:serversnap-swap" >/dev/null 2>&1
  echo ">>> $repo: previous version is back"
  n=$((n + 1))
done
if [ "$n" = 0 ]; then echo "@@FAIL There is no previous version of ${P} on the server yet (it is kept from the second Docker deploy on)."; exit 1; fi
$DC -p ${q(P)} up -d --no-build 2>&1 | tail -n 20
[ "\${PIPESTATUS[0]}" = 0 ] || { echo "@@FAIL docker compose could not start the previous containers. See the log above."; exit 1; }
sleep 3
total=$(docker ps -a -q --filter ${q(`label=com.docker.compose.project=${P}`)} | wc -l)
up=$(docker ps -q --filter ${q(`label=com.docker.compose.project=${P}`)} --filter status=running | wc -l)
echo "@@COUNT $up/$total"
step rollback ok "$n image(s) put back, $up of $total running"
echo "@@DONE $n"`;
}

module.exports = { databases, backupScript, parseBackup, rollbackScript, STATE_DIR, KEEP };
