require("dotenv").config();

const fs = require("fs");
const path = require("path");

const API = "https://api.dexscreener.com";
const GROQ_API = "https://api.groq.com/openai/v1/chat/completions";
const RUGCHECK_API = "https://api.rugcheck.xyz";
const PUMPFUN_API = "https://frontend-api.pump.fun";

const STATE_FILE = path.join(__dirname, "scanner-state.json");

// ==========================================
// SETTINGS
// ==========================================

const SCAN_INTERVAL = 12_000;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_SIGNALS_PER_WINDOW = 2;
const TOKEN_COOLDOWN_MS = 3 * 60 * 60 * 1000;

const MIN_FALLBACK_LIQUIDITY = 12_000;
const MIN_FALLBACK_TRADES_M5 = 12;
const MIN_FALLBACK_VOLUME_M5 = 500;

const MIN_QUALITY_LIQUIDITY = 40_000;
const MIN_QUALITY_VOLUME_M5 = 3_000;
const MIN_QUALITY_BUY_PRESSURE = 65;
const MIN_QUALITY_AI_SCORE = 8.0;
const MIN_QUALITY_TRADES_M5 = 18;

const AI_RETRY_INTERVAL = 90_000;
const RUGCHECK_RETRY_INTERVAL = 120_000;

// Maximum external AI/security requests in one scan.
// This prevents dozens of simultaneous requests and reduces HTTP 429 errors.
const MAX_AI_CHECKS_PER_SCAN = 2;
const MAX_RUGCHECK_CHECKS_PER_SCAN = 2;

const HOLDER_CHECK_INTERVAL = 5 * 60 * 1000;
const HOLDER_ERROR_CACHE_MS = 60 * 1000;

const HOLDER_WARNING_PERCENT = 35;
const HOLDER_DANGER_PERCENT = 55;

const MAX_PROFILES = 25;
const MAX_CANDIDATE_AGE_MS = 10 * 60 * 1000;
const DEX_BATCH_SIZE = 30;
const MAX_PARALLEL_CANDIDATES = 4;
const MAX_HISTORY_POINTS = 500;
const HISTORY_RETENTION_MS = 60 * 60 * 1000;

const PERFORMANCE_CHECKPOINTS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000
];

const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || "";

const BLACKLIST = new Set([]);

let scanning = false;
let activeWindowId = Math.floor(Date.now() / WINDOW_MS);

let candidates = new Map();
let sentSignals = new Set();
let cooldownMap = new Map();
let momentumHistory = new Map();
let performanceTracker = new Map();
let holderCache = new Map();

// Request counters reset at the beginning of each scan.
let aiChecksThisScan = 0;
let rugChecksThisScan = 0;

// ==========================================
// STATE
// ==========================================

function saveState() {
  try {
    const state = {
      activeWindowId,
      candidates: [...candidates.entries()],
      sentSignals: [...sentSignals],
      cooldownMap: [...cooldownMap.entries()],
      momentumHistory: [...momentumHistory.entries()],
      performanceTracker: [...performanceTracker.entries()],
      holderCache: [...holderCache.entries()],
      updatedAt: new Date().toISOString()
    };

    const tempFile = STATE_FILE + ".tmp";

    fs.writeFileSync(
      tempFile,
      JSON.stringify(state, null, 2),
      "utf8"
    );

    fs.renameSync(tempFile, STATE_FILE);

  } catch (error) {
    console.error("[STATE] Save error:", error.message);
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      console.log("[STATE] Starting fresh.");
      return;
    }

    const saved = JSON.parse(
      fs.readFileSync(STATE_FILE, "utf8")
    );

    const current = Math.floor(Date.now() / WINDOW_MS);
    const savedWindow = Number(saved.activeWindowId);

    momentumHistory = new Map(
      Array.isArray(saved.momentumHistory)
        ? saved.momentumHistory
        : []
    );

    cooldownMap = new Map(
      Array.isArray(saved.cooldownMap)
        ? saved.cooldownMap
        : []
    );

    performanceTracker = new Map(
      Array.isArray(saved.performanceTracker)
        ? saved.performanceTracker
        : []
    );

    holderCache = new Map(
      Array.isArray(saved.holderCache)
        ? saved.holderCache
        : []
    );

    const validWindow =
      Number.isInteger(savedWindow) &&
      savedWindow <= current &&
      current - savedWindow <= 1;

    if (validWindow) {
      activeWindowId = savedWindow;

      candidates = new Map(
        Array.isArray(saved.candidates)
          ? saved.candidates
          : []
      );

      sentSignals = new Set(
        Array.isArray(saved.sentSignals)
          ? saved.sentSignals
          : []
      );

      console.log(
        "[STATE] Restored candidates:",
        candidates.size
      );

      if (savedWindow !== current) {
        console.log(
          "[STATE] Previous window detected. Finalization pending."
        );
      }

    } else {
      activeWindowId = current;
      candidates = new Map();
      sentSignals = new Set();

      console.log(
        "[STATE] Old or invalid window expired. Starting fresh."
      );
    }

    console.log("[STATE] Momentum records:", momentumHistory.size);
    console.log("[STATE] Performance records:", performanceTracker.size);

  } catch (error) {
    console.error("[STATE] Load error:", error.message);
  }
}

loadState();

