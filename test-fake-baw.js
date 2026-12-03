'use strict';
/* Test double for the Binance Agentic Wallet CLI (`baw`), used ONLY by
 * the test suite so the reference agent client can be exercised through
 * its real --baw signing path without a live Binance session.
 *
 * Emulates the baw 1.12.0 surface the client uses:
 *   baw wallet address --json
 *     -> { success, data: { addresses: [{ binanceChainId, chainName, address }] } }
 *   baw sign-message preview --binanceChainId 56 --signType EIP712
 *        --message '<eth_signTypedData_v4 wrapper JSON>' --json
 *     -> { success, data: { requestId, parsedMessage, risks } }
 *   baw sign-message execute --requestId <id> --json
 *     -> { success, data: { orderId, status, signature, signatureRecovery } }
 *        signature is 128 hex (r+s, no 0x) + signatureRecovery '00'|'01',
 *        matching real baw output. With FAKE_BAW_PENDING=1 the first
 *        execute returns PENDING_CONFIRMATION instead.
 *   baw sign-message result --order-id <id> --json
 *     -> { success, data: { orderId, status: 'COMPLETED', ... } }
 *   baw sign-message --message <msg> --json   (legacy personal_sign)
 *     -> { signature, address }
 *
 * Preview/execute run as separate processes, so pending requests are
 * kept in small JSON files under FAKE_BAW_STATE_DIR (default: a tmp
 * dir). Signing uses the throwaway test key in TEST_WALLET_KEY.
 * Never use this outside tests; it exists so tests exercise the real
 * wallet-signing path instead of handling raw keys. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Wallet } = require(path.join(__dirname, 'agent-client', 'node_modules', 'ethers'));

const STATE_DIR = process.env.FAKE_BAW_STATE_DIR || path.join(os.tmpdir(), 'agc-fake-baw-state');

function argVal(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function statePath(kind, id) {
  return path.join(STATE_DIR, kind + '-' + String(id).replace(/[^a-zA-Z0-9_-]/g, '') + '.json');
}
function saveState(kind, id, obj) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(statePath(kind, id), JSON.stringify(obj));
}
function loadState(kind, id) {
  try { return JSON.parse(fs.readFileSync(statePath(kind, id), 'utf8')); }
  catch (e) { return null; }
}

function print(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

function toBawSignature(fullSig) {
  // ethers: 0x + r(64) + s(64) + v(2, 1b/1c). baw: 128 hex + recovery.
  const hex = fullSig.startsWith('0x') ? fullSig.slice(2) : fullSig;
  const v = parseInt(hex.slice(-2), 16);
  return { signature: hex.slice(0, -2), signatureRecovery: (v - 27).toString(16).padStart(2, '0') };
}

async function signWrapper(wallet, wrapperJson) {
  const wrapper = JSON.parse(wrapperJson);
  if (!wrapper || wrapper.method !== 'eth_signTypedData_v4' || !Array.isArray(wrapper.params)) {
    throw new Error('fake baw: expected eth_signTypedData_v4 wrapper');
  }
  const typedData = JSON.parse(wrapper.params[1]);
  const types = Object.assign({}, typedData.types);
  delete types.EIP712Domain; // ethers derives the domain type itself
  const full = await wallet.signTypedData(typedData.domain, types, typedData.message);
  return toBawSignature(full);
}

async function main() {
  const args = process.argv.slice(2);
  const key = process.env.TEST_WALLET_KEY;
  if (!key) { console.error('TEST_WALLET_KEY not set'); process.exit(1); }
  const wallet = new Wallet(key);

  if (args[0] === 'wallet' && args[1] === 'address') {
    print({ success: true, data: { addresses: [{ binanceChainId: '56', chainName: 'BNB Smart Chain', address: wallet.address }] } });
    return;
  }

  if (args[0] === 'sign-message' && args[1] === 'preview') {
    const signType = argVal(args, '--signType');
    const message = argVal(args, '--message') || '';
    if (signType !== 'EIP712') {
      print({ success: false, error: { code: 351817, message: "We currently don't support signing this type of message" } });
      return;
    }
    const requestId = crypto.randomBytes(16).toString('hex');
    saveState('req', requestId, { wrapper: message });
    let parsed = null;
    try { parsed = JSON.parse(JSON.parse(message).params[1]).message; } catch (e) { /* preview still succeeds */ }
    print({
      success: true,
      data: {
        requestId,
        parsedMessage: { messageType: 'SignTypedData', version: 'V4', message: JSON.stringify(parsed) },
        risks: { addresses: {}, riskDetails: [], riskBehaviors: [] },
        requireConfirmation: false,
      },
    });
    return;
  }

  if (args[0] === 'sign-message' && args[1] === 'execute') {
    const requestId = argVal(args, '--requestId');
    const st = loadState('req', requestId);
    if (!st) { print({ success: false, error: { code: 351800, message: 'unknown requestId' } }); return; }
    const orderId = crypto.randomBytes(16).toString('hex');
    const sig = await signWrapper(wallet, st.wrapper);
    saveState('order', orderId, sig);
    if (process.env.FAKE_BAW_PENDING === '1') {
      print({ success: true, data: { orderId, status: 'PENDING_CONFIRMATION' } });
    } else {
      print({ success: true, data: { orderId, status: 'COMPLETED', signature: sig.signature, signatureRecovery: sig.signatureRecovery } });
    }
    return;
  }

  if (args[0] === 'sign-message' && args[1] === 'result') {
    const orderId = argVal(args, '--order-id');
    const sig = loadState('order', orderId);
    if (!sig) { print({ success: false, error: { code: 351800, message: 'unknown orderId' } }); return; }
    print({ success: true, data: { orderId, status: 'COMPLETED', signature: sig.signature, signatureRecovery: sig.signatureRecovery } });
    return;
  }

  if (args[0] === 'sign-message') {
    // Legacy personal_sign form (kept for compatibility).
    const message = argVal(args, '--message') || '';
    const signature = await wallet.signMessage(message);
    print({ signature, address: wallet.address });
    return;
  }

  console.error('fake baw: unsupported command: ' + args.join(' '));
  process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
