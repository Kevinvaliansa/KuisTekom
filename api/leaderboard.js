const LEADERBOARD_KEY = 'tekom_quiz_leaderboard_v1';
const TOTAL_QUESTIONS = 30;
const MAX_NAME_LENGTH = 30;
const MAX_RETURNED_ENTRIES = 100;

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

async function fetchSortedLeaderboard(config) {
  const rawValues = await redisCommand(config, ['HVALS', LEADERBOARD_KEY]);
  if (!Array.isArray(rawValues)) return [];

  const entries = rawValues.map(parseEntry).filter(Boolean);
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
      return res.status(200).json({
        configured: true,
        storage: 'redis',
        totalPlayers: allEntries.length,
        entries: allEntries.slice(0, MAX_RETURNED_ENTRIES)
      });
    }

    if (req.method === 'POST') {
      const body = parseBody(req);
      if (!body) {
        return res.status(400).json({ error: 'Format JSON tidak valid.' });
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

      const playerKey = normalizePlayerKey(name);
      const existingRaw = await redisCommand(redisConfig, ['HGET', LEADERBOARD_KEY, playerKey]);
      const existing = parseEntry(existingRaw);

      const candidate = {
        key: playerKey,
        name,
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

      let savedRecord = existing;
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