// ==========================================
// HTTP + HELPERS
// ==========================================

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(18_000)
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return response.json();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeUrl(url, fallback) {
  try {
    const parsed = new URL(url);

    if (parsed.protocol === "https:") {
      return parsed.toString();
    }

  } catch {}

  return fallback;
}

function chunkArray(array, size) {
  const chunks = [];

  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }

  return chunks;
}

function round(value, decimals = 2) {
  return Number(Number(value).toFixed(decimals));
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// ==========================================
// TELEGRAM
// ==========================================

async function sendTelegram(message, buttons = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    console.error("[TG] Missing Telegram configuration.");
    return false;
  }

  const body = {
    chat_id: chatId,
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };

  if (buttons) {
    body.reply_markup = {
      inline_keyboard: buttons
    };
  }

  try {
    const result = await fetchJson(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      }
    );

    if (!result.ok) {
      throw new Error(result.description || "Telegram error");
    }

    console.log("[TG] Message sent successfully.");
    return true;

  } catch (error) {
    console.error("[TG] Sending failed:", error.message);
    return false;
  }
}

function getButtons(address, url) {
  const dexUrl = safeUrl(
    url,
    `https://dexscreener.com/solana/${address}`
  );

  return [[
    {
      text: "📊 DexScreener",
      url: dexUrl
    },
    {
      text: "🛡️ RugCheck",
      url: `https://rugcheck.xyz/tokens/${address}`
    }
  ]];
}

// ==========================================
// RUGCHECK
// ==========================================

async function getRugCheck(address) {
  const data = await fetchJson(
    `${RUGCHECK_API}/v1/tokens/${address}/report/summary`
  );

  if (!Array.isArray(data.risks)) {
    throw new Error("Invalid RugCheck response.");
  }

  return {
    score: data.score_normalised ?? null,

    risks: data.risks.map(risk => ({
      name: risk.name || "Unknown",
      level: String(risk.level || "").toLowerCase(),
      description: risk.description || ""
    }))
  };
}

function detectRugPullRisk(candidate) {
  const d = candidate.current;
  const rug = candidate.rugCheck;

  const risks = [];
  let score = 0;

  const rugAvailable =
    rug && Array.isArray(rug.risks);

  if (rugAvailable) {
    for (const risk of rug.risks) {
      const text =
        `${risk.name} ${risk.description || ""}`.toLowerCase();

      const level =
        String(risk.level || "").toLowerCase();

      if (["danger", "critical", "high"].includes(level)) {
        score += 4;
        risks.push(`🔴 ${risk.name}`);

      } else if (["warn", "warning"].includes(level)) {
        score += 2;
        risks.push(`🟠 ${risk.name}`);
      }

      const critical = [
        "mint authority",
        "freeze authority",
        "unlocked",
        "can remove liquidity",
        "lp not locked",
        "honeypot",
        "blacklist",
        "high concentration",
        "top 10 holders",
        "dev holds",
        "bundled"
      ];

      if (critical.some(keyword => text.includes(keyword))) {
        score += 3;
        risks.push(`⚠️ ${risk.name}`);
      }
    }

  } else {
    score += 2;
    risks.push("RugCheck unavailable - safety not verified.");
  }

  if (d.volumeM5 > 0) {
    const ratio = d.liquidity / d.volumeM5;

    if (ratio < 2.5) {
      score += 5;
      risks.push("🚨 Very low liquidity / volume ratio.");

    } else if (ratio < 4) {
      score += 3;
      risks.push("⚠️ Low liquidity / volume ratio.");
    }
  }

  if (d.priceChangeM5 > 40 && d.liquidity < 30_000) {
    score += 4;
    risks.push("🚨 Extreme pump with low liquidity.");
  }

  if (
    d.ageMinutes !== null &&
    d.ageMinutes < 20 &&
    d.volumeM5 > 8_000
  ) {
    score += 3;
    risks.push("⚠️ Very new token with unusually high volume.");
  }

  if (d.volumeM5 > 10_000 && d.totalTradesM5 < 15) {
    score += 3;
    risks.push("⚠️ High volume with very few trades.");
  }

  if (d.priceChangeM5 > 25 && d.priceChangeH1 < -10) {
    score += 3;
    risks.push("⚠️ Possible pump and dump pattern.");
  }

  let level = "LOW";

  if (!rugAvailable) {
    level = "UNAVAILABLE";
  } else if (score >= 10) {
    level = "CRITICAL";
  } else if (score >= 7) {
    level = "HIGH";
  } else if (score >= 4) {
    level = "MEDIUM";
  }

  return {
    level,
    score,
    isDangerous: score >= 7,
    verified: rugAvailable,
    risks: risks.length
      ? [...new Set(risks)]
      : ["No major risks detected."]
  };
}

// ==========================================
// HOLDER ANALYSIS
// ==========================================

