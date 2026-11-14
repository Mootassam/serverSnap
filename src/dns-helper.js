'use strict';
// DNS helper: every record the switched-on websites of a project need (the domain, www., and ws.
// for live prices), checked on public DNS, with exactly what to add at the domain company.
const { baseDomain } = require('./deploy');
const local = require('./deploy-local');

// "pc.king.com" with base "king.com" -> "pc"; the base itself -> "@"
function hostLabel(name) {
  const base = baseDomain(name);
  return name === base ? '@' : name.slice(0, -(base.length + 1));
}

// The records the switched-on websites need (no duplicates, in the order of the websites).
function neededRecords(cfg) {
  const out = [];
  const add = (name, why, required) => {
    if (!name || out.some((r) => r.name === name)) return;
    out.push({ name, host: hostLabel(name), zone: baseDomain(name), why, required });
  };
  for (const s of (cfg.sites || []).filter((x) => x.enabled && x.domain)) {
    add(s.domain, `${s.folder}: the website`, true);
    if (s.www) add(`www.${s.domain}`, `${s.folder}: www. address (optional: without it, HTTPS covers ${s.domain} only)`, false);
    if (s.kind === 'trading' && s.ws) add(`ws.${baseDomain(s.domain)}`, `${s.folder}: live prices`, true);
  }
  return out;
}

/**
 * -> { serverIps, records: [{ name, host, zone, why, required, ok, ips, status: 'ok'|'missing'|'wrong'|'skipped' }] }
 * check(name, serverHost) defaults to the public-DNS check of deploy-local (tests pass their own).
 */
async function dnsReport(cfg, serverHost, check = local.dnsCheck) {
  const records = neededRecords(cfg);
  const skip = new Set((cfg.sites || []).filter((s) => s.skipDnsCheck).map((s) => s.domain));
  let serverIps = [];
  const out = [];
  for (const r of records) {
    if (skip.has(r.name)) { out.push({ ...r, ok: true, ips: [], status: 'skipped' }); continue; }
    const c = await check(r.name, serverHost);
    if (c.serverIps && c.serverIps.length) serverIps = c.serverIps;
    out.push({ ...r, ok: c.ok, ips: c.ips, status: c.ok ? 'ok' : c.ips.length ? 'wrong' : 'missing' });
  }
  return { serverIps, records: out };
}

module.exports = { neededRecords, dnsReport, hostLabel };
