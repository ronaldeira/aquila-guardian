#!/usr/bin/env node
//
// Hostinger API spike runner — RUNBOOK §3, open item #1.
//
// The endpoint paths and field names in src/hostinger/{client,provision,wait}.js and
// test/helpers/mock-hostinger.js were written before anyone held a real token. This
// script confirms them against the live API and reports what actually comes back.
//
// READ-ONLY BY DEFAULT. Every probe is a GET. Creating a VPS costs real money on the
// operator's account and is gated behind two independent opt-ins (see --create).
//
// Usage:
//   HOSTINGER_API_TOKEN=... node scripts/spike-hostinger.js
//   HOSTINGER_API_TOKEN=... node scripts/spike-hostinger.js --out /path/evidence.json
//   HOSTINGER_API_TOKEN=... HOSTINGER_SPIKE_ALLOW_CREATE=yes \
//     node scripts/spike-hostinger.js --create --ssh-key "ssh-ed25519 AAAA..."
//
// The token is read from the environment and never written to disk or stdout.

var fs = require('fs');
var path = require('path');

var { createHostingerClient } = require('../src/hostinger/client');
var { provisionVps } = require('../src/hostinger/provision');
var { waitForVps } = require('../src/hostinger/wait');
var { createState } = require('../src/state');

var BASE_URL = process.env.HOSTINGER_API_BASE || 'https://developers.hostinger.com';
var TOKEN = process.env.HOSTINGER_API_TOKEN || '';
var REQUEST_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// Redaction. The token must never reach stdout or the evidence file, whatever
// path an error takes on the way out.
// ---------------------------------------------------------------------------

function redact(s) {
  if (typeof s !== 'string') return s;
  var out = s;
  if (TOKEN && TOKEN.length > 6) out = out.split(TOKEN).join('<REDACTED_TOKEN>');
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/g, 'Bearer <REDACTED>');
}

function say() {
  var parts = Array.prototype.slice.call(arguments).map(function (a) {
    return typeof a === 'string' ? redact(a) : a;
  });
  console.log.apply(console, parts);
}

// ---------------------------------------------------------------------------
// Shape extraction. The deliverable of this spike is the SHAPE of each response
// — field names and types — not the operator's account data. shapeOf() walks a
// payload and replaces every leaf with its type, so the result is safe to paste
// into a public repo.
// ---------------------------------------------------------------------------

function shapeOf(value, depth) {
  depth = depth == null ? 0 : depth;
  if (depth > 6) return '…';
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    // Arrays are homogeneous in practice; one sample documents the element.
    return [shapeOf(value[0], depth + 1), '…x' + value.length];
  }
  if (typeof value === 'object') {
    var out = {};
    Object.keys(value).sort().forEach(function (k) {
      out[k] = shapeOf(value[k], depth + 1);
    });
    return out;
  }
  return typeof value;
}

// ---------------------------------------------------------------------------
// Raw prober. Used for endpoint DISCOVERY, where a 404 is a useful answer and
// the structured client would flatten it. The client itself is exercised
// separately in probeViaClient() so the spike also validates the real code path.
// ---------------------------------------------------------------------------

async function rawGet(pathName) {
  var started = Date.now();
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS);
  try {
    var res = await fetch(BASE_URL + pathName, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' },
      signal: controller.signal
    });
    var text = await res.text();
    var body = null;
    try { body = JSON.parse(text); } catch (e) { body = null; }
    return {
      path: pathName,
      status: res.status,
      ms: Date.now() - started,
      rateLimit: rateLimitHeaders(res.headers),
      contentType: res.headers.get('content-type') || null,
      shape: body === null ? null : shapeOf(body),
      raw: body,
      parseError: body === null ? redact(text).slice(0, 300) : null
    };
  } catch (e) {
    return {
      path: pathName,
      status: null,
      ms: Date.now() - started,
      error: redact(e.name === 'AbortError' ? 'timeout after ' + REQUEST_TIMEOUT_MS + 'ms' : e.message)
    };
  } finally {
    clearTimeout(timer);
  }
}