async function getHolderAnalysis(address) {
  if (!SOLANA_RPC_URL) {
    return {
      available: false,
      reason: "SOLANA_RPC_URL not configured"
    };
  }

  const cached = holderCache.get(address);

  if (cached) {
    const cacheDuration = cached.result?.available
      ? HOLDER_CHECK_INTERVAL
      : HOLDER_ERROR_CACHE_MS;

    if (Date.now() - cached.timestamp < cacheDuration) {
      return cached.result;
    }
  }

  try {
    const [largest, supply] = await Promise.all([
      fetchJson(SOLANA_RPC_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getTokenLargestAccounts",
          params: [address]
        })
      }),

      fetchJson(SOLANA_RPC_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "getTokenSupply",
          params: [address]
        })
      })
    ]);

    if (largest.error || supply.error) {
      throw new Error(
        largest.error?.message ||
        supply.error?.message ||
        "RPC error"
      );
    }

    const accounts = largest.result?.value;
    const totalSupply = supply.result?.value?.amount;

    if (!Array.isArray(accounts) || !totalSupply) {
      throw new Error("Invalid holder response");
    }

    const total = BigInt(totalSupply);

    if (total <= 0n) {
      throw new Error("Invalid supply");
    }

    const top10Amount = accounts
      .slice(0, 10)
      .reduce(
        (sum, account) => sum + BigInt(account.amount || "0"),
        0n
      );

    const concentration =
      Number((top10Amount * 10000n) / total) / 100;

    const result = {
      available: true,
      top10AccountConcentration: concentration,
      accountCount: accounts.length,

      level:
        concentration >= HOLDER_DANGER_PERCENT
          ? "HIGH"
          : concentration >= HOLDER_WARNING_PERCENT
            ? "MEDIUM"
            : "LOW",

      warning:
        concentration >= HOLDER_DANGER_PERCENT
          ? "High top-10 account concentration."
          : concentration >= HOLDER_WARNING_PERCENT
            ? "Elevated top-10 account concentration."
            : "No high concentration detected."
    };

    holderCache.set(address, {
      timestamp: Date.now(),
      result
    });

    return result;

  } catch (error) {
    const result = {
      available: false,
      reason: error.message
    };

    holderCache.set(address, {
      timestamp: Date.now(),
      result
    });

    return result;
  }
}

// ==========================================
// AI ANALYSIS
// ==========================================

async function analyzeWithAI(token) {
  const key = process.env.GROQ_API_KEY;

  if (!key) {
    throw new Error("Missing GROQ_API_KEY.");
  }

  const prompt = `You are a strict Solana memecoin analyst.

Evaluate this token objectively.

Token: ${token.name} (${token.symbol})
Liquidity: $${token.liquidity}
5m Volume: $${token.volumeM5}
Trades: ${token.totalTradesM5}
Buy Pressure: ${token.buyPressureM5 ?? "N/A"}%
5m Change: ${token.priceChangeM5}%
1h Change: ${token.priceChangeH1}%
Age: ${token.ageMinutes ?? "?"} min

Do not reward hype or social promotion.
Penalize extreme pumps, low liquidity, suspicious activity and weak volume.

Return ONLY JSON:
{"score":7,"risk":"medium","verdict":"NOT INTERESTING","reasons":["reason"],"warnings":["warning"]}

Score must be between 0 and 10.
Risk must be low, medium or high.
Verdict must be INTERESTING or NOT INTERESTING.`;

  const data = await fetchJson(GROQ_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      messages: [
        {
          role: "user",
          content: prompt
        }
      ],
      temperature: 0.1
    })
  });

  const content =
    data.choices?.[0]?.message?.content || "";

  const match = content
    .replace(/```json|```/g, "")
    .trim()
    .match(/\{[\s\S]*\}/);

  if (!match) {
    throw new Error("AI JSON not found.");
  }

  const result = JSON.parse(match[0]);

  if (
    typeof result.score !== "number" ||
    result.score < 0 ||
    result.score > 10 ||
    !["low", "medium", "high"].includes(result.risk) ||
    !["INTERESTING", "NOT INTERESTING"].includes(result.verdict)
  ) {
    throw new Error("Invalid AI evaluation.");
  }

  return result;
}

function getAnalysis(candidate) {
  return candidate.analysis || {
    score: 5,
    risk: "medium",
    verdict: "NOT INTERESTING",
    reasons: ["AI unavailable - fallback"],
    warnings: ["AI not available"]
  };
}

// ==========================================
// TOKEN DATA
// ==========================================

function buildTokenData(pair, isBoosted = false, isPumpfun = false) {
  const liquidity =
    Number(pair.liquidity?.usd || 0);

  const volumeM5 =
    Number(pair.volume?.m5 || 0);

  const buys =
    Number(pair.txns?.m5?.buys || 0);

  const sells =
    Number(pair.txns?.m5?.sells || 0);

  const trades = buys + sells;

  const pressure =
    trades > 0
      ? (buys / trades) * 100
      : null;

  const age =
    pair.pairCreatedAt
      ? Math.max(
          0,
          Math.round(
            (Date.now() - Number(pair.pairCreatedAt)) / 60000
          )
        )
      : null;

  return {
    address: pair.baseToken.address,
    name: pair.baseToken.name || "Unknown",
    symbol: pair.baseToken.symbol || "?",
    price: pair.priceUsd || "0",
    liquidity,
    volumeM5,
    volume: Number(pair.volume?.h24 || 0),
    buysM5: buys,
    sellsM5: sells,
    totalTradesM5: trades,
    buyPressureM5: pressure,
    priceChangeM5: Number(pair.priceChange?.m5 || 0),
    priceChangeH1: Number(pair.priceChange?.h1 || 0),
    ageMinutes: age,
    url: pair.url || "",
    isBoosted: Boolean(isBoosted),
    isPumpfun: Boolean(isPumpfun)
  };
}

