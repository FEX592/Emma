import {
  WAJIDDomains,
  isHostedLidUser,
  isHostedPnUser,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser
} from 'gitplog';

const PHONE_DIGITS_RE = /^[1-9]\d{6,14}$/;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 15_000;
const DEFAULT_MAX_NEGATIVE_ENTRIES = 200;
const DEFAULT_BATCH_SIZE = 100;

export function classifyJid(rawJid) {
  if (typeof rawJid !== 'string') {
    return {
      valid: false,
      originalJid: null,
      canonicalJid: null,
      user: null,
      device: null,
      server: null,
      domainType: null,
      idType: 'invalid',
      isHosted: false,
      isDeviceSpecific: false,
      isResolvable: false
    };
  }
  const originalJid = rawJid.trim();
  if (!originalJid || /\s/.test(originalJid) || !originalJid.includes('@')) {
    return {
      valid: false,
      originalJid: originalJid || null,
      canonicalJid: null,
      user: null,
      device: null,
      server: null,
      domainType: null,
      idType: 'invalid',
      isHosted: false,
      isDeviceSpecific: false,
      isResolvable: false
    };
  }

  const parts = originalJid.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      valid: false,
      originalJid,
      canonicalJid: null,
      user: null,
      device: null,
      server: null,
      domainType: null,
      idType: 'invalid',
      isHosted: false,
      isDeviceSpecific: false,
      isResolvable: false
    };
  }

  const decoded = jidDecode(originalJid);
  if (!decoded || !decoded.user || !decoded.server) {
    return {
      valid: false,
      originalJid,
      canonicalJid: null,
      user: null,
      device: null,
      server: null,
      domainType: null,
      idType: 'invalid',
      isHosted: false,
      isDeviceSpecific: false,
      isResolvable: false
    };
  }

  const user = decoded.user;
  const server = decoded.server.toLowerCase();
  const device = typeof decoded.device === 'number' && Number.isFinite(decoded.device)
    ? decoded.device
    : null;
  const domainType = typeof decoded.domainType === 'number' ? decoded.domainType : null;
  const isDeviceSpecific = device !== null;
  const isHosted = server === 'hosted' || server === 'hosted.lid'
    || domainType === WAJIDDomains.HOSTED || domainType === WAJIDDomains.HOSTED_LID;
  const canonicalJid = jidNormalizedUser(`${user}@${server}`).toLowerCase();

  let idType = 'other';
  let isResolvable = false;

  if (isPnUser(originalJid)) {
    if (!PHONE_DIGITS_RE.test(user)) {
      return {
        valid: false,
        originalJid,
        canonicalJid: null,
        user,
        device,
        server,
        domainType,
        idType: 'invalid',
        isHosted: false,
        isDeviceSpecific,
        isResolvable: false
      };
    }
    idType = 'pn';
    isResolvable = true;
  } else if (isHostedPnUser(originalJid)) {
    if (!PHONE_DIGITS_RE.test(user)) {
      return {
        valid: false,
        originalJid,
        canonicalJid: null,
        user,
        device,
        server,
        domainType,
        idType: 'invalid',
        isHosted: true,
        isDeviceSpecific,
        isResolvable: false
      };
    }
    idType = 'hosted_pn';
    isResolvable = true;
  } else if (isLidUser(originalJid)) {
    idType = 'lid';
    isResolvable = true;
  } else if (isHostedLidUser(originalJid)) {
    idType = 'hosted_lid';
    isResolvable = true;
  } else if (server === 'c.us') {
    if (!PHONE_DIGITS_RE.test(user)) {
      return {
        valid: false,
        originalJid,
        canonicalJid: null,
        user,
        device,
        server,
        domainType,
        idType: 'invalid',
        isHosted: false,
        isDeviceSpecific,
        isResolvable: false
      };
    }
    idType = 'pn';
    isResolvable = true;
  } else if (server === 'g.us') {
    idType = 'group';
  } else if (server === 'newsletter') {
    idType = 'newsletter';
  } else if (server === 'broadcast') {
    idType = 'broadcast';
  }

  return {
    valid: true,
    originalJid,
    canonicalJid,
    user,
    device,
    server,
    domainType,
    idType,
    isHosted,
    isDeviceSpecific,
    isResolvable
  };
}

