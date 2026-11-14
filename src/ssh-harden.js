'use strict';
// "Log in with a key only": ServerSnap makes an SSH key, proves it works, and only then turns off
// password login (the most common way servers get broken into). It can never lock you out:
//   1. a new key is added to the server while the password still works
//   2. a login with that key is tested: if it fails, nothing changes
//   3. password login is turned off in its own file (sshd -t checks it first)
//   4. a login with the key is tested again: if it fails, password login is turned back on
// "Turn password login back on" removes the file again.
const { q } = require('./shell');

const DROPIN = '/etc/ssh/sshd_config.d/00-serversnap-keys-only.conf';
const LOCKDOWN_DROPIN = '/etc/ssh/sshd_config.d/00-serversnap.conf'; // privacy.js (Lockdown)
const MARK = '# ServerSnap: keys only';
const rp = (p) => '"${SNAP_ROOT:-}"' + q(p);

const RELOAD = '(systemctl reload ssh || systemctl reload sshd || service ssh reload || service sshd reload) >/dev/null 2>&1 || true';
// effective value of one sshd setting ("" when sshd is not there, e.g. in tests)
const EFFECTIVE = (key) => `$(command -v sshd >/dev/null 2>&1 && sshd -T 2>/dev/null | awk 'tolower($1)=="${key}" {print tolower($2); exit}')`;

// What the server does now. key=value lines.
function statusScript() {
  return `[ -f ${rp(DROPIN)} ] && echo keysonly=1 || echo keysonly=0
echo "password=${EFFECTIVE('passwordauthentication')}"
echo "rootlogin=${EFFECTIVE('permitrootlogin')}"
n=0; [ -f "$HOME/.ssh/authorized_keys" ] && n=$(grep -c '^ssh-\\|^ecdsa-' "$HOME/.ssh/authorized_keys" 2>/dev/null)
echo "keys=$n"`;
}