function rateLimitHeaders(headers) {
  var out = {};
  headers.forEach(function (v, k) {
    if (/^(x-)?ratelimit/i.test(k) || /^retry-after$/i.test(k)) out[k] = v;
  });
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------------------
// Candidate endpoints. src/hostinger/* assumes the first two exist exactly as
// written; the rest are alternates worth ruling in or out while we hold a token,
// since RUNBOOK §3 also asks where SSH keys and the plan/datacenter catalog live.
// ---------------------------------------------------------------------------

var PROBES = [
  { path: '/api/vps/v1/virtual-machines', why: 'list VMs — the path provision.js POSTs to; also reveals the VM object shape waitForVps parses' },
  { path: '/api/vps/v1/data-centers', why: 'valid values for provision.js `data_center` (code assumes "eu")' },
  { path: '/api/vps/v1/templates', why: 'OS templates — provision.js sends no template today; confirm whether one is required' },
  { path: '/api/vps/v1/public-keys', why: 'SSH key registry — RUNBOOK §3(b): is a pre-registered key id required, or is an inline key accepted?' },
  { path: '/api/vps/v1/plans', why: 'valid values for provision.js `plan` (code assumes "kvm1")' },
  { path: '/api/billing/v1/catalog', why: 'alternate home for plan/pricing identifiers' },
  { path: '/api/billing/v1/subscriptions', why: 'whether a paid subscription must precede VPS creation (maps to NO_BALANCE / 402)' }
];

// ---------------------------------------------------------------------------

async function probeViaClient() {
  // Exercises the shipped client so the spike validates the real error mapping,
  // not just the transport.
  var client = createHostingerClient({ token: TOKEN, baseUrl: BASE_URL });
  var res = await client.request('GET', '/api/vps/v1/virtual-machines');
  return {
    returnedStructuredFail: res.ok === false,
    code: res.code || null,
    status: res.status == null ? null : res.status,
    message: res.message ? redact(res.message) : null,
    dataShape: res.data == null ? null : shapeOf(res.data)
  };
}

async function probeBadToken() {
  // Confirms 401/403 really maps to BAD_TOKEN against the live API.
  var client = createHostingerClient({ token: 'definitely-not-a-valid-token', baseUrl: BASE_URL });
  var res = await client.request('GET', '/api/vps/v1/virtual-machines');
  return {
    mappedToStructuredFail: res.ok === false,
    code: res.code || null,
    message: res.message ? redact(res.message) : null
  };
}

// ---------------------------------------------------------------------------
// Destructive phase. Gated behind BOTH --create and an explicit env var, because
// this bills a real VPS to the operator's Hostinger account and teardown is manual.
// ---------------------------------------------------------------------------

async function runRealProvision(sshPublicKey) {
  var client = createHostingerClient({ token: TOKEN, baseUrl: BASE_URL });
  var state = createState({
    installId: 'spike-' + process.pid,
    provider: 'hostinger',
    dir: require('os').tmpdir()
  });

  say('\n  Creating a REAL VPS. This is billed to the account behind the token.');
  var prov = await provisionVps({ client: client, sshPublicKey: sshPublicKey, state: state });
  if (prov.ok === false) {
    return { stage: 'provision', ok: false, code: prov.code, message: redact(prov.message) };
  }
  say('  provisionVps ok — vpsId acquired. Polling until running…');

  var waited = await waitForVps({ client: client, vpsId: prov.vpsId, state: state, timeoutMs: 600000 });
  if (waited.ok === false) {
    return { stage: 'wait', ok: false, code: waited.code, message: redact(waited.message), vpsIdSeen: true };
  }
  return { stage: 'complete', ok: true, vpsIdSeen: true, ipAssigned: !!waited.ip };
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  var args = { create: false, sshKey: null, out: null };
  for (var i = 0; i < argv.length; i++) {
    if (argv[i] === '--create') args.create = true;
    else if (argv[i] === '--ssh-key') args.sshKey = argv[++i];
    else if (argv[i] === '--out') args.out = argv[++i];
  }
  return args;
}

async function main() {
  var args = parseArgs(process.argv.slice(2));

  if (!TOKEN) {
    console.error('HOSTINGER_API_TOKEN is not set.');
    console.error('');
    console.error('  export HOSTINGER_API_TOKEN=\'<token from hPanel → API>\'');
    console.error('  node scripts/spike-hostinger.js');
    console.error('');
    console.error('The token is read from the environment so it never lands in shell');
    console.error('history, the repo, or this script\'s output.');
    process.exit(2);
  }

  var report = {
    spike: 'hostinger-api',
    runbookRef: 'installer/docs/RUNBOOK.md §3',
    baseUrl: BASE_URL,
    // No timestamp is recorded here — the caller stamps it. Keeps reruns diffable.
    probes: [],
    client: null,
    badToken: null,
    provision: null
  };

  say('Hostinger API spike — ' + BASE_URL);
  say('Mode: ' + (args.create ? 'READ-ONLY probes + REAL PROVISION' : 'READ-ONLY probes'));
  say('');

  say('── Endpoint discovery ' + '─'.repeat(40));
  for (var i = 0; i < PROBES.length; i++) {
    var p = PROBES[i];
    var r = await rawGet(p.path);
    r.why = p.why;
    report.probes.push(r);
    var verdict = r.status === null ? 'ERR ' + (r.error || '')
      : r.status === 200 ? 'OK'
      : r.status === 404 ? 'NOT FOUND'
      : String(r.status);
    say('  ' + pad(r.status === null ? '---' : String(r.status), 4) + pad(verdict, 12) + p.path);
    if (r.rateLimit) say('       rate-limit: ' + JSON.stringify(r.rateLimit));
  }

  say('');
  say('── Shipped client behaviour ' + '─'.repeat(34));
  report.client = await probeViaClient();
  say('  valid token   → structuredFail=' + report.client.returnedStructuredFail +
      ' status=' + report.client.status + ' code=' + report.client.code);
  report.badToken = await probeBadToken();
  say('  invalid token → structuredFail=' + report.badToken.mappedToStructuredFail +
      ' code=' + report.badToken.code + '  (expected: true / BAD_TOKEN)');

  if (args.create) {
    if (process.env.HOSTINGER_SPIKE_ALLOW_CREATE !== 'yes') {
      console.error('');
      console.error('--create requires HOSTINGER_SPIKE_ALLOW_CREATE=yes as a second, explicit opt-in.');
      console.error('Creating a VPS bills the account behind the token and teardown is manual.');
      process.exit(3);
    }
    if (!args.sshKey) {
      console.error('--create requires --ssh-key "<public key>" (injected at provision time).');
      process.exit(3);
    }
    say('');
    say('── Real provision ' + '─'.repeat(44));
    report.provision = await runRealProvision(args.sshKey);
    say('  result: ' + JSON.stringify(report.provision));
    say('');
    say('  REMINDER: destroy this VPS in hPanel when the spike is done — nothing here deletes it.');
  }

  var outPath = args.out || path.join(require('os').tmpdir(), 'hostinger-spike-evidence.json');
  fs.writeFileSync(outPath, redact(JSON.stringify(report, null, 2)) + '\n', { mode: 0o600 });
  say('');
  say('Evidence written to ' + outPath);
  say('It contains account identifiers (VPS ids, IPv4). Keep it OUT of the public repo —');
  say('docs/spike-hostinger.md should carry only the shapes, not the values.');
}

function pad(s, n) {
  s = String(s);
  while (s.length < n) s += ' ';
  return s;
}

main().catch(function (e) {
  console.error('spike crashed: ' + redact(e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
