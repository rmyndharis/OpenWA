/**
 * Pairing guards on top of @whiskeysockets/baileys 7.3.1's built-in companion registration
 * refresh (#3020) and pre-login ACK (#2749).
 *
 * Baileys 7.3.1 already sends pre-login ACKs with `authState.creds.me?.id` and rotates
 * `advSecretKey` / re-renders the current QR on `companion_reg_refresh`. Three OpenWA guards
 * remain absent upstream in `lib/Socket/socket.js`:
 * - once `creds.me` is set (a pairing code was requested, or the device is registered) the QR
 *   timer stops and `refreshPairingQR` becomes a no-op. Upstream keeps the timer running, so
 *   running out of refs ends the socket with 'QR refs attempts ended' before OpenWA's 5-minute
 *   pairing-code window expires.
 * - a new `pair-device` flow clears the QR timer of the flow before it.
 * - `companion_reg_refresh` does not rotate the secret while the socket is closed.
 *
 * Exact and self-disabling: unknown shapes fail rather than silently shipping unpatched.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const SOCKET_PATH = path.join('lib', 'Socket', 'socket.js');
const MARKER = 'OpenWA: stop QR timer once creds.me is set, clear prior timer, and guard closed-socket refresh';

const QR_FIND = String.raw`    // QR gen
    ws.on('CB:iq,type:set,pair-device', async (stanza) => {
        const iq = {
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id
            }
        };
        await sendNode(iq);
        const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device');
        const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref');
        const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
        const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
        let currentRef;
        // the adv secret is read per render: companion_reg_refresh rotates it while a QR is shown
        const renderQR = (ref) => {
            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser);
            ev.emit('connection.update', { qr });
        };
        refreshPairingQR = () => {
            if (currentRef && ws.isOpen) {
                renderQR(currentRef);
            }
        };
        let qrMs = qrTimeout || 60000; // time to let a QR live
        const genPairQR = () => {
            if (!ws.isOpen) {
                return;
            }
            const refNode = refNodes.shift();
            if (!refNode) {
                void onConnectionEnd(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }), 'local');
                return;
            }
            currentRef = refNode.content.toString('utf-8');
            // set before the QR goes out: a listener may close the socket, which clears this timer
            qrTimer = setTimeout(genPairQR, qrMs);
            qrMs = qrTimeout || 20000; // shorter subsequent qrs
            renderQR(currentRef);
        };
        genPairQR();
    });
    // The server retires the registration material of an unpaired companion. WA Web
    // (WAWebHandleCompanionReqRefreshNotification) accepts it with a companion_reg_refresh or
    // pair-device-rotate-qr child, generates a new adv secret and re-renders the QR from it.
    // The ref on screen has not expired, so it is shown again rather than spending the next one.
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) {
            logger.warn({ attrs: node.attrs }, 'companion_reg_refresh without an expected child, ignoring');
            return;
        }
        // a paired session, or a pending pairing-code link, is verified against the current secret
        if (creds.me) {
            logger.debug('ignoring companion_reg_refresh: pairing already completed or in progress');
            return;
        }
        creds.advSecretKey = randomBytes(32).toString('base64');
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });
        logger.info('rotated adv secret on companion_reg_refresh');
        refreshPairingQR?.();
    });
`;

const QR_REPLACE = String.raw`    // ${MARKER}.
    ws.on('CB:iq,type:set,pair-device', async (stanza) => {
        const iq = {
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id
            }
        };
        await sendNode(iq);
        const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device');
        const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref');
        const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
        const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
        let currentRef;
        // the adv secret is read per render: companion_reg_refresh rotates it while a QR is shown
        const renderQR = (ref) => {
            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser);
            ev.emit('connection.update', { qr });
        };
        refreshPairingQR = () => {
            if (currentRef && ws.isOpen && !creds.me) {
                renderQR(currentRef);
            }
        };
        let qrMs = qrTimeout || 60000; // time to let a QR live
        const genPairQR = () => {
            if (!ws.isOpen || creds.me) {
                return;
            }
            const refNode = refNodes.shift();
            if (!refNode) {
                void onConnectionEnd(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }), 'local');
                return;
            }
            currentRef = refNode.content.toString('utf-8');
            // set before the QR goes out: a listener may close the socket, which clears this timer
            qrTimer = setTimeout(genPairQR, qrMs);
            qrMs = qrTimeout || 20000; // shorter subsequent qrs
            renderQR(currentRef);
        };
        clearTimeout(qrTimer);
        genPairQR();
    });
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) {
            logger.warn({ attrs: node.attrs }, 'companion_reg_refresh without an expected child, ignoring');
            return;
        }
        // a paired session, a pending pairing-code link, or a closed socket must not rotate the secret
        if (creds.me || !ws.isOpen) {
            logger.debug('ignoring companion_reg_refresh: pairing already completed, in progress, or socket closed');
            return;
        }
        creds.advSecretKey = randomBytes(32).toString('base64');
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });
        logger.info('rotated adv secret on companion_reg_refresh');
        refreshPairingQR?.();
    });
`;

const occurrences = (source, text) => source.split(text).length - 1;

function classify(dir) {
  const file = path.join(dir, SOCKET_PATH);
  const source = fs.readFileSync(file, 'utf8');
  const replaced = occurrences(source, QR_REPLACE);
  const pristine = occurrences(
    source.replace(QR_REPLACE, () => ''),
    QR_FIND,
  );
  const state =
    replaced === 1 && pristine === 0 ? 'applied' : replaced === 0 && pristine === 1 ? 'pristine' : 'unknown';
  return { file, source, state };
}

function isApplied(dir = DEFAULT_BAILEYS) {
  try {
    return classify(dir).state === 'applied';
  } catch {
    return true;
  }
}

function applyPairingPatch(dir = DEFAULT_BAILEYS) {
  const item = classify(dir);
  if (item.state === 'applied') return { skipped: true };
  if (item.state !== 'pristine') {
    throw new Error(
      item.source.includes(MARKER)
        ? `${SOCKET_PATH} carries this patch in another shape than the one this version writes; no files written. ` +
            'Reinstall @whiskeysockets/baileys (`rm -rf node_modules/@whiskeysockets/baileys && npm ci`) and re-run.'
        : 'Unknown Baileys pairing shape in lib/Socket/socket.js; no files written. Re-evaluate upstream pairing guards.',
    );
  }
  writeFileAtomic(
    item.file,
    item.source.replace(QR_FIND, () => QR_REPLACE),
  );
  return { skipped: false };
}

function run(dir = DEFAULT_BAILEYS, bestEffort = process.argv.includes('--best-effort')) {
  try {
    const result = applyPairingPatch(dir);
    console.log(
      'patch-baileys-pairing: ' + (result.skipped ? 'already applied' : 'applied QR-timer and closed-socket guards'),
    );
  } catch (error) {
    if (bestEffort) {
      console.warn('patch-baileys-pairing: skipped: ' + error.message);
      return 0;
    }
    console.error('patch-baileys-pairing: ' + error.message);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = run();

module.exports = { applyPairingPatch, isApplied, run, QR_FIND, QR_REPLACE, MARKER };