// ==========================================
// MARKET HISTORY + MOMENTUM
// ==========================================

function updateMarketHistory(address, data) {
  const now = Date.now();

  let history = momentumHistory.get(address);

  if (!Array.isArray(history)) {
    history = [];
  }

  history.push({
    timestamp: now,
    volumeM5: data.volumeM5,
    tradesM5: data.totalTradesM5,
    buysM5: data.buysM5,
    price: Number(data.price || 0),
    priceChangeM5: data.priceChangeM5
  });

  history = history.filter(
    point => now - point.timestamp <= HISTORY_RETENTION_MS
  );

  if (history.length > MAX_HISTORY_POINTS) {
    history = history.slice(-MAX_HISTORY_POINTS);
  }

  momentumHistory.set(address, history);

  const getOldPoint = ms => {
    const target = now - ms;

    return [...history]
      .reverse()
      .find(point => point.timestamp <= target) || null;
  };

  const compare = old => {
    if (!old) return null;

    return {
      volumeGrowth:
        old.volumeM5 > 0
          ? data.volumeM5 / old.volumeM5
          : null,

      tradeGrowth:
        old.tradesM5 > 0
          ? data.totalTradesM5 / old.tradesM5
          : null
    };
  };

  const m5 = compare(getOldPoint(5 * 60 * 1000));
  const m15 = compare(getOldPoint(15 * 60 * 1000));
  const h1 = compare(getOldPoint(60 * 60 * 1000));

  const explosion =
    Boolean(
      m5 &&
      m5.volumeGrowth >= 1.5 &&
      m5.tradeGrowth >= 1.3
    ) &&
    data.buyPressureM5 >= 55 &&
    data.priceChangeM5 > 0;

  const earlyGem =
    data.liquidity >= MIN_FALLBACK_LIQUIDITY &&
    data.totalTradesM5 >= MIN_FALLBACK_TRADES_M5 &&
    data.buyPressureM5 >= 60 &&
    data.priceChangeM5 > 0 &&
    data.priceChangeM5 < 25 &&
    Boolean(m5 && m5.volumeGrowth >= 1.2);

  return {
    m5,
    m15,
    h1,
    explosion,
    earlyGem
  };
}

// ==========================================
// PROCESS CANDIDATE
// ==========================================

async function processCandidate(data) {
  if (BLACKLIST.has(data.address)) return;

  let candidate =
    candidates.get(data.address) || {
      address: data.address,
      firstSeen: Date.now(),
      lastSeen: Date.now(),
      current: data,
      rugCheck: null,
      rugCheckStatus: "UNAVAILABLE",
      analysis: null,
      aiAttemptAt: 0,
      rugCheckAttemptAt: 0,
      holders: {
        available: false
      },
      isBoosted: data.isBoosted,
      isPumpfun: data.isPumpfun
    };

  candidate.current = data;
  candidate.lastSeen = Date.now();
  candidate.isBoosted = data.isBoosted;
  candidate.isPumpfun = data.isPumpfun;

  const now = Date.now();
  const tasks = [];

  // RUGCHECK: only start a request if this scan has budget.
  if (
    now - candidate.rugCheckAttemptAt >= RUGCHECK_RETRY_INTERVAL &&
    rugChecksThisScan < MAX_RUGCHECK_CHECKS_PER_SCAN
  ) {
    rugChecksThisScan++;
    candidate.rugCheckAttemptAt = now;

    console.log(
      `[RUGCHECK] Request ${rugChecksThisScan}/${MAX_RUGCHECK_CHECKS_PER_SCAN}: ${data.symbol}`
    );

    tasks.push(
      getRugCheck(data.address)
        .then(result => {
          candidate.rugCheck = result;
          candidate.rugCheckStatus =
            detectRugPullRisk(candidate).level;
        })
        .catch(error => {
          candidate.rugCheck = null;
          candidate.rugCheckStatus = "UNAVAILABLE";

          console.log(
            `[RUGCHECK] ${data.symbol}: ${error.message}`
          );
        })
    );
  }

  // GROQ AI: only start a request if this scan has budget.
  if (
    now - candidate.aiAttemptAt >= AI_RETRY_INTERVAL &&
    aiChecksThisScan < MAX_AI_CHECKS_PER_SCAN
  ) {
    aiChecksThisScan++;
    candidate.aiAttemptAt = now;

    console.log(
      `[AI] Request ${aiChecksThisScan}/${MAX_AI_CHECKS_PER_SCAN}: ${data.symbol}`
    );

    tasks.push(
      analyzeWithAI(data)
        .then(result => {
          candidate.analysis = result;
        })
        .catch(error => {
          console.log(
            `[AI] ${data.symbol}: ${error.message}`
          );
        })
    );
  }

  tasks.push(
    getHolderAnalysis(data.address)
      .then(result => {
        candidate.holders = result;
      })
  );

  await Promise.all(tasks);

  candidate.marketHistory =
    updateMarketHistory(data.address, data);

  candidate.momentum = {
    detected: candidate.marketHistory.explosion,
    growth:
      candidate.marketHistory.m5?.volumeGrowth ?? null,
    earlyGem: candidate.marketHistory.earlyGem
  };

  candidates.set(data.address, candidate);
}

