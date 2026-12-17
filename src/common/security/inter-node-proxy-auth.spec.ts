import {
  DEFAULT_FORWARDED_HOP_MAX_SKEW_MS,
  FORWARDED_HOP_HEADER,
  FORWARDED_HOP_SIG_HEADER,
  FORWARDED_HOP_TS_HEADER,
  NODE_PROOF_CHALLENGE_HEADER,
  extractNodeProofChallenge,
  signForwardedHop,
  signNodeProof,
  verifyForwardedHop,
  verifyNodeProof,
} from './inter-node-proxy-auth';

describe('inter-node-proxy-auth', () => {
  const SECRET = 'shared-inter-node-secret-32chars!';
  const NOW = 1_750_000_000_000;
  const NODE_ID = 'node-a';
  const METHOD = 'POST';
  const PATH = '/api/sessions/s1/messages/send-text?trace=1';

  it('signs and verifies a valid forwarded hop within the default skew window', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: 'post',
      path: PATH,
      nowMs: NOW,
    });

    expect(headers[FORWARDED_HOP_HEADER]).toBe(NODE_ID);
    expect(headers[FORWARDED_HOP_TS_HEADER]).toBe(String(NOW));
    expect(headers[FORWARDED_HOP_SIG_HEADER]).toMatch(/^[0-9a-f]{64}$/);

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers,
        method: METHOD,
        path: PATH,
        nowMs: NOW + DEFAULT_FORWARDED_HOP_MAX_SKEW_MS,
      }),
    ).toBe(true);

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers,
        method: METHOD,
        path: PATH,
        nowMs: NOW - DEFAULT_FORWARDED_HOP_MAX_SKEW_MS,
      }),
    ).toBe(true);
  });

  it('fails closed when secret is unset, empty, or whitespace-only', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    for (const secret of [undefined, '', '   ']) {
      expect(verifyForwardedHop({ secret, headers, method: METHOD, path: PATH, nowMs: NOW })).toBe(false);
    }
  });

  it('rejects empty secret or nodeId when signing', () => {
    expect(() => signForwardedHop({ secret: '', nodeId: NODE_ID, method: METHOD, path: PATH, nowMs: NOW })).toThrow();
    expect(() =>
      signForwardedHop({ secret: '   ', nodeId: NODE_ID, method: METHOD, path: PATH, nowMs: NOW }),
    ).toThrow();
    expect(() => signForwardedHop({ secret: SECRET, nodeId: '', method: METHOD, path: PATH, nowMs: NOW })).toThrow();
  });

  it('rejects expired or future-skewed timestamps outside maxSkewMs', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers,
        method: METHOD,
        path: PATH,
        nowMs: NOW + DEFAULT_FORWARDED_HOP_MAX_SKEW_MS + 1,
      }),
    ).toBe(false);

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers,
        method: METHOD,
        path: PATH,
        nowMs: NOW - DEFAULT_FORWARDED_HOP_MAX_SKEW_MS - 1,
      }),
    ).toBe(false);

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers,
        method: METHOD,
        path: PATH,
        nowMs: NOW + 5_001,
        maxSkewMs: 5_000,
      }),
    ).toBe(false);
  });

  it('rejects tampered method, path, nodeId, timestamp, signature, or mismatched secret', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    expect(verifyForwardedHop({ secret: SECRET, headers, method: 'GET', path: PATH, nowMs: NOW })).toBe(false);
    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers,
        method: METHOD,
        path: '/api/sessions/s1/messages/send-text?trace=2',
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: { ...headers, [FORWARDED_HOP_HEADER]: 'node-b' },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: { ...headers, [FORWARDED_HOP_TS_HEADER]: String(NOW + 1) },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      verifyForwardedHop({
        secret: 'different-shared-secret-32chars!',
        headers,
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);

    const flipped =
      (headers[FORWARDED_HOP_SIG_HEADER][0] === '0' ? '1' : '0') + headers[FORWARDED_HOP_SIG_HEADER].slice(1);
    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: { ...headers, [FORWARDED_HOP_SIG_HEADER]: flipped },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it('rejects malformed signatures, non-integer timestamps, missing headers, and multi-value headers', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    for (const badTs of ['', 'abc', '123.45', `${NOW}ms`, ` ${NOW} `, '-1']) {
      expect(
        verifyForwardedHop({
          secret: SECRET,
          headers: { ...headers, [FORWARDED_HOP_TS_HEADER]: badTs },
          method: METHOD,
          path: PATH,
          nowMs: NOW,
        }),
      ).toBe(false);
    }

    for (const badSig of ['', 'deadbeef', 'z'.repeat(64), headers[FORWARDED_HOP_SIG_HEADER] + '00']) {
      expect(
        verifyForwardedHop({
          secret: SECRET,
          headers: { ...headers, [FORWARDED_HOP_SIG_HEADER]: badSig },
          method: METHOD,
          path: PATH,
          nowMs: NOW,
        }),
      ).toBe(false);
    }

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: { [FORWARDED_HOP_HEADER]: NODE_ID },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: {
          ...headers,
          [FORWARDED_HOP_SIG_HEADER]: [headers[FORWARDED_HOP_SIG_HEADER], headers[FORWARDED_HOP_SIG_HEADER]],
        },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: {
          ...headers,
          'X-OpenWA-Forwarded-Sig': headers[FORWARDED_HOP_SIG_HEADER],
        },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it('matches header names case-insensitively when unambiguous', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: {
          'X-OpenWA-Forwarded': headers[FORWARDED_HOP_HEADER],
          'X-OpenWA-Forwarded-Ts': headers[FORWARDED_HOP_TS_HEADER],
          'X-OpenWA-Forwarded-Sig': headers[FORWARDED_HOP_SIG_HEADER],
        },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(true);
  });

  it('rejects dot-delimited cross-method and cross-route replay collisions', () => {
    const captured = signForwardedHop({
      secret: SECRET,
      nodeId: 'node-a',
      method: 'GET',
      path: '/api/sessions/s1/status?q=.POST./api/auth/login',
      nowMs: NOW,
    });

    // Under dot-joined signing, splitting nodeId/method/path on '.' collides with the same HMAC.
    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: {
          [FORWARDED_HOP_HEADER]: 'node-a.GET./api/sessions/s1/status?q=',
          [FORWARDED_HOP_TS_HEADER]: captured[FORWARDED_HOP_TS_HEADER],
          [FORWARDED_HOP_SIG_HEADER]: captured[FORWARDED_HOP_SIG_HEADER],
        },
        method: 'POST',
        path: '/api/auth/login',
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it('rejects non-canonical uppercase hex signatures', () => {
    const headers = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: {
          ...headers,
          [FORWARDED_HOP_SIG_HEADER]: headers[FORWARDED_HOP_SIG_HEADER].toUpperCase(),
        },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it('rejects whitespace-only nodeId, negative timestamps, and control characters', () => {
    expect(() => signForwardedHop({ secret: SECRET, nodeId: NODE_ID, method: METHOD, path: PATH, nowMs: -1 })).toThrow(
      /timestamp/i,
    );

    for (const bad of ['node\na', 'node\ra', 'node\0a']) {
      expect(() => signForwardedHop({ secret: SECRET, nodeId: bad, method: METHOD, path: PATH, nowMs: NOW })).toThrow();
      expect(() =>
        signForwardedHop({ secret: SECRET, nodeId: NODE_ID, method: bad, path: PATH, nowMs: NOW }),
      ).toThrow();
      expect(() =>
        signForwardedHop({ secret: SECRET, nodeId: NODE_ID, method: METHOD, path: `/${bad}`, nowMs: NOW }),
      ).toThrow();
    }

    const valid = signForwardedHop({
      secret: SECRET,
      nodeId: NODE_ID,
      method: METHOD,
      path: PATH,
      nowMs: NOW,
    });

    expect(
      verifyForwardedHop({
        secret: SECRET,
        headers: { ...valid, [FORWARDED_HOP_HEADER]: '   ' },
        method: METHOD,
        path: PATH,
        nowMs: NOW,
      }),
    ).toBe(false);

    for (const bad of ['node\na', 'node\ra', 'node\0a']) {
      expect(
        verifyForwardedHop({
          secret: SECRET,
          headers: { ...valid, [FORWARDED_HOP_HEADER]: bad },
          method: METHOD,
          path: PATH,
          nowMs: NOW,
        }),
      ).toBe(false);
      expect(
        verifyForwardedHop({
          secret: SECRET,
          headers: valid,
          method: bad,
          path: PATH,
          nowMs: NOW,
        }),
      ).toBe(false);
      expect(
        verifyForwardedHop({
          secret: SECRET,
          headers: valid,
          method: METHOD,
          path: `/${bad}`,
          nowMs: NOW,
        }),
      ).toBe(false);
    }
  });

  describe('node membership proof', () => {
    const CHALLENGE = 'a1b2c3d4'.repeat(8);
    const NODE_URL = 'http://openwa-0.openwa-headless.default.svc.cluster.local:2785/';

    it('signs and verifies a valid membership proof bound to challenge and nodeUrl', () => {
      const proof = signNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: NODE_URL });
      expect(proof).toMatch(/^[0-9a-f]{64}$/);
      expect(
        verifyNodeProof({
          secret: SECRET,
          challenge: CHALLENGE,
          nodeUrl: NODE_URL,
          proof,
        }),
      ).toBe(true);
    });

    it('fails closed on missing, malformed, mismatched secret, challenge, nodeUrl, or proof', () => {
      const proof = signNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: NODE_URL });

      for (const secret of [undefined, '', '   ', 'different-shared-secret-32chars!']) {
        expect(verifyNodeProof({ secret, challenge: CHALLENGE, nodeUrl: NODE_URL, proof })).toBe(false);
      }

      for (const badChallenge of [undefined, '', 'deadbeef', CHALLENGE.toUpperCase(), `${CHALLENGE}00`]) {
        expect(verifyNodeProof({ secret: SECRET, challenge: badChallenge, nodeUrl: NODE_URL, proof })).toBe(false);
      }

      expect(
        verifyNodeProof({
          secret: SECRET,
          challenge: 'f'.repeat(64),
          nodeUrl: NODE_URL,
          proof,
        }),
      ).toBe(false);

      for (const badUrl of [
        undefined,
        '',
        '   ',
        'http://openwa-1.openwa-headless.default.svc.cluster.local:2785/',
        `${NODE_URL}\n`,
        `${NODE_URL}\0`,
      ]) {
        expect(verifyNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: badUrl, proof })).toBe(false);
      }

      const flipped = (proof[0] === '0' ? '1' : '0') + proof.slice(1);
      for (const badProof of [null, undefined, '', 'deadbeef', proof.toUpperCase(), flipped, [proof]]) {
        expect(verifyNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: NODE_URL, proof: badProof })).toBe(
          false,
        );
      }
    });

    it('rejects invalid inputs when signing a node proof', () => {
      expect(() => signNodeProof({ secret: '', challenge: CHALLENGE, nodeUrl: NODE_URL })).toThrow();
      expect(() => signNodeProof({ secret: '   ', challenge: CHALLENGE, nodeUrl: NODE_URL })).toThrow();
      expect(() => signNodeProof({ secret: SECRET, challenge: 'not-hex', nodeUrl: NODE_URL })).toThrow();
      expect(() => signNodeProof({ secret: SECRET, challenge: CHALLENGE.toUpperCase(), nodeUrl: NODE_URL })).toThrow();
      expect(() => signNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: '' })).toThrow();
      expect(() => signNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: `${NODE_URL}\r` })).toThrow();
    });

    it('enforces domain separation between node proofs and forwarded hop signatures', () => {
      const proof = signNodeProof({ secret: SECRET, challenge: CHALLENGE, nodeUrl: NODE_URL });
      expect(
        verifyForwardedHop({
          secret: SECRET,
          headers: {
            [FORWARDED_HOP_HEADER]: CHALLENGE,
            [FORWARDED_HOP_TS_HEADER]: '0',
            [FORWARDED_HOP_SIG_HEADER]: proof,
          },
          method: 'GET',
          path: NODE_URL,
          nowMs: 0,
        }),
      ).toBe(false);

      const hopHeaders = signForwardedHop({
        secret: SECRET,
        nodeId: CHALLENGE,
        method: 'GET',
        path: NODE_URL,
        nowMs: NOW,
      });
      expect(
        verifyNodeProof({
          secret: SECRET,
          challenge: CHALLENGE,
          nodeUrl: NODE_URL,
          proof: hopHeaders[FORWARDED_HOP_SIG_HEADER],
        }),
      ).toBe(false);
    });

    it('extracts only a single valid 64-hex challenge header', () => {
      expect(extractNodeProofChallenge({ [NODE_PROOF_CHALLENGE_HEADER]: CHALLENGE })).toBe(CHALLENGE);
      expect(extractNodeProofChallenge({ 'X-OpenWA-Node-Challenge': CHALLENGE })).toBe(CHALLENGE);

      expect(extractNodeProofChallenge(undefined)).toBeUndefined();
      expect(extractNodeProofChallenge({})).toBeUndefined();
      expect(extractNodeProofChallenge({ [NODE_PROOF_CHALLENGE_HEADER]: '' })).toBeUndefined();
      expect(extractNodeProofChallenge({ [NODE_PROOF_CHALLENGE_HEADER]: CHALLENGE.toUpperCase() })).toBeUndefined();
      expect(extractNodeProofChallenge({ [NODE_PROOF_CHALLENGE_HEADER]: 'abc' })).toBeUndefined();
      expect(
        extractNodeProofChallenge({ [NODE_PROOF_CHALLENGE_HEADER]: `${CHALLENGE}, ${CHALLENGE}` }),
      ).toBeUndefined();
      expect(extractNodeProofChallenge({ [NODE_PROOF_CHALLENGE_HEADER]: [CHALLENGE, CHALLENGE] })).toBeUndefined();
      expect(
        extractNodeProofChallenge({
          [NODE_PROOF_CHALLENGE_HEADER]: CHALLENGE,
          'X-OpenWA-Node-Challenge': CHALLENGE,
        }),
      ).toBeUndefined();
    });
  });
});
