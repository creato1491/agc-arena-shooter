'use strict';
/* Test double for the Binance Agentic Wallet CLI (`baw`), used ONLY by
 * the test suite so the reference agent client can be exercised through
 * its real --baw signing path without a live Binance session.
 *
 * Emulates: baw sign-message --message <msg> --json
 * Signs with the throwaway test key in TEST_WALLET_KEY and prints
 * { signature, address } as JSON, which is what agent.js parses.
 * Never use this outside tests; it exists so tests exercise the real
 * wallet-signing path instead of handling raw keys. */
const path = require('path');
const { Wallet } = require(path.join(__dirname, 'agent-client', 'node_modules', 'ethers'));

async function main() {
  const args = process.argv.slice(2);
  const mi = args.indexOf('--message');
  const message = mi >= 0 ? args[mi + 1] : '';
  const key = process.env.TEST_WALLET_KEY;
  if (!key) { console.error('TEST_WALLET_KEY not set'); process.exit(1); }
  const wallet = new Wallet(key);
  const signature = await wallet.signMessage(message);
  process.stdout.write(JSON.stringify({ signature, address: wallet.address }) + '\n');
}
main().catch((e) => { console.error(e); process.exit(1); });