// ==========================================
// SCORING
// ==========================================

function calculateCandidateScore(candidate) {
  const d = candidate.current;
  const a = getAnalysis(candidate);
  const rug = detectRugPullRisk(candidate);

  let score = a.score * 4.8;

  score += Math.min(
    18,
    Math.log10(Math.max(d.liquidity, 500)) * 5
  );

  score += Math.min(
    16,
    Math.log10(Math.max(d.volumeM5, 1)) * 2.8
  );

  if (d.buyPressureM5 !== null) {
    score += clamp(
      (d.buyPressureM5 - 50) * 0.22,
      -10,
      10
    );
  }

  if (candidate.isBoosted) score += 3;
  if (candidate.isPumpfun) score += 1;

  if (candidate.momentum?.detected) score += 4;
  if (candidate.momentum?.earlyGem) score += 4;

  if (candidate.momentum?.growth >= 1.5) {
    score += 2;
  }

  if (candidate.holders?.available) {
    const concentration =
      candidate.holders.top10AccountConcentration;

    if (concentration >= HOLDER_DANGER_PERCENT) {
      score -= 20;
    } else if (concentration >= HOLDER_WARNING_PERCENT) {
      score -= 10;
    }
  }

  if (d.priceChangeM5 > 50) score -= 10;
  if (d.priceChangeM5 < -15) score -= 8;
  if (d.priceChangeH1 < -20) score -= 10;

  if (rug.level === "CRITICAL") score -= 40;
  else if (rug.level === "HIGH") score -= 28;
  else if (rug.level === "MEDIUM") score -= 12;
  else if (rug.level === "UNAVAILABLE") score -= 8;

  if (a.risk === "high") score -= 15;
  else if (a.risk === "medium") score -= 3;

  if (!candidate.analysis) score -= 5;

  return round(Math.max(0, score));
}

// ==========================================
// QUALITY FILTERS
// ==========================================

function passesQualityChecks(candidate) {
  const d = candidate.current;
  const a = candidate.analysis;
  const rug = detectRugPullRisk(candidate);

  if (!a) return false;
  if (!rug.verified) return false;
  if (rug.isDangerous) return false;
  if (rug.level !== "LOW") return false;

  if (
    candidate.holders?.available &&
    candidate.holders.level === "HIGH"
  ) {
    return false;
  }

  return (
    a.score >= MIN_QUALITY_AI_SCORE &&
    a.risk === "low" &&
    a.verdict === "INTERESTING" &&
    d.liquidity >= MIN_QUALITY_LIQUIDITY &&
    d.volumeM5 >= MIN_QUALITY_VOLUME_M5 &&
    d.totalTradesM5 >= MIN_QUALITY_TRADES_M5 &&
    d.buyPressureM5 !== null &&
    d.buyPressureM5 >= MIN_QUALITY_BUY_PRESSURE &&
    d.priceChangeM5 <= 25 &&
    d.priceChangeM5 >= -10 &&
    d.priceChangeH1 > -20
  );
}

// ==========================================
// FALLBACK FILTERS
// ==========================================

function passesFallbackChecks(candidate) {
  const d = candidate.current;
  const rug = detectRugPullRisk(candidate);

  if (rug.level === "CRITICAL") return false;
  if (rug.level === "HIGH") return false;
  if (!rug.verified) return false;

  if (
    candidate.holders?.available &&
    candidate.holders.level === "HIGH"
  ) {
    return false;
  }

  if (d.liquidity < MIN_FALLBACK_LIQUIDITY) return false;
  if (d.volumeM5 < MIN_FALLBACK_VOLUME_M5) return false;
  if (d.totalTradesM5 < MIN_FALLBACK_TRADES_M5) return false;

  if (d.buyPressureM5 === null) return false;
  if (d.buyPressureM5 < 45) return false;

  if (d.priceChangeM5 < -25) return false;
  if (d.priceChangeM5 > 80) return false;

  if (d.priceChangeH1 < -40) return false;

  return true;
}

// ==========================================
// CANDIDATE SELECTION
// ==========================================

function selectBestCandidates() {
  const now = Date.now();

  for (const [address, until] of cooldownMap) {
    if (now >= until) {
      cooldownMap.delete(address);
    }
  }

  const available = [...candidates.values()].filter(candidate => {
    const d = candidate.current;

    return (
      d &&
      !BLACKLIST.has(candidate.address) &&
      !sentSignals.has(candidate.address) &&
      !cooldownMap.has(candidate.address) &&
      now - candidate.lastSeen <= MAX_CANDIDATE_AGE_MS
    );
  });

  const ranked = available
    .map(candidate => ({
      candidate,
      score: calculateCandidateScore(candidate)
    }))
    .sort((a, b) => b.score - a.score);

  const quality = ranked.filter(item =>
    passesQualityChecks(item.candidate)
  );

  const fallback = ranked.filter(item =>
    !passesQualityChecks(item.candidate) &&
    passesFallbackChecks(item.candidate)
  );

  const selected = quality.slice(
    0,
    MAX_SIGNALS_PER_WINDOW
  );

  if (selected.length < MAX_SIGNALS_PER_WINDOW) {
    const remaining =
      MAX_SIGNALS_PER_WINDOW - selected.length;

    selected.push(
      ...fallback
        .filter(item =>
          !selected.some(
            selectedItem =>
              selectedItem.candidate.address ===
              item.candidate.address
          )
        )
        .slice(0, remaining)
    );
  }

  return {
    selected,
    qualityCount: quality.length,
    fallbackCount: fallback.length,
    availableCount: available.length
  };
}

