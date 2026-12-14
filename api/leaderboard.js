const LEADERBOARD_KEY = 'tekom_quiz_leaderboard_v1';
const DEVICE_NAME_KEY = 'tekom_quiz_device_name_v1';
const NAME_DEVICE_KEY = 'tekom_quiz_name_device_v1';
const TOTAL_QUESTIONS = 30;
const MAX_NAME_LENGTH = 30;
const MAX_RETURNED_ENTRIES = 100;
const DEVICE_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

async function redisCommand(config, args) {
  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Redis REST error ${response.status}: ${text}`);
  }

  const data = await response.json();
  if (data && data.error) {
    throw new Error(`Redis command error: ${data.error}`);
  }
  return data ? data.result : null;
}

function compareEntries(a, b) {
  if (b.correct !== a.correct) return b.correct - a.correct;
  if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs;
  return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
}

function isBetterRun(candidate, existing) {
  if (!existing) return true;
  if (candidate.correct !== existing.correct) {
    return candidate.correct > existing.correct;
  }
  return candidate.durationMs < existing.durationMs;
}

function sanitizeName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
}

function normalizePlayerKey(name) {
  return name.toLowerCase();
}

function sanitizeDeviceId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return DEVICE_ID_REGEX.test(trimmed) ? trimmed : '';
}

function hashAdminSecret(str, seed) {
  let x = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    x = Math.imul(x ^ str.charCodeAt(i), 16777619) >>> 0;
  }
  return x.toString(16);
}

function verifyAdminPassword(input) {
  const s = String(input ?? '');
  return (
    hashAdminSecret(s, 2166136261) === '5dd2a71' &&
    hashAdminSecret(s, 0x9e3779b9) === 'ab1465d5'
  );
}

function getQueryParam(req, name) {
  if (req && req.query && typeof req.query[name] === 'string') {
    return req.query[name];
  }
  if (req && typeof req.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      return parsed.searchParams.get(name) || '';
    } catch {
      return '';
    }
  }
  return '';
}

function parseEntry(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (
      !parsed ||
      typeof parsed.name !== 'string' ||
      typeof parsed.correct !== 'number' ||
      typeof parsed.durationMs !== 'number'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function stripPrivateFields(entry) {
  if (!entry) return entry;
  const { deviceId, ...publicEntry } = entry;
  return publicEntry;
}

function parseDeviceRecord(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed.key !== 'string' || typeof parsed.name !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function claimDeviceName(config, deviceId, name) {
  const playerKey = normalizePlayerKey(name);
  const existingDeviceRaw = await redisCommand(config, ['HGET', DEVICE_NAME_KEY, deviceId]);
  const existingDevice = parseDeviceRecord(existingDeviceRaw);

  if (existingDevice) {
    if (existingDevice.key !== playerKey) {
      return {
        ok: false,
        status: 409,
        code: 'DEVICE_LOCKED',
        lockedName: existingDevice.name,
        error: `Perangkat ini sudah terdaftar dengan nama "${existingDevice.name}". Satu orang hanya boleh menggunakan 1 nama.`
      };
    }
    // Re-ensure reverse owner mapping exists
    await redisCommand(config, ['HSETNX', NAME_DEVICE_KEY, existingDevice.key, deviceId]);
    return { ok: true, key: existingDevice.key, name: existingDevice.name };
  }

  const existingOwner = await redisCommand(config, ['HGET', NAME_DEVICE_KEY, playerKey]);
  if (existingOwner && existingOwner !== deviceId) {
    return {
      ok: false,
      status: 409,
      code: 'NAME_TAKEN',
      lockedName: null,
      error: `Nama "${name}" sudah dipakai pemain lain. Gunakan nama lain yang berbeda.`
    };
  }

  // Atomic claim of playerKey -> deviceId to prevent concurrent race conditions
  const claimedNew = await redisCommand(config, ['HSETNX', NAME_DEVICE_KEY, playerKey, deviceId]);
  if (claimedNew === 0) {
    const currentOwner = await redisCommand(config, ['HGET', NAME_DEVICE_KEY, playerKey]);
    if (currentOwner && currentOwner !== deviceId) {
      return {
        ok: false,
        status: 409,
        code: 'NAME_TAKEN',
        lockedName: null,
        error: `Nama "${name}" sudah dipakai pemain lain. Gunakan nama lain yang berbeda.`
      };
    }
  }

  // Preserve original casing if adopting an unowned legacy leaderboard entry
  let canonicalName = name;
  const legacyRaw = await redisCommand(config, ['HGET', LEADERBOARD_KEY, playerKey]);
  const legacyEntry = parseEntry(legacyRaw);
  if (legacyEntry && legacyEntry.name) {
    canonicalName = legacyEntry.name;
  }

  await redisCommand(config, [
    'HSET',
    DEVICE_NAME_KEY,
    deviceId,
    JSON.stringify({
      key: playerKey,
      name: canonicalName,
      claimedAt: new Date().toISOString()
    })
  ]);

  return { ok: true, key: playerKey, name: canonicalName };
}

async function fetchSortedLeaderboard(config) {
  const rawValues = await redisCommand(config, ['HVALS', LEADERBOARD_KEY]);
  if (!Array.isArray(rawValues)) return [];

  const entries = rawValues.map(parseEntry).filter(Boolean).map(stripPrivateFields);
  entries.sort(compareEntries);
  return entries;
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return req.body;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const redisConfig = getRedisConfig();
  if (!redisConfig) {
    return res.status(200).json({
      configured: false,
      storage: 'none',
      entries: []
    });
  }

  try {
    if (req.method === 'GET') {
      const allEntries = await fetchSortedLeaderboard(redisConfig);
      const deviceId = sanitizeDeviceId(getQueryParam(req, 'deviceId'));
      let lockedName = null;

      if (deviceId) {
        const deviceRaw = await redisCommand(redisConfig, ['HGET', DEVICE_NAME_KEY, deviceId]);
        const deviceRec = parseDeviceRecord(deviceRaw);
        if (deviceRec) lockedName = deviceRec.name;
      }

      return res.status(200).json({
        configured: true,
        storage: 'redis',
        totalPlayers: allEntries.length,
        lockedName,
        entries: allEntries.slice(0, MAX_RETURNED_ENTRIES)
      });
    }

    if (req.method === 'POST') {
      const body = parseBody(req);
      if (!body) {
        return res.status(400).json({ error: 'Format JSON tidak valid.' });
      }

      // Action: claim/verify 1-device-1-name before starting quiz
      if (body.action === 'claim') {
        const name = sanitizeName(body.name);
        if (name.length < 2) {
          return res.status(400).json({ configured: true, error: 'Nama pemain minimal 2 karakter.' });
        }
        const deviceId = sanitizeDeviceId(body.deviceId);
        if (!deviceId) {
          return res.status(400).json({ configured: true, error: 'Identitas perangkat tidak valid.' });
        }

        const claim = await claimDeviceName(redisConfig, deviceId, name);
        if (!claim.ok) {
          return res.status(claim.status).json({
            configured: true,
            code: claim.code,
            lockedName: claim.lockedName,
            error: claim.error
          });
        }

        return res.status(200).json({
          configured: true,
          ok: true,
          lockedName: claim.name
        });
      }

      // Action: admin unlock device name (protected by admin password)
      if (body.action === 'unlock-device') {
        const deviceId = sanitizeDeviceId(body.deviceId);
        if (!deviceId) {
          return res.status(400).json({ configured: true, error: 'Identitas perangkat tidak valid.' });
        }
        if (!verifyAdminPassword(body.password)) {
          return res.status(403).json({ configured: true, error: 'Password admin salah.' });
        }

        const deviceRaw = await redisCommand(redisConfig, ['HGET', DEVICE_NAME_KEY, deviceId]);
        const deviceRec = parseDeviceRecord(deviceRaw);
        await redisCommand(redisConfig, ['HDEL', DEVICE_NAME_KEY, deviceId]);

        if (deviceRec) {
          const existingScore = await redisCommand(redisConfig, ['HGET', LEADERBOARD_KEY, deviceRec.key]);
          if (!existingScore) {
            await redisCommand(redisConfig, ['HDEL', NAME_DEVICE_KEY, deviceRec.key]);
          }
        }

        return res.status(200).json({
          configured: true,
          ok: true,
          unlocked: true
        });
      }

      const name = sanitizeName(body.name);
      if (name.length < 2) {
        return res.status(400).json({ error: 'Nama pemain minimal 2 karakter.' });
      }

      const correct = Number(body.correct);
      const total = Number(body.total ?? TOTAL_QUESTIONS);
      const durationMs = Math.round(Number(body.durationMs));
      const questionOrder = body.questionOrder === 'random' ? 'random' : 'sequential';
      const optionOrder = body.optionOrder === 'random' ? 'random' : 'original';
      const rawStreak = Number(body.bestStreak);
      const bestStreak = Number.isInteger(rawStreak) && rawStreak >= 0 && rawStreak <= TOTAL_QUESTIONS
        ? rawStreak
        : 0;

      if (
        !Number.isInteger(correct) ||
        correct < 0 ||
        correct > TOTAL_QUESTIONS ||
        total !== TOTAL_QUESTIONS
      ) {
        return res.status(400).json({ error: 'Jumlah jawaban benar tidak valid.' });
      }

      if (!Number.isFinite(durationMs) || durationMs < 100 || durationMs > 24 * 60 * 60 * 1000) {
        return res.status(400).json({ error: 'Durasi pengerjaan tidak valid.' });
      }

      const deviceId = sanitizeDeviceId(body.deviceId);
      let playerKey = normalizePlayerKey(name);
      let canonicalName = name;

      if (deviceId) {
        const claim = await claimDeviceName(redisConfig, deviceId, name);
        if (!claim.ok) {
          return res.status(claim.status).json({
            configured: true,
            code: claim.code,
            lockedName: claim.lockedName,
            error: claim.error
          });
        }
        playerKey = claim.key;
        canonicalName = claim.name;
      } else {
        const existingOwner = await redisCommand(redisConfig, ['HGET', NAME_DEVICE_KEY, playerKey]);
        if (existingOwner) {
          return res.status(409).json({
            configured: true,
            code: 'NAME_TAKEN',
            error: `Nama "${name}" sudah dipakai pemain lain. Gunakan nama lain yang berbeda.`
          });
        }
      }

      const existingRaw = await redisCommand(redisConfig, ['HGET', LEADERBOARD_KEY, playerKey]);
      const existing = parseEntry(existingRaw);

      const candidate = {
        key: playerKey,
        name: canonicalName,
        correct,
        total: TOTAL_QUESTIONS,
        score100: Math.round((correct / TOTAL_QUESTIONS) * 100),
        durationMs,
        bestStreak,
        questionOrder,
        optionOrder,
        modeLabel: `Soal: ${questionOrder === 'random' ? 'Acak' : 'Berurut'} • Pilihan: ${optionOrder === 'random' ? 'Acak' : 'Sama'}`,
        timestamp: new Date().toISOString()
      };

      let savedRecord = existing ? stripPrivateFields(existing) : null;
      let isNewPersonalBest = false;

      if (isBetterRun(candidate, existing)) {
        await redisCommand(redisConfig, [
          'HSET',
          LEADERBOARD_KEY,
          playerKey,
          JSON.stringify(candidate)
        ]);
        savedRecord = candidate;
        isNewPersonalBest = true;
      }

      const allEntries = await fetchSortedLeaderboard(redisConfig);
      const rankIndex = allEntries.findIndex((item) => item.key === playerKey);
      const rank = rankIndex >= 0 ? rankIndex + 1 : null;

      return res.status(200).json({
        configured: true,
        storage: 'redis',
        isNewPersonalBest,
        isRankOne: rank === 1,
        rank,
        totalPlayers: allEntries.length,
        lockedName: canonicalName,
        bestRecord: savedRecord,
        entries: allEntries.slice(0, MAX_RETURNED_ENTRIES)
      });
    }

    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ error: 'Method tidak diizinkan.' });
  } catch (err) {
    console.error('Leaderboard API error:', err);
    return res.status(500).json({
      configured: true,
      error: 'Gagal mengakses papan peringkat online.'
    });
  }
};