export function isPnLikeType(idType) {
  return idType === 'pn' || idType === 'hosted_pn';
}

export function isLidLikeType(idType) {
  return idType === 'lid' || idType === 'hosted_lid';
}

export function getTrustedPhoneNumber(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const info = classifyJid(input);
    if (!info.valid || !isPnLikeType(info.idType)) return null;
    return PHONE_DIGITS_RE.test(info.user) ? info.user : null;
  }
  if (typeof input === 'object') {
    if (input.status === 'invalid' || input.status === 'error') return null;
    if (typeof input.pnJid === 'string' && input.pnJid) {
      const pnInfo = classifyJid(input.pnJid);
      if (pnInfo.valid && isPnLikeType(pnInfo.idType) && PHONE_DIGITS_RE.test(pnInfo.user)) {
        return pnInfo.user;
      }
    }
    if (isPnLikeType(input.idType) && typeof input.user === 'string' && PHONE_DIGITS_RE.test(input.user)) {
      return input.user;
    }
    return null;
  }
  return null;
}

export function shouldFailClosedForPrivilege(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.status === 'error' || result.status === 'invalid' || result.status === 'unavailable') {
    return true;
  }
  if (isLidLikeType(result.idType) && result.status !== 'resolved') {
    return true;
  }
  return false;
}

function buildIdentityKeys(input) {
  const keys = new Set();
  if (!input) return keys;
  const addJid = value => {
    const info = classifyJid(value);
    if (!info.valid) return;
    if (info.canonicalJid) keys.add(info.canonicalJid);
    // Keep hosted variants domain-distinct (user@hosted !== user@s.whatsapp.net and user@hosted.lid !== user@lid).
    // Normalize legacy @c.us strictly to @s.whatsapp.net for equality comparisons.
    if (info.server === 'c.us' && info.user) {
      keys.add(`${info.user}@s.whatsapp.net`);
    }
  };
  if (typeof input === 'string') {
    addJid(input);
  } else if (typeof input === 'object') {
    addJid(input.originalJid);
    if (input.status === 'resolved') {
      addJid(input.resolvedJid);
      addJid(input.pnJid);
      addJid(input.lidJid);
    } else if (isPnLikeType(input.idType)) {
      addJid(input.pnJid);
    } else if (isLidLikeType(input.idType)) {
      addJid(input.lidJid);
    }
  }
  return keys;
}

export function sameIdentity(a, b) {
  const keysA = buildIdentityKeys(a);
  const keysB = buildIdentityKeys(b);
  if (keysA.size === 0 || keysB.size === 0) return false;
  for (const k of keysA) {
    if (keysB.has(k)) return true;
  }
  return false;
}

function toGitplogLookupJid(info) {
  if (!info?.valid || !info.originalJid) return null;
  if (info.server === 'c.us') {
    return info.isDeviceSpecific
      ? `${info.user}:${info.device}@s.whatsapp.net`
      : `${info.user}@s.whatsapp.net`;
  }
  return info.originalJid;
}

function baseResult(info, overrides = {}) {
  const pnJid = isPnLikeType(info.idType) ? info.originalJid : null;
  const lidJid = isLidLikeType(info.idType) ? info.originalJid : null;
  return {
    originalJid: info.originalJid,
    resolvedJid: null,
    idType: info.idType,
    resolvedIdType: null,
    pnJid,
    lidJid,
    user: info.user,
    device: info.device,
    server: info.server,
    domainType: info.domainType,
    isHosted: info.isHosted,
    isDeviceSpecific: info.isDeviceSpecific,
    status: 'unresolved',
    source: 'none',
    error: null,
    ...overrides
  };
}