// Runs as the login user (no sudo): adds the public key to that user's authorized_keys.
function addKeyScript(publicKey) {
  if (!/^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( [^\n'"]*)?$/.test(publicKey)) throw new Error('Not an SSH public key.');
  return `set -e
umask 077
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"
grep -qxF ${q(publicKey)} "$HOME/.ssh/authorized_keys" || printf '%s\\n' ${q(publicKey)} >> "$HOME/.ssh/authorized_keys"
echo added`;
}

function removeKeyScript(publicKey) {
  // grep -v exits 1 when no line is left: that is fine here
  return `A="$HOME/.ssh/authorized_keys"
if [ -f "$A" ]; then { grep -vxF ${q(publicKey)} "$A" || true; } > "$A.t" && cat "$A.t" > "$A"; rm -f "$A.t"; fi
echo removed`;
}

// Turns off password login (root). Prints "@@DONE" or "@@FAIL why" (and then changed nothing).
function keysOnlyScript() {
  return `set -u
R="\${SNAP_ROOT:-}"
CFG="$R/etc/ssh/sshd_config"
F=${rp(DROPIN)}
[ -f "$CFG" ] || { echo "@@FAIL $CFG is missing, so ServerSnap does not know how this server's SSH is set up."; exit 0; }
ADDED=0
undo() {
  rm -f "$F"
  [ "$ADDED" = 1 ] && sed -i '/^${MARK}$/{N;d}' "$CFG"
  ${RELOAD}
}
# sshd uses the first value it reads: make sure the sshd_config.d folder is read first
if ! grep -Eqi '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' "$CFG"; then
  cp "$CFG" "$CFG.before-serversnap"
  { printf '%s\\n' '${MARK}' 'Include /etc/ssh/sshd_config.d/*.conf'; cat "$CFG.before-serversnap"; } > "$CFG"
  ADDED=1
fi
mkdir -p "$(dirname "$F")"
ROOTLINE=
[ "${EFFECTIVE('permitrootlogin')}" = yes ] && ROOTLINE='PermitRootLogin prohibit-password'
printf '%s\\n' '# Made by ServerSnap: log in with SSH keys only (passwords are refused).' \\
  '# Undo: ServerSnap > Security > "Turn password login back on", or delete this file and run: systemctl reload ssh' \\
  'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PubkeyAuthentication yes' > "$F"
[ -n "$ROOTLINE" ] && printf '%s\\n' "$ROOTLINE" >> "$F"
chmod 644 "$F"
if command -v sshd >/dev/null 2>&1; then
  if ! out=$(sshd -t 2>&1); then undo; echo "@@FAIL sshd did not accept the change ($out), so nothing was changed."; exit 0; fi
fi
${RELOAD}
pa="${EFFECTIVE('passwordauthentication')}"
if [ -n "$pa" ] && [ "$pa" != no ]; then
  undo; echo "@@FAIL Another SSH setting keeps password login on (it comes before ServerSnap's file in /etc/ssh/sshd_config), so nothing was changed."; exit 0
fi
echo "@@DONE"`;
}

// Turns password login back on (root). Also clears the password lines the Lockdown tool may have
// written in its own file (that file can also hold the SSH port, which stays).
function passwordsBackScript() {
  return `R="\${SNAP_ROOT:-}"
rm -f ${rp(DROPIN)}
L=${rp(LOCKDOWN_DROPIN)}
[ -f "$L" ] && sed -i -E '/^[[:space:]]*(PasswordAuthentication|KbdInteractiveAuthentication|ChallengeResponseAuthentication)[[:space:]]/d' "$L"
[ -f "$R/etc/ssh/sshd_config" ] && sed -i '/^${MARK}$/{N;d}' "$R/etc/ssh/sshd_config"
${RELOAD}
echo "@@DONE"`;
}

const marker = (out) => {
  const fail = /^@@FAIL (.*)$/m.exec(out);
  return fail ? fail[1].trim() : /^@@DONE/m.test(out) ? null : `unexpected answer: ${String(out).trim().split('\n').pop() || 'nothing'}`;
};

/**
 * The whole switch, with its safety checks.
 *   server: the server with its secrets (authType, keyPath, privateKey, username, password, sudoPassword)
 *   connectWith(privateKey | null): a new, connected Remote (null = the current login)
 *   makeKeyPair() -> { privateKey, publicKey }, saveKey(privateKey) -> file path
 *   saveServer(patch): stores authType / keyPath / sudoPassword
 * Returns { keyPath, newKey }. Throws with a plain explanation; the server then still accepts passwords.
 */
async function switchToKeys({ server, connectWith, makeKeyPair, saveKey, saveServer, say = () => {} }) {
  const wasPassword = server.authType !== 'key';
  let privateKey = wasPassword ? null : server.privateKey;
  let keyPath = wasPassword ? null : server.keyPath;
  const current = await connectWith(null);
  try {
    if (wasPassword) {
      const kp = makeKeyPair();
      say('1/4 Adding a new SSH key to the server (the password still works)…');
      await current.run(addKeyScript(kp.publicKey), { timeoutMs: 30000 });
      say('2/4 Testing a login with the new key…');
      try {
        (await connectWith(kp.privateKey)).close();
      } catch (err) {
        await current.run(removeKeyScript(kp.publicKey), { timeoutMs: 30000 }).catch(() => {});
        throw new Error(`The new key could not log in (${err.message}). Nothing was changed: the password still works.`);
      }
      privateKey = kp.privateKey;
      keyPath = saveKey(kp.privateKey);
      // a non-root user still needs its password for sudo
      saveServer({ authType: 'key', keyPath, ...(server.username !== 'root' && !server.sudoPassword && server.password ? { sudoPassword: server.password } : {}) });
    } else {
      say('Testing a login with your current key…');
      try { (await connectWith(privateKey)).close(); } catch (err) { throw new Error(`Your key could not log in (${err.message}). Nothing was changed.`); }
    }
    say('3/4 Turning off password login…');
    const why = marker((await current.exec('bash -s', { root: true, stdin: keysOnlyScript(), timeoutMs: 60000 })).stdout);
    if (why) throw new Error(`${why} The password still works.`);
    say('4/4 Testing the key login again…');
    try {
      (await connectWith(privateKey)).close();
    } catch (err) {
      await current.exec('bash -s', { root: true, stdin: passwordsBackScript(), timeoutMs: 60000 }).catch(() => {});
      if (wasPassword) saveServer({ authType: 'password', keyPath: null });
      throw new Error(`After turning off passwords the key login did not work (${err.message}), so password login was turned back on. The server is as before.`);
    }
    return { keyPath, newKey: wasPassword };
  } finally {
    current.close();
  }
}

module.exports = { statusScript, addKeyScript, removeKeyScript, keysOnlyScript, passwordsBackScript, switchToKeys, marker, DROPIN };