// ==========================================
// PERFORMANCE TRACKER
// ==========================================

function registerSignal(candidate) {
  const address = candidate.address;

  if (performanceTracker.has(address)) return;

  const entryPrice = Number(candidate.current.price);

  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0
  ) {
    return;
  }

  performanceTracker.set(address, {
    address,
    name: candidate.current.name,
    symbol: candidate.current.symbol,
    entryPrice,
    entryTime: Date.now(),

    checkpoints: PERFORMANCE_CHECKPOINTS.map(delay => ({
      delay,
      completed: false,
      price: null,
      changePercent: null
    }))
  });

  saveState();
}

async function updateSignalPerformance() {
  const now = Date.now();

  const active = [...performanceTracker.values()].filter(signal =>
    signal.checkpoints.some(
      checkpoint =>
        !checkpoint.completed &&
        now - signal.entryTime >= checkpoint.delay
    )
  );

  if (!active.length) return;

  const addresses = active.map(signal => signal.address);
  const pairs = await fetchDexPairs(addresses);
  const best = new Map();

  for (const pair of pairs) {
    const address = pair.baseToken?.address;
    if (!address) continue;

    const price = Number(pair.priceUsd);
    if (!Number.isFinite(price) || price <= 0) continue;

    const previous = best.get(address);

    if (
      !previous ||
      Number(pair.liquidity?.usd || 0) >
      Number(previous.liquidity?.usd || 0)
    ) {
      best.set(address, pair);
    }
  }

  for (const signal of active) {
    const pair = best.get(signal.address);
    if (!pair) continue;

    const currentPrice = Number(pair.priceUsd);

    for (const checkpoint of signal.checkpoints) {
      if (
        checkpoint.completed ||
        now - signal.entryTime < checkpoint.delay
      ) {
        continue;
      }

      checkpoint.completed = true;
      checkpoint.price = currentPrice;

      checkpoint.changePercent =
        ((currentPrice - signal.entryPrice) /
          signal.entryPrice) * 100;

      console.log(
        `[PERFORMANCE] ${signal.symbol} after ` +
        `${checkpoint.delay / 60000}min: ` +
        `${checkpoint.changePercent.toFixed(2)}%`
      );
    }
  }

  for (const [address, signal] of performanceTracker) {
    const allCompleted = signal.checkpoints.every(
      checkpoint => checkpoint.completed
    );

    if (
      allCompleted &&
      now - signal.entryTime > 24 * 60 * 60 * 1000
    ) {
      performanceTracker.delete(address);
    }
  }

  saveState();
}

// ==========================================
// MESSAGE
// ==========================================

function createSignalMessage(candidate, rank, isQuality) {
  const d = candidate.current;
  const a = getAnalysis(candidate);
  const rug = detectRugPullRisk(candidate);
  const score = calculateCandidateScore(candidate);

  const holder = candidate.holders || {
    available: false
  };

  const classification = isQuality
    ? "🟢 QUALITY"
    : "🟡 FALLBACK";

  const rugText = rug.isDangerous
    ? `\n🚨 <b>RUG RISK: ${rug.level}</b>`
    : `\nRug Risk: ${rug.level}`;

  const momentumText =
    candidate.momentum?.detected
      ? "🔥 Momentum detected"
      : "No confirmed momentum";

  const reasons = Array.isArray(a.reasons)
    ? a.reasons.slice(0, 3).map(escapeHtml).join("\n• ")
    : "N/A";

  const warnings = Array.isArray(rug.risks)
    ? rug.risks.slice(0, 4).map(escapeHtml).join("\n• ")
    : "N/A";

  return `<b>🏆 SOLVEX #${rank}</b>

<b>${classification}</b> | <b>Score: ${score}</b>${rugText}

AI: ${a.score}/10 | ${escapeHtml(a.risk)}
${escapeHtml(a.verdict)}

<b>${escapeHtml(d.name)} (${escapeHtml(d.symbol)})</b>

Price: $${escapeHtml(d.price)}

Liquidity: $${d.liquidity.toFixed(0)}
5m Volume: $${d.volumeM5.toFixed(0)}
24h Volume: $${d.volume.toFixed(0)}

Trades: ${d.totalTradesM5}
Buy Pressure: ${d.buyPressureM5?.toFixed(1) ?? "N/A"}%

Age: ${d.ageMinutes ?? "?"} min
5m Change: ${d.priceChangeM5}%
1h Change: ${d.priceChangeH1}%

${momentumText}

Top-10 account concentration:
${holder.available
  ? holder.top10AccountConcentration + "%"
  : "N/A"}

<b>AI Reasons:</b>
• ${reasons}

<b>Risk Checks:</b>
• ${warnings}

<code>${escapeHtml(d.address)}</code>

${escapeHtml(d.url)}

⚠️ FALLBACK is lower confidence when applicable. This is not a guarantee of performance.
⚠️ Not financial advice.`;
}