function finalizeMappedResult(info, mappedJid) {
  if (typeof mappedJid !== 'string' || !mappedJid.trim()) {
    return baseResult(info, { status: 'unresolved', source: 'gitplog' });
  }
  const mappedInfo = classifyJid(mappedJid);
  if (!mappedInfo.valid) {
    return baseResult(info, {
      status: 'error',
      source: 'gitplog',
      error: `Invalid mapped JID returned by gitplog: ${mappedJid}`
    });
  }

  if (isLidLikeType(info.idType)) {
    if (!isPnLikeType(mappedInfo.idType)) {
      return baseResult(info, {
        status: 'error',
        source: 'gitplog',
        error: `Unexpected PN mapping type "${mappedInfo.idType}" for "${info.originalJid}"`
      });
    }
    return baseResult(info, {
      resolvedJid: mappedInfo.originalJid,
      resolvedIdType: mappedInfo.idType,
      pnJid: mappedInfo.originalJid,
      lidJid: info.originalJid,
      status: 'resolved',
      source: 'gitplog'
    });
  }

  if (isPnLikeType(info.idType)) {
    if (!isLidLikeType(mappedInfo.idType)) {
      return baseResult(info, {
        status: 'error',
        source: 'gitplog',
        error: `Unexpected LID mapping type "${mappedInfo.idType}" for "${info.originalJid}"`
      });
    }
    return baseResult(info, {
      resolvedJid: mappedInfo.originalJid,
      resolvedIdType: mappedInfo.idType,
      pnJid: info.originalJid,
      lidJid: mappedInfo.originalJid,
      status: 'resolved',
      source: 'gitplog'
    });
  }

  return baseResult(info, {
    resolvedJid: mappedInfo.originalJid,
    resolvedIdType: mappedInfo.idType,
    status: 'resolved',
    source: 'gitplog'
  });
}

/**
 * Centralized EMMA identity resolver backed strictly by gitplog's native
 * `sock.signalRepository.lidMapping` API (`getPNForLID`, `getPNsForLIDs`,
 * `getLIDForPN`, `getLIDsForPNs`, `storeLIDPNMappings`).
 *
 * Does NOT maintain a competing persistent LID mapping database. Only holds
 * tiny bounded in-flight coalescing & short-lived negative-lookup suppression
 * maps to prevent duplicate concurrent queries during bursts.
 */
