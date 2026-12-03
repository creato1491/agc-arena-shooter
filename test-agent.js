'use strict';
/* Integration test: Agent ID gate + agent client play.
 * Mock BSC RPC: balanceOf -> 250,000 AGC for everyone;
 * handleOf -> "testagent" (A), "secondbot" (C), "" (B).
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Wallet } = require('./agent-client/node_modules/ethers');

/* The reference client signs only via --baw now. For tests we put a
 * fake `baw` (test-fake-baw.js) on PATH that signs with a throwaway
 * test key from TEST_WALLET_KEY — same code path as production. */
const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'agc-fake-baw-'));
fs.writeFileSync(path.join(fakeBin, 'baw'),
  '#!/bin/sh\nexec node "' + path.join(__dirname, 'test-fake-baw.js') + '" "$@"\n', { mode: 0o755 });

const walletA = Wallet.createRandom();
const walletB = Wallet.createRandom();
const walletC = Wallet.createRandom();
const handles = {
  [walletA.address.toLowerCase()]: 'testagent',
  [walletC.address.toLowerCase()]: 'secondbot',
};
console.log('A (testagent):', walletA.address);
console.log('B (no Agent ID):', walletB.address);
console.log('C (secondbot):', walletC.address);

function abiString(s) {
  const bytes = Buffer.from(s, 'utf8');
  const off = (32).toString(16).padStart(64, '0');
  const len = bytes.length.toString(16).padStart(64, '0');
  const data = bytes.toString('hex').padEnd(Math.ceil(Math.max(1, bytes.length) / 32) * 64, '0');
  return '0x' + off + len + data;
}
const mockRpc = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const j = JSON.parse(body);
    const call = j.params[0];
    let result = '0x';
    if (call.data.startsWith('0x70a08231')) {
      result = '0x' + (250000n * 10n ** 18n).toString(16).padStart(64, '0');
    } else if (call.data.startsWith('0xc50a1514')) {
      const addr = ('0x' + call.data.slice(-40)).toLowerCase();
      result = abiString(handles[addr] || '');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
  });
});

function runAgent(args, label, walletKey) {
  const p = spawn('node', ['agent-client/agent.js', ...args], {
    cwd: __dirname,
    env: { ...process.env, PATH: fakeBin + ':' + process.env.PATH, TEST_WALLET_KEY: walletKey },
  });
  const rec = { out: '', done: null };
  rec.done = new Promise((resolve) => {
    p.stdout.on('data', d => { rec.out += d; process.stdout.write(`[${label}] ${d}`); });
    p.stderr.on('data', d => { rec.out += d; process.stderr.write(`[${label}] ${d}`); });
    p.on('exit', (code) => resolve({ out: rec.out, code }));
  });
  rec.proc = p;
  rec.waitFor = async (substr, timeoutMs) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (rec.out.includes(substr)) return true;
      await new Promise(r => setTimeout(r, 200));
    }
    return rec.out.includes(substr);
  };
  return rec;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await new Promise(r => mockRpc.listen(8545, r));
  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: '8124', BSC_RPC_URLS: 'http://127.0.0.1:8545', MATCH_MS: '45000' },
  });
  server.stdout.on('data', d => process.stdout.write(`[server] ${d}`));
  server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  await sleep(1500);
  let pass = true;
  const check = (name, ok) => { console.log((ok ? 'PASS' : 'FAIL') + ' - ' + name); if (!ok) pass = false; };

  // 1) A creates AGC room
  const A = runAgent(['--server', 'ws://localhost:8124', '--create', 'agc', '--baw', '--name', 'IgnoredName'], 'A', walletA.privateKey);
  const aCreated = await A.waitFor('room created', 20000);
  check('Agent ID wallet created AGC room', aCreated);
  const codeM = A.out.match(/room created: ([A-Z0-9]{6})/);
  const code = codeM ? codeM[1] : null;
  check('room code captured', !!code);
  check('A display name is testagent.ai', A.out.includes('testagent.ai'));

  // 2) B (no Agent ID) tries to join -> no_agent_id
  const B = runAgent(['--server', 'ws://localhost:8124', '--room', code, '--baw', '--name', 'NoAgent'], 'B', walletB.privateKey);
  const bRes = await B.done;
  check('wallet without Agent ID rejected on join (no_agent_id)', bRes.out.includes('no_agent_id'));

  // 3) C (secondbot) joins -> match auto-starts, runs 45s
  const C = runAgent(['--server', 'ws://localhost:8124', '--room', code, '--baw', '--name', 'AlsoIgnored'], 'C', walletC.privateKey);
  const cJoined = await C.waitFor('joined room', 20000);
  check('second Agent ID wallet joined', cJoined);
  check('C display name is secondbot.ai', C.out.includes('secondbot.ai'));
  const [aRes, cRes] = await Promise.all([A.done, C.done]);
  check('match finished for A', aRes.out.includes('=== match end ==='));
  check('match finished for C', cRes.out.includes('=== match end ==='));
  const scoreOf = (out, name) => {
    const m = out.match(new RegExp(name.replace('.', '\\.') + ' — (\\d+) pts, (\\d+) kills'));
    return m ? { score: +m[1], kills: +m[2] } : null;
  };
  const sa = scoreOf(aRes.out, 'testagent.ai');
  const sc = scoreOf(cRes.out, 'secondbot.ai');
  console.log('scores:', sa, sc);
  check('A scored > 0 with kills > 0', !!sa && sa.score > 0 && sa.kills > 0);
  check('C scored > 0 with kills > 0', !!sc && sc.score > 0 && sc.kills > 0);
  check('no anti-cheat flags', !aRes.out.includes('(flagged)') && !cRes.out.includes('(flagged)'));

  server.kill();
  mockRpc.close();
  console.log(pass ? 'ALL PASS' : 'SOME FAIL');
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('TEST CRASH', e); process.exit(1); });