// ==========================================
// FINALIZE WINDOW
// ==========================================

async function finalizeWindow() {
  console.log("\n========== FINALIZING WINDOW ==========");

  const result = selectBestCandidates();

  console.log(
    `Available: ${result.availableCount} | ` +
    `Quality: ${result.qualityCount} | ` +
    `Fallback: ${result.fallbackCount} | ` +
    `Selected: ${result.selected.length}`
  );

  if (!result.selected.length) {
    console.log("[SELECT] No eligible candidates.");

    await sendTelegram(
      "<b>SOLVEX</b>\n\nŽiadne kandidáty nesplnili minimálne bezpečnostné a trhové podmienky."
    );

    return true;
  }

  for (let i = 0; i < result.selected.length; i++) {
    const item = result.selected[i];
    const candidate = item.candidate;

    const isQuality =
      passesQualityChecks(candidate);

    const message = createSignalMessage(
      candidate,
      i + 1,
      isQuality
    );

    const buttons = getButtons(
      candidate.address,
      candidate.current.url
    );

    const sent = await sendTelegram(message, buttons);

    if (!sent) {
      return false;
    }

    cooldownMap.set(
      candidate.address,
      Date.now() + TOKEN_COOLDOWN_MS
    );

    sentSignals.add(candidate.address);

    registerSignal(candidate);
    saveState();
  }

  return true;
}

// ==========================================
// WINDOW MANAGEMENT
// ==========================================

async function checkWindowChange() {
  const current = Math.floor(Date.now() / WINDOW_MS);

  if (current === activeWindowId) {
    return true;
  }

  const ok = await finalizeWindow();

  if (!ok) {
    return false;
  }

  activeWindowId = Math.floor(Date.now() / WINDOW_MS);

  candidates = new Map();
  sentSignals = new Set();

  saveState();

  return true;
}

// ==========================================
// DEXSCREENER
// ==========================================

async function fetchDexPairs(addresses) {
  const batches = chunkArray(
    addresses,
    DEX_BATCH_SIZE
  );

  const allPairs = [];

  for (const batch of batches) {
    try {
      const pairs = await fetchJson(
        `${API}/tokens/v1/solana/${batch.join(",")}`
      );

      if (Array.isArray(pairs)) {
        allPairs.push(...pairs);
      }

    } catch (error) {
      console.error(
        "[DEX] Batch failed:",
        error.message
      );
    }
  }

  return allPairs;
}

// ==========================================
// MAIN SCANNER
// ==========================================