export function createIdentityResolver({
  getSocket = () => null,
  negativeCacheTtlMs = DEFAULT_NEGATIVE_CACHE_TTL_MS,
  maxNegativeEntries = DEFAULT_MAX_NEGATIVE_ENTRIES
} = {}) {
  const inflight = new Map();
  const negativeMisses = new Map();

  function getLidMappingStore() {
    const sock = typeof getSocket === 'function' ? getSocket() : null;
    const store = sock?.signalRepository?.lidMapping;
    return store && typeof store === 'object' ? store : null;
  }

  function isNegativelySuppressed(lookupKey) {
    const expiresAt = negativeMisses.get(lookupKey);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      negativeMisses.delete(lookupKey);
      return false;
    }
    return true;
  }

  function markNegativeMiss(lookupKey) {
    if (negativeCacheTtlMs <= 0) return;
    if (negativeMisses.has(lookupKey)) negativeMisses.delete(lookupKey);
    negativeMisses.set(lookupKey, Date.now() + negativeCacheTtlMs);
    while (negativeMisses.size > maxNegativeEntries) {
      const oldest = negativeMisses.keys().next().value;
      if (oldest === undefined) break;
      negativeMisses.delete(oldest);
    }
  }

  function clearNegativeForJid(jid) {
    const info = classifyJid(jid);
    if (!info.valid) return;
    negativeMisses.delete(info.originalJid);
    const lookupJid = toGitplogLookupJid(info);
    if (lookupJid) negativeMisses.delete(lookupJid);
    if (info.canonicalJid) {
      for (const key of [...negativeMisses.keys()]) {
        const keyInfo = classifyJid(key);
        if (keyInfo.valid && keyInfo.canonicalJid === info.canonicalJid) {
          negativeMisses.delete(key);
        }
      }
    }
  }

  function clearTransientState() {
    negativeMisses.clear();
  }

  async function resolveIdentity(rawJid, { allowLookup = true, bypassNegativeCache = false } = {}) {
    const info = classifyJid(rawJid);
    if (!info.valid) {
      return baseResult(info, { status: 'invalid', source: 'none' });
    }
    if (!info.isResolvable) {
      return baseResult(info, {
        resolvedJid: info.originalJid,
        resolvedIdType: info.idType,
        status: 'passthrough',
        source: 'input'
      });
    }
    if (!allowLookup) {
      return baseResult(info, { status: 'unavailable', source: 'none' });
    }

    const store = getLidMappingStore();
    const isLid = isLidLikeType(info.idType);
    const methodName = isLid ? 'getPNForLID' : 'getLIDForPN';
    if (!store || typeof store[methodName] !== 'function') {
      return baseResult(info, { status: 'unavailable', source: 'none' });
    }

    const lookupJid = toGitplogLookupJid(info);
    const key = `${isLid ? 'lid2pn' : 'pn2lid'}:${lookupJid}`;

    if (!bypassNegativeCache && isNegativelySuppressed(lookupJid)) {
      return baseResult(info, { status: 'unresolved', source: 'gitplog' });
    }

    if (inflight.has(key)) {
      const shared = await inflight.get(key);
      // Preserve caller's exact originalJid/device formatting if another equivalent lookup ran.
      if (shared.originalJid === info.originalJid) return shared;
      if (shared.status === 'resolved') return finalizeMappedResult(info, shared.resolvedJid);
      return baseResult(info, { status: shared.status, source: shared.source, error: shared.error });
    }

    const work = (async () => {
      try {
        const mapped = await store[methodName](lookupJid);
        const result = finalizeMappedResult(info, mapped);
        if (result.status === 'unresolved') {
          markNegativeMiss(lookupJid);
        } else if (result.status === 'resolved') {
          clearNegativeForJid(info.originalJid);
          if (result.resolvedJid) clearNegativeForJid(result.resolvedJid);
        }
        return result;
      } catch (err) {
        return baseResult(info, {
          status: 'error',
          source: 'gitplog',
          error: err?.message || String(err)
        });
      }
    })();

    inflight.set(key, work);
    try {
      return await work;
    } finally {
      inflight.delete(key);
    }
  }

  async function resolveMany(rawJids, { allowLookup = true, bypassNegativeCache = false } = {}) {
    const results = new Map();
    if (!Array.isArray(rawJids) || rawJids.length === 0) return results;

    const uniqueJids = [...new Set(rawJids.filter(j => typeof j === 'string'))];
    const lidQueue = [];
    const pnQueue = [];

    for (const raw of uniqueJids) {
      const info = classifyJid(raw);
      if (!info.valid) {
        results.set(raw, baseResult(info, { status: 'invalid', source: 'none' }));
      } else if (!info.isResolvable) {
        results.set(raw, baseResult(info, {
          resolvedJid: info.originalJid,
          resolvedIdType: info.idType,
          status: 'passthrough',
          source: 'input'
        }));
      } else if (!allowLookup) {
        results.set(raw, baseResult(info, { status: 'unavailable', source: 'none' }));
      } else {
        const lookupJid = toGitplogLookupJid(info);
        if (!bypassNegativeCache && isNegativelySuppressed(lookupJid)) {
          results.set(raw, baseResult(info, { status: 'unresolved', source: 'gitplog' }));
        } else if (isLidLikeType(info.idType)) {
          lidQueue.push({ raw, info, lookupJid });
        } else {
          pnQueue.push({ raw, info, lookupJid });
        }
      }
    }

    const store = allowLookup ? getLidMappingStore() : null;

    const runBatch = async ({ queue, batchMethod, singleMethod, mapField }) => {
      if (queue.length === 0) return;
      if (!store) {
        for (const item of queue) {
          results.set(item.raw, baseResult(item.info, { status: 'unavailable', source: 'none' }));
        }
        return;
      }

      if (typeof store[batchMethod] === 'function') {
        for (let i = 0; i < queue.length; i += DEFAULT_BATCH_SIZE) {
          const chunk = queue.slice(i, i + DEFAULT_BATCH_SIZE);
          const lookupList = [...new Set(chunk.map(item => item.lookupJid))];
          try {
            const pairs = await store[batchMethod](lookupList);
            const byKey = new Map();
            if (Array.isArray(pairs)) {
              for (const pair of pairs) {
                if (!pair || typeof pair !== 'object') continue;
                const sourceKey = mapField === 'pn' ? pair.lid : pair.pn;
                const targetVal = mapField === 'pn' ? pair.pn : pair.lid;
                if (typeof sourceKey === 'string' && typeof targetVal === 'string') {
                  byKey.set(sourceKey, targetVal);
                  const srcInfo = classifyJid(sourceKey);
                  if (srcInfo.valid) byKey.set(srcInfo.originalJid, targetVal);
                }
              }
            }
            for (const item of chunk) {
              const mapped = byKey.get(item.lookupJid) || byKey.get(item.info.originalJid) || null;
              const resolved = finalizeMappedResult(item.info, mapped);
              if (resolved.status === 'unresolved') {
                markNegativeMiss(item.lookupJid);
              } else if (resolved.status === 'resolved') {
                clearNegativeForJid(item.info.originalJid);
                if (resolved.resolvedJid) clearNegativeForJid(resolved.resolvedJid);
              }
              results.set(item.raw, resolved);
            }
          } catch (err) {
            const errMsg = err?.message || String(err);
            for (const item of chunk) {
              results.set(item.raw, baseResult(item.info, {
                status: 'error',
                source: 'gitplog',
                error: errMsg
              }));
            }
          }
        }
        return;
      }

      if (typeof store[singleMethod] === 'function') {
        for (const item of queue) {
          results.set(item.raw, await resolveIdentity(item.raw, { allowLookup, bypassNegativeCache }));
        }
        return;
      }

      for (const item of queue) {
        results.set(item.raw, baseResult(item.info, { status: 'unavailable', source: 'none' }));
      }
    };

    await Promise.all([
      runBatch({
        queue: lidQueue,
        batchMethod: 'getPNsForLIDs',
        singleMethod: 'getPNForLID',
        mapField: 'pn'
      }),
      runBatch({
        queue: pnQueue,
        batchMethod: 'getLIDsForPNs',
        singleMethod: 'getLIDForPN',
        mapField: 'lid'
      })
    ]);

    return results;
  }

  async function storeMappings(pairs) {
    const items = Array.isArray(pairs) ? pairs : (pairs ? [pairs] : []);
    if (items.length === 0) {
      return { stored: 0, skippedHosted: 0, skippedInvalid: 0, available: Boolean(getLidMappingStore()), error: null };
    }

    const validPairs = [];
    let skippedHosted = 0;
    let skippedInvalid = 0;

    for (const pair of items) {
      if (!pair || typeof pair !== 'object') {
        skippedInvalid += 1;
        continue;
      }
      const aInfo = classifyJid(pair.lid);
      const bInfo = classifyJid(pair.pn);
      if (!aInfo.valid || !bInfo.valid) {
        skippedInvalid += 1;
        continue;
      }
      // gitplog v1.1.1 storeLIDPNMappings only persists standard @lid <-> @s.whatsapp.net pairs.
      // Hosted pairs (@hosted / @hosted.lid) are silently ignored by gitplog's storeLIDPNMappings,
      // so track them explicitly instead of stripping hosted domains.
      if (aInfo.isHosted || bInfo.isHosted) {
        skippedHosted += 1;
        continue;
      }
      const lidInfo = aInfo.idType === 'lid' ? aInfo : (bInfo.idType === 'lid' ? bInfo : null);
      const pnInfo = aInfo.idType === 'pn' ? aInfo : (bInfo.idType === 'pn' ? bInfo : null);
      if (!lidInfo || !pnInfo) {
        skippedInvalid += 1;
        continue;
      }
      validPairs.push({
        lid: toGitplogLookupJid(lidInfo),
        pn: toGitplogLookupJid(pnInfo)
      });
    }

    if (validPairs.length === 0) {
      return {
        stored: 0,
        skippedHosted,
        skippedInvalid,
        available: Boolean(getLidMappingStore()),
        error: null
      };
    }

    const store = getLidMappingStore();
    if (!store || typeof store.storeLIDPNMappings !== 'function') {
      return {
        stored: 0,
        skippedHosted,
        skippedInvalid,
        available: false,
        error: null
      };
    }

    try {
      await store.storeLIDPNMappings(validPairs);
      for (const pair of validPairs) {
        clearNegativeForJid(pair.lid);
        clearNegativeForJid(pair.pn);
      }
      return {
        stored: validPairs.length,
        skippedHosted,
        skippedInvalid,
        available: true,
        error: null
      };
    } catch (err) {
      return {
        stored: 0,
        skippedHosted,
        skippedInvalid,
        available: true,
        error: err?.message || String(err)
      };
    }
  }

  return {
    classifyJid,
    resolveIdentity,
    resolveMany,
    storeMappings,
    getTrustedPhoneNumber,
    sameIdentity,
    clearTransientState,
    hasNativeStore: () => Boolean(getLidMappingStore())
  };
}