async function scanSolana() {
  if (scanning) return;

  scanning = true;

  // Reset external API request budgets for this scan.
  aiChecksThisScan = 0;
  rugChecksThisScan = 0;

  try {
    if (!(await checkWindowChange())) {
      return;
    }

    console.log(
      `\n[SCAN] Candidates: ${candidates.size}`
    );

    // TOKEN PROFILES
    let profiles = [];

    try {
      const result = await fetchJson(
        `${API}/token-profiles/latest/v1`
      );

      profiles = Array.isArray(result)
        ? result
        : [];

    } catch (error) {
      console.error("[PROFILES]", error.message);
    }

    const profileTokens = profiles
      .filter(token =>
        token.chainId === "solana" &&
        token.tokenAddress
      )
      .slice(0, MAX_PROFILES);

    // BOOSTS
    let boosts = [];

    try {
      const result = await fetchJson(
        `${API}/token-boosts/latest/v1`
      );

      boosts = (Array.isArray(result) ? result : [])
        .filter(token => token.chainId === "solana")
        .slice(0, 15);

    } catch (error) {
      console.error("[BOOSTS]", error.message);
    }

    // PUMPFUN
    let pump = [];

    try {
      const result = await fetchJson(
        `${PUMPFUN_API}/coins?offset=0&limit=20&sort=created_timestamp&order=DESC&includeNsfw=false`
      );

      pump = (Array.isArray(result) ? result : [])
        .map(coin => coin.mint)
        .filter(Boolean);

    } catch (error) {
      console.error("[PUMPFUN]", error.message);
    }

    // COMBINE SOURCES
    const tokenMap = new Map();

    for (const token of profileTokens) {
      tokenMap.set(token.tokenAddress, {
        address: token.tokenAddress,
        isBoosted: false,
        isPumpfun: false
      });
    }

    for (const token of boosts) {
      const existing = tokenMap.get(token.tokenAddress);

      tokenMap.set(token.tokenAddress, {
        address: token.tokenAddress,
        isBoosted: true,
        isPumpfun: existing?.isPumpfun || false
      });
    }

    for (const mint of pump) {
      const existing = tokenMap.get(mint);

      tokenMap.set(mint, {
        address: mint,
        isBoosted: existing?.isBoosted || false,
        isPumpfun: true
      });
    }

    const allTokens = [...tokenMap.values()];

    console.log(
      `[SOURCES] Profiles: ${profileTokens.length} | ` +
      `Boosts: ${boosts.length} | ` +
      `Pump.fun: ${pump.length} | ` +
      `Unique: ${allTokens.length}`
    );

    if (!allTokens.length) {
      return;
    }

    // FETCH PAIRS
    const pairs = await fetchDexPairs(
      allTokens.map(token => token.address)
    );

    if (!pairs.length) {
      console.log("[DEX] No pairs returned.");
      return;
    }

    // BEST PAIR BY LIQUIDITY
    const bestPairs = new Map();

    for (const pair of pairs) {
      const address = pair.baseToken?.address;

      if (!address) continue;

      const liquidity =
        Number(pair.liquidity?.usd || 0);

      const existing = bestPairs.get(address);

      if (
        !existing ||
        liquidity >
        Number(existing.liquidity?.usd || 0)
      ) {
        bestPairs.set(address, pair);
      }
    }

    // PROCESS
    const jobs = [];

    for (const [address, pair] of bestPairs) {
      const meta = allTokens.find(
        token => token.address === address
      );

      if (!meta) continue;

      const data = buildTokenData(
        pair,
        meta.isBoosted,
        meta.isPumpfun
      );

      console.log(
        `[${data.symbol}] ` +
        `Liq: $${data.liquidity.toFixed(0)} | ` +
        `5m Vol: $${data.volumeM5.toFixed(0)} | ` +
        `Trades: ${data.totalTradesM5} | ` +
        `Buy: ${data.buyPressureM5?.toFixed(1) ?? "N/A"}%`
      );

      jobs.push(data);
    }

    // PRIORITIZE TOKENS THAT HAVE NOT BEEN CHECKED YET.
    // Previously failed requests are moved behind untouched candidates.
    jobs.sort((a, b) => {
      const candidateA = candidates.get(a.address);
      const candidateB = candidates.get(b.address);

      const aAI = candidateA?.analysis ? 1 : 0;
      const bAI = candidateB?.analysis ? 1 : 0;

      const aRug = candidateA?.rugCheck ? 1 : 0;
      const bRug = candidateB?.rugCheck ? 1 : 0;

      const aCompleted = aAI + aRug;
      const bCompleted = bAI + bRug;

      if (aCompleted !== bCompleted) {
        return aCompleted - bCompleted;
      }

      const aLastAttempt = Math.max(
        candidateA?.aiAttemptAt || 0,
        candidateA?.rugCheckAttemptAt || 0
      );

      const bLastAttempt = Math.max(
        candidateB?.aiAttemptAt || 0,
        candidateB?.rugCheckAttemptAt || 0
      );

      if (aLastAttempt !== bLastAttempt) {
        return aLastAttempt - bLastAttempt;
      }

      const aMarketStrength =
        a.liquidity + a.volumeM5 * 2;

      const bMarketStrength =
        b.liquidity + b.volumeM5 * 2;

      return bMarketStrength - aMarketStrength;
    });

    console.log(
      `[QUEUE] Prioritized ${jobs.length} tokens for processing.`
    );

    // PROCESS IN PARALLEL BATCHES.
    // AI and RugCheck have separate request budgets.
    for (
      let i = 0;
      i < jobs.length;
      i += MAX_PARALLEL_CANDIDATES
    ) {
      const batch = jobs.slice(
        i,
        i + MAX_PARALLEL_CANDIDATES
      );

      await Promise.all(
        batch.map(data => processCandidate(data))
      );

      saveState();
    }

    console.log(
      `[API LIMITS] Groq: ${aiChecksThisScan}/${MAX_AI_CHECKS_PER_SCAN} | ` +
      `RugCheck: ${rugChecksThisScan}/${MAX_RUGCHECK_CHECKS_PER_SCAN}`
    );

    // PERFORMANCE
    await updateSignalPerformance();

    console.log(
      `[SCAN] Done. Candidates: ${candidates.size}`
    );

    console.log(
      `[SCAN] History records: ${momentumHistory.size}`
    );

    console.log(
      `[SCAN] Performance records: ${performanceTracker.size}`
    );

  } catch (error) {
    console.error("[SCAN]", error.message);

  } finally {
    scanning = false;
    saveState();
  }
}

// ==========================================
// START
// ==========================================

console.log("========================================");
console.log("SOLVEX AI — ADVANCED SCANNER");
console.log("========================================");

console.log("DexScreener enabled.");
console.log("Groq AI:", process.env.GROQ_API_KEY ? "enabled" : "missing key");
console.log("RugCheck enabled.");
console.log("Telegram:", process.env.TELEGRAM_BOT_TOKEN ? "configured" : "missing");
console.log("Holder Analysis:", SOLANA_RPC_URL ? "enabled" : "not configured");
console.log("Pump.fun enabled.");
console.log("Momentum Tracker enabled.");
console.log("History retention: 60 minutes / 500 points.");
console.log("Maximum signals per window:", MAX_SIGNALS_PER_WINDOW);
console.log("Groq requests per scan:", MAX_AI_CHECKS_PER_SCAN);
console.log("RugCheck requests per scan:", MAX_RUGCHECK_CHECKS_PER_SCAN);
console.log("Scan interval:", SCAN_INTERVAL / 1000, "seconds.");

if (process.env.GITHUB_ACTIONS === "true") {
  console.log("[MODE] GitHub Actions: single scan.");

  scanSolana()
    .then(() => {
      console.log("[MODE] GitHub scan completed.");
    })
    .catch(error => {
      console.error("[GITHUB SCAN ERROR]", error);
      process.exitCode = 1;
    });

} else {
  console.log("[MODE] Local: continuous scanning.");

  scanSolana();
  setInterval(scanSolana, SCAN_INTERVAL);
}